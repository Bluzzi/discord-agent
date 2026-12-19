import { OpenRouterError } from "@openrouter/sdk/models/errors";
import { OpenRouterSdk, tryOpenRouter } from "#/integrations/openrouter.client";
import { OpenRouterQuota } from "#/integrations/openrouter.helper-quota";
import { env } from "#/utils/env";
import { retryTransient } from "#/utils/retry";
import { trigger } from "#/utils/trigger";
import dedent from "dedent";
import { Effect } from "effect";

export const openRouterQuotaTrigger = Effect.all([
  trigger.cron({
    cronName: "openrouter-quota",
    cronPattern: "* * * * *",
    triggerAtStartup: true,
    handler: Effect.gen(function* () {
      // The OpenRouter quota does not apply when replies use Vercel AI Gateway:
      if ((yield* env.AI_GATEWAY_API_KEY) !== undefined) return;

      const openRouter = yield* OpenRouterSdk;
      const quota = yield* OpenRouterQuota;
      const OPENROUTER_MODEL = yield* env.OPENROUTER_MODEL;
      const usesFreeModel = OPENROUTER_MODEL.endsWith(":free") || OPENROUTER_MODEL === "openrouter/free";

      // Snapshot quota before fetching the key and account limits in parallel:
      const wasExhausted = yield* quota.isExhausted;
      const [{ data: keyData }, creditsResponse] = yield* Effect.all([
        tryOpenRouter(() => openRouter.apiKeys.getCurrentKeyMetadata()).pipe(retryTransient),
        tryOpenRouter(() => openRouter.credits.getCredits()).pipe(
          retryTransient,
          // Treat the account balance as unknown when the key cannot read it:
          Effect.catchIf((error) => error.cause instanceof OpenRouterError && error.cause.statusCode === 403, () => Effect.succeed(undefined)),
        ),
      ], { concurrency: "unbounded" });
      const creditsData = creditsResponse?.data;

      // Key credit limit reached (limitRemaining is null when the key has no limit):
      const keyLimitReached = keyData.limitRemaining !== null && keyData.limitRemaining <= 0;

      // Account balance empty (totalCredits > 0: a never-funded account has nothing to exhaust, its free models still work):
      const accountBalanceEmpty = creditsData !== undefined && creditsData.totalCredits > 0 && creditsData.totalUsage >= creditsData.totalCredits;

      // Update the shared quota state:
      yield* quota.update({
        creditsExhausted: keyLimitReached || accountBalanceEmpty,
        freeDailyExhausted: usesFreeModel && keyData.freeModelDailyRequests.remaining <= 0,
      });

      // Log only transitions into or out of exhaustion:
      const nowExhausted = yield* quota.isExhausted;

      if (wasExhausted === nowExhausted) return;

      // Describe the key, account and free-model quotas for the transition log:
      const keyCredits = keyData.limitRemaining === null ? "no key credit limit" : `${String(keyData.limitRemaining)} credits remaining under the key limit`;
      const accountCredits = creditsData === undefined ? "credit balance unknown (management key required)" : `${(creditsData.totalCredits - creditsData.totalUsage).toFixed(9)} credits remaining (${String(creditsData.totalUsage)}/${String(creditsData.totalCredits)} credits used)`;

      const quotaDetails = dedent`
        - [KEY] ${keyData.label} | ${keyCredits}
        - [ACCOUNT] ${accountCredits}
        - [FREE DAILY] ${String(keyData.freeModelDailyRequests.used)}/${String(keyData.freeModelDailyRequests.limit)} requests (resets at UTC midnight)
      `;

      if (nowExhausted) {
        yield* Effect.logWarning(`OpenRouter quota exhausted:\n${quotaDetails}`);
        return;
      }

      yield* Effect.logInfo(`OpenRouter quota recovered:\n${quotaDetails}`);
    }),
  }),
], { discard: true });
