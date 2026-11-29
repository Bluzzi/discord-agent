import { Postgres, tryPostgres } from "#/integrations/postgres.client";
import { utcNow } from "#/integrations/postgres.helper-timestamps";
import { tableErrorReportingOccurrence } from "#/tables/error-reporting-occurrence.table";
import { tableErrorReporting } from "#/tables/error-reporting.table";
import { Cause, Effect } from "effect";
import { randomUUID } from "node:crypto";
import { inspect } from "node:util";

export const reportError = Effect.fn("reportError")(function* (error: unknown, label: string) {
  // Use the underlying error message when the reply stream or an integration wraps an error:
  const postgres = yield* Postgres;
  const cause = error instanceof Error ? error.cause : undefined;
  const reportedError: unknown = cause instanceof Error || typeof cause === "string" ? cause : error;
  const message = reportedError instanceof Error ? reportedError.message || reportedError.name : (
    typeof reportedError === "string" && reportedError ? reportedError : "Unknown error"
  );

  // Update the error group and save the occurrence atomically (the transaction callback is the Drizzle API boundary):
  const id = randomUUID();
  const saved = yield* tryPostgres(() => postgres.transaction(async (transaction) => {
    const [report] = await transaction.insert(tableErrorReporting).values({ message })
      .onConflictDoUpdate({
        target: tableErrorReporting.message,
        set: { updatedAt: utcNow },
      }).returning({ id: tableErrorReporting.id });
    if (!report) throw new Error("Could not resolve error report");

    await transaction.insert(tableErrorReportingOccurrence).values({
      id,
      errorId: report.id,
      messageInspect: inspect(error, { depth: null, customInspect: false }),
    });
  })).pipe(
    Effect.as(true),
    // Keep the original error and the save failure in the logs when the report cannot be saved:
    Effect.catch((saveError) => Effect.logError(`${label} (could not save error ${id})`, Cause.fail(error), Cause.fail(saveError)).pipe(Effect.as(false))),
  );
  if (!saved) return;

  yield* Effect.logError(`${label} (error occurrence ID ${id})`);
});
