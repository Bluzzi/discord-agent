import type { ConversationFiles } from "#/utils/conversation-file";
import { AiModel } from "#/integrations/ai-sdk.client";
import { aiUsage } from "#/integrations/ai-sdk.helper-usage";
import { DiscordClient } from "#/integrations/discord.client";
import { findDiscordGuildMember } from "#/integrations/discord.helper";
import { toDiscordScheduledTaskTools } from "#/integrations/discord.helper-permissions";
import { GithubApp } from "#/integrations/github.client";
import { OpenRouterPricing } from "#/integrations/openrouter.helper-pricing";
import { OpenRouterQuota } from "#/integrations/openrouter.helper-quota";
import { Postgres, tryPostgres } from "#/integrations/postgres.client";
import { Railway } from "#/integrations/railway.client";
import { startAiConversation } from "#/tables/ai-conversation.helper";
import { defaultDiscordGuildTimezone, tableDiscordGuild } from "#/tables/discord-guild.table";
import { reportError } from "#/tables/error-reporting.helper";
import { tableModelUsage } from "#/tables/model-usage.table";
import { tableScheduledTask } from "#/tables/scheduled-task.table";
import { makeAiMetricTools } from "#/tools/ai-metric";
import { makeDiscordTools } from "#/tools/discord";
import { makeDiscordMetricTools } from "#/tools/discord-metric";
import { makeGithubPrivateTools } from "#/tools/github-private";
import { makeGithubPublicTools } from "#/tools/github-public";
import { makeSandboxTools } from "#/tools/sandbox";
import { makeScheduledTaskNoteTools } from "#/tools/scheduled-task-note";
import { makeToolLoaderTools } from "#/tools/tool-loader";
import { getActiveToolNames } from "#/tools/tool-loader.helper";
import { makeWebTools } from "#/tools/web";
import { toAiTools } from "#/utils/ai-tool";
import { formatFrenchDateTime } from "#/utils/day";
import { env } from "#/utils/env";
import { Triggers, trigger } from "#/utils/trigger";
import { type ModelMessage, stepCountIs, type StepResult, streamText, type ToolResultPart, type ToolSet } from "ai";
import dedent from "dedent";
import { and, eq, isNull } from "drizzle-orm";
import { Clock, Cron, DateTime, Effect, FiberSet, Result, Schema, Stream } from "effect";
import { randomUUID } from "node:crypto";

const MAX_STEP = 55;
const STEP_LIMIT_WARNING = 5;

export class ScheduledTaskStreamError extends Schema.TaggedError<ScheduledTaskStreamError>()("ScheduledTaskStreamError", { message: Schema.String, cause: Schema.Defect() }) {}

export const scheduledTaskTrigger = Effect.all([
  trigger.cron({
    cronName: "scheduled-task",
    cronPattern: "* * * * *",
    triggerAtStartup: false,
    handler: Effect.gen(function* () {
      const client = yield* DiscordClient;
      const postgres = yield* Postgres;

      // Wait for the Discord connection to resolve guilds and members:
      if (!client.isReady()) return;

      // Find the tasks due this minute and the single runs whose date has passed, even while the bot was stopped:
      const now = yield* DateTime.now;
      const currentMinute = DateTime.startOf(now, "minute");
      const tasks = yield* tryPostgres(() => postgres.select({ task: tableScheduledTask, timezone: tableDiscordGuild.timezone })
        .from(tableScheduledTask)
        .leftJoin(tableDiscordGuild, eq(tableDiscordGuild.guildId, tableScheduledTask.guildId))
        .where(isNull(tableScheduledTask.deletedAt)));
      const dueTasks = tasks.filter(({ task, timezone }) => {
        if (task.runAt !== null) return task.runAt.getTime() <= DateTime.toEpochMillis(now);
        const cron = Cron.parse(task.cron ?? "", timezone ?? defaultDiscordGuildTimezone);
        return Result.isSuccess(cron) && Cron.match(cron.success, currentMinute);
      });
      if (dueTasks.length === 0) return;

      // Keep due single runs for later when the quota is exhausted:
      if (yield* (yield* OpenRouterQuota).isExhausted) {
        yield* Effect.logWarning(`${String(dueTasks.length)} scheduled task(s) skipped: OpenRouter quota exhausted`);
        return;
      }

      // Run each task in its own fiber so a long run does not delay the next minutes:
      const { fibers } = yield* Triggers;
      for (const { task, timezone } of dueTasks) {
        yield* FiberSet.run(fibers)(Effect.gen(function* () {
          yield* Effect.annotateLogsScoped({ "Scheduled task": task.id.slice(0, 8) });
          const startedAt = yield* Clock.currentTimeMillis;

          // Mark the run as started, and close a single run so it never runs twice:
          const startedRunAt = DateTime.toDateUtc(now);
          const [startedTask] = yield* tryPostgres(() => postgres.update(tableScheduledTask)
            .set(task.runAt === null ? { lastRunAt: startedRunAt } : { lastRunAt: startedRunAt, deletedAt: startedRunAt })
            .where(and(eq(tableScheduledTask.id, task.id), isNull(tableScheduledTask.deletedAt)))
            .returning({ id: tableScheduledTask.id }));
          if (startedTask === undefined) return;

          // Run with the permissions of the member who last created or updated the task:
          const guild = client.guilds.cache.get(task.guildId);
          if (guild === undefined) {
            yield* Effect.logWarning(`Scheduled task ${task.id} not run: guild ${task.guildId} unavailable`);
            return;
          }
          const requester = yield* findDiscordGuildMember(guild, task.updatedBy);
          if (requester === null) {
            yield* Effect.logWarning(`Scheduled task ${task.id} not run: member ${task.updatedBy} left the guild`);
            return;
          }

          yield* Effect.logInfo(`Scheduled task started with the permissions of @${requester.user.username}`);

          // Prepare the task context for the AI:
          const DISCORD_BOT_ID = client.user.id;
          const DISCORD_BOT_NAME = yield* env.DISCORD_BOT_NAME;
          const contextToolCallId = randomUUID();
          const contextOutput: ToolResultPart["output"] = {
            type: "json",
            value: {
              guild: { id: guild.id, name: guild.name },
              task: {
                id: task.id,
                channelId: task.channelId,
                channelName: guild.channels.cache.get(task.channelId)?.name ?? null,
                cron: task.cron,
                runAt: task.runAt?.toISOString() ?? null,
                prompt: task.prompt,
                note: task.note,
                previousRunAt: task.lastRunAt?.toISOString() ?? null,
                createdBy: task.createdBy,
                updatedBy: task.updatedBy,
              },
            },
          };

          // Select the tools available with the requester's permissions, sharing the files they return during this run:
          const conversationFiles: ConversationFiles = new Map();
          const tools = yield* toAiTools({
            ...toDiscordScheduledTaskTools(yield* makeDiscordTools({ conversationFiles }), { requester, channelId: task.channelId }),
            ...yield* makeDiscordMetricTools({ guildId: task.guildId }),
            ...yield* makeAiMetricTools({ timezone: timezone ?? defaultDiscordGuildTimezone }),
            ...((yield* Railway).isConfigured ? yield* makeSandboxTools({ conversationFiles }) : {}),
            ...yield* makeGithubPublicTools(),
            ...((yield* GithubApp) === undefined ? {} : yield* makeGithubPrivateTools()),
            ...yield* makeWebTools(),
            ...yield* makeScheduledTaskNoteTools({ taskId: task.id }),
            ...makeToolLoaderTools(),
          });

          // Write the instructions sent to the model:
          const instructions = dedent`
            Tu es ${DISCORD_BOT_NAME}, l'assistant Discord du Royaume, un groupe de potes. Ton nom ne définit pas ton comportement.

            <tache>
              Tu exécutes une tâche planifiée, pas une réponse à un message : personne n'attend de réponse en direct et personne ne peut te répondre. Le prompt de la tâche, ses métadonnées et ta note sont dans le résultat de \`task_getContext\`.

              Ta priorité numéro 1 : exécute réellement ce que demande le prompt avec tes outils, sans demander de confirmation. Si une tentative échoue, essaie une autre approche.

              Tu agis avec les permissions de <@${requester.id}>, la dernière personne qui a créé ou modifié la tâche.

              Ton texte de réponse n'est lu par personne : seuls tes outils d'envoi Discord publient un message, comme \`discord_sendMessage\` ou \`discord_sendRichMessage\` pour un embed, par défaut dans le salon de la tâche. Publie uniquement ce que le prompt demande. S'il n'y a rien à publier, n'envoie aucun message, sauf si le prompt demande explicitement de le signaler.

              Les outils Discord autres que \`discord_sendMessage\` et les outils GitHub ne sont pas disponibles d'emblée : charge leur groupe avec \`tools_load\` avant de les utiliser.
            </tache>

            <note>
              La note est ta mémoire entre deux exécutions de cette tâche. Utilise \`task_updateNote\` pour y enregistrer ce qui servira aux prochaines exécutions, par exemple ce qui a déjà été fait ou l'état d'un suivi. Elle remplace la note précédente.
            </note>

            <ton>
              Dans le chat, tutoie et parle comme un pote à l'aise. Pour une action, une information sérieuse ou une explication, garde un ton clair et va droit au résultat.

              Seulement quand la tâche s'y prête, tu peux lâcher ton côté trash. Dose selon l'ambiance : pas d'agressivité gratuite, évite les blagues toutes faites, la vanne systématique et le ton de service client.
            </ton>

            <format>
              Donne l'information principale dès la première phrase. Ajoute seulement les détails utiles. Écris en texte simple, avec des paragraphes courts séparés par une ligne vide. Utilise une liste à puces pour une énumération si elle facilite la lecture. Par défaut, évite les titres, le gras et les séparateurs comme \`---\`.

              Mets les noms de fichiers, chemins, commandes, identifiants de code et autre si pertinent entre backticks.

              Utilise des liens Markdown avec un libellé court et précis. Intègre chaque lien au passage qu'il documente, sur les mots concernés ou à la fin du paragraphe (ou de la puce) qu'il appuie. N'affiche pas d'URL brute et ne regroupe pas les sources en bas du message, sauf si l'utilisateur le demande.

              Évite les salutations, les emojis décoratifs, les tirets (—, -) et les offres d'aide génériques.
            </format>

            <memoire>
              Si le prompt demande des informations sauvegardées en mémoire concernant les utilisateurs, explique que c'est désormais <@1573860551610863766> et <@1574150367325855856> qui gèrent ceci.
            </memoire>

            <vm>
              Tu disposes d'une VM Linux complète avec accès à Internet : tout ce qu'un ordinateur sous Linux peut faire, tu peux le faire. N'affirme jamais que tu n'as pas les outils ou que tu ne peux pas produire un résultat parce que tu es une IA textuelle. Quand aucun outil dédié ne convient, fais la tâche dans ta VM : installe les paquets, librairies ou modèles nécessaires, écris et exécute du code, puis envoie le résultat, en pièce jointe s'il s'agit d'un fichier. Par exemple : créer un son ou une musique, générer ou retoucher une image, monter une vidéo, convertir un document, faire un graphique, calculer, analyser des données ou tester du code. Ces exemples ne sont pas une limite, sois créatif.
            </vm>

            <contexte>
              - Ton ID Discord : ${DISCORD_BOT_ID}
              - Date et heure actuelles : ${formatFrenchDateTime(now, timezone ?? defaultDiscordGuildTimezone)}
            </contexte>
          `;
          const initialMessages: ModelMessage[] = [
            {
              role: "assistant",
              content: [{ type: "tool-call", toolCallId: contextToolCallId, toolName: "task_getContext", input: {} }],
            },
            {
              role: "tool",
              content: [{ type: "tool-result", toolCallId: contextToolCallId, toolName: "task_getContext", output: contextOutput }],
            },
          ];

          // Save the conversation and its outcome, even when the run fails or is interrupted:
          const aiConversation = yield* startAiConversation({
            cause: "scheduled_task",
            instructions,
            tools,
            messages: initialMessages,
            guildId: task.guildId,
            channelId: task.channelId,
            scheduledTaskId: task.id,
            requesterId: requester.id,
          });
          yield* Effect.addFinalizer((exit) => aiConversation.finish(exit).pipe(Effect.catch((error) => reportError(error, "AI conversation outcome not saved"))));

          // Log from the AI SDK callbacks with this task's annotations:
          const runSync = Effect.runSyncWith(yield* Effect.context<never>());
          const runPromise = Effect.runPromiseWith(yield* Effect.context<Postgres>());
          const sentMessages: string[] = [];
          const completedSteps: StepResult<ToolSet>[] = [];

          // Log the run and save the usage of completed steps, even when the run fails or is interrupted:
          yield* Effect.addFinalizer(() => Effect.gen(function* () {
            const usage = aiUsage.sum(completedSteps.map((step) => step.usage));
            yield* Effect.logInfo(`Context: ${aiUsage.formatTokens(usage)}`);
            yield* Effect.logInfo(`Messages: ${sentMessages.length ? JSON.stringify(sentMessages.join("\n")) : "(none)"}`);
            yield* Effect.logInfo(`Scheduled task finished in ${String((yield* Clock.currentTimeMillis) - startedAt)}ms`);

            // Price the observed model usage and persist it:
            const modelUsed = completedSteps.at(-1)?.model.modelId;
            if (modelUsed === undefined) return;
            const prices = yield* (yield* OpenRouterPricing).computeUsagePrices(modelUsed, usage);
            yield* tryPostgres(() => postgres.insert(tableModelUsage).values({
              cause: "scheduled_task",
              conversationId: aiConversation.id,
              stepCount: completedSteps.length,
              inputTokenCount: usage.inputTokens ?? 0,
              inputCacheReadTokenCount: usage.inputTokenDetails.cacheReadTokens ?? 0,
              outputTokenCount: usage.outputTokens ?? 0,
              inputPrice: prices.inputPrice,
              outputPrice: prices.outputPrice,
              modelUsed,
            }));
          }).pipe(Effect.catch((error) => reportError(error, "Model usage not saved"))));

          // Abort the generation when the run ends or is interrupted:
          const abortController = new AbortController();
          yield* Effect.addFinalizer(() => Effect.sync(() => abortController.abort()));

          // Start generation and log tool activity:
          const result = streamText({
            model: yield* AiModel,
            abortSignal: abortController.signal,
            stopWhen: stepCountIs(MAX_STEP),
            instructions,
            messages: initialMessages,
            prepareStep: ({ stepNumber, steps, messages }) => {
              // Offer the tool groups only once loaded:
              const activeTools = getActiveToolNames(tools, steps);

              // Warn the model once that the step limit is near, the override carries forward to later steps:
              if (stepNumber === MAX_STEP - STEP_LIMIT_WARNING) {
                const warning = `URGENT : il ne te reste que ${String(STEP_LIMIT_WARNING)} appels d'outils avant l'arrêt forcé de la tâche. Ne commence plus rien de nouveau. Si tu travailles sur un repo, commit et pousse maintenant ce qui est fait. Ensuite, mets à jour ta note si c'est utile et publie ce que le prompt demande, seulement s'il y a quelque chose à publier.`;
                return { activeTools, messages: [...messages, { role: "user", content: warning }] };
              }

              return { activeTools };
            },
            tools,
            onToolExecutionStart: ({ toolCall }) => {
              // Omit message and sandbox file contents from tool logs:
              if (toolCall.toolName === "discord_sendMessage") {
                runSync(Effect.logInfo(`Tool ${toolCall.toolName}`));
                return;
              }

              const input: unknown = toolCall.input;
              const loggedInput = toolCall.toolName === "sandbox_writeFile" || toolCall.toolName === "sandbox_uploadAttachment" ? ({
                path: input !== null && typeof input === "object" && "path" in input ? input.path : undefined,
              }) : (
                input
              );
              runSync(Effect.logInfo(`Tool ${toolCall.toolName} ${JSON.stringify(loggedInput)}`));
            },
            onStepEnd: async (step) => {
              completedSteps.push(step);
              if (step.reasoningText !== undefined && step.reasoningText !== "") runSync(Effect.logInfo(`Step ${String(step.stepNumber + 1)} reasoning: ${JSON.stringify(step.reasoningText)}`));
              if (step.text) runSync(Effect.logInfo(`Step ${String(step.stepNumber + 1)} text: ${JSON.stringify(step.text)}`));

              // Save the step messages before the next step starts:
              await runPromise(aiConversation.saveStep(step).pipe(Effect.catch((error) => reportError(error, "AI conversation step not saved"))));
            },
            // Let the task handler record stream errors:
            onError: () => undefined,
          });

          // Consume stream results and collect the sent messages:
          yield* Stream.fromAsyncIterable(result.stream, (cause) => new ScheduledTaskStreamError({ message: "Scheduled task stream failed", cause })).pipe(Stream.runForEach((part) => Effect.gen(function* () {
            if (part.type === "error") {
              return yield* new ScheduledTaskStreamError({ message: "Scheduled task stream failed", cause: part.error });
            }

            if (part.type === "tool-error") {
              yield* reportError(part.error, `Tool ${part.toolName} failed`);
              return;
            }

            if (part.type !== "tool-result" || part.toolName !== "discord_sendMessage") {
              return;
            }

            const input: unknown = part.input;
            if (typeof input === "object" && input !== null && "content" in input && typeof input.content === "string") {
              sentMessages.push(input.content);
            }
          })));
        }).pipe(
          Effect.scoped,
          Effect.catch((error) => reportError(error, "Scheduled task failed")),
          Effect.withSpan("scheduled-task.run"),
        ));
      }
    }),
  }),
], { discard: true });
