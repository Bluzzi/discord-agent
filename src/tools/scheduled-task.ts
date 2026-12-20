import { canSeeChannel, discordTool, requireChannelPermission } from "#/integrations/discord.helper-permissions";
import { Postgres, tryPostgres } from "#/integrations/postgres.client";
import { tableScheduledTask } from "#/tables/scheduled-task.table";
import { isoDateTime } from "#/utils/schema";
import { PermissionFlagsBits as Flags } from "discord.js";
import { and, eq, isNull } from "drizzle-orm";
import { Cron, DateTime, Effect, Result, Schema } from "effect";

export class ScheduledTaskError extends Schema.TaggedError<ScheduledTaskError>()("ScheduledTaskError", { message: Schema.String }) {}

const snowflake = Schema.String.check(Schema.isPattern(/^[1-9]\d{16,19}$/u));
const taskId = Schema.String.check(Schema.isUUID());
const cron = Schema.String.check(Schema.makeFilter((value: string) => {
  const parsed = Cron.parse(value);
  if (Result.isFailure(parsed)) return "Invalid cron expression";

  // Allow at most one run per hour, so a single minute of the hour:
  return parsed.success.minutes.size === 1 || "Cron expression must run at most once per hour";
}));

const taskFields = {
  guildId: snowflake,
  channelId: snowflake.annotate({ description: "Channel where the task posts by default, usually the current channel" }),
  prompt: Schema.String.check(Schema.isMinLength(1)).annotate({ description: "Instructions you will execute at each run. Each run receives the task note and can replace it with `task_updateNote` to remember state for the next runs, so never store state in Discord messages" }),
  schedule: Schema.Union([
    Schema.Struct({ cron: cron.annotate({ description: "Recurring 5-field cron expression in the guild timezone" }) }),
    Schema.Struct({ runAt: isoDateTime.annotate({ description: "Single run date (ISO 8601 with offset)" }) }),
  ]),
};

type TaskSchedule = typeof taskFields.schedule.Type;

// Store a schedule as exactly one of the cron and runAt columns:
const toScheduleColumns = (schedule: TaskSchedule) => "cron" in schedule ? { cron: schedule.cron, runAt: null } : { cron: null, runAt: new Date(schedule.runAt) };

// Describe the task shown in the approval request:
const describeTask = ({ channelId, prompt, schedule }: { channelId: string; prompt: string; schedule: TaskSchedule }) => {
  const when = "cron" in schedule ? `Récurrente, cron \`${schedule.cron}\` (fuseau du serveur)` : `Une seule fois, <t:${String(Math.floor(Date.parse(schedule.runAt) / 1000))}:F>`;
  return `- 📅 ${when}\n- 💬 Salon <#${channelId}>\n- 📝 Prompt :\n${prompt.split("\n").map((line) => `> ${line}`).join("\n")}`;
};

export const makeScheduledTaskTools = Effect.fn("makeScheduledTaskTools")(function* () {
  const postgres = yield* Postgres;

  return {
    task_list: discordTool({
      description: "List the scheduled tasks of the guild.",
      inputSchema: Schema.Struct({ guildId: snowflake }),
      approval: null,
      permission: { guild: 0n },
      execute: ({ guildId }, { requester }) => Effect.gen(function* () {
        const tasks = yield* tryPostgres(() => postgres.select().from(tableScheduledTask)
          .where(and(eq(tableScheduledTask.guildId, guildId), isNull(tableScheduledTask.deletedAt)))
          .orderBy(tableScheduledTask.createdAt));

        // Keep the tasks of channels the requester sees:
        return tasks.filter((task) => canSeeChannel(requester, task.channelId)).map((task) => ({
          taskId: task.id,
          channelId: task.channelId,
          cron: task.cron,
          runAt: task.runAt?.toISOString() ?? null,
          prompt: task.prompt,
          note: task.note,
          lastRunAt: task.lastRunAt?.toISOString() ?? null,
          createdBy: task.createdBy,
          updatedBy: task.updatedBy,
          updatedByAt: task.updatedByAt.toISOString(),
        }));
      }),
    }),

    task_create: discordTool({
      description: "Schedule a prompt that you will execute with the requester's permissions, either recurring (cron) or once (runAt). Use it when the user asks for something to happen at a set time or repeatedly, instead of doing it now.",
      inputSchema: Schema.Struct(taskFields),
      approval: (input) => `Créer une tâche planifiée :\n${describeTask(input)}`,
      permission: { guild: 0n },
      authorize: ({ channelId }, requester) => requireChannelPermission(requester, channelId, Flags.ViewChannel),
      execute: ({ guildId, channelId, prompt, schedule }, { requester }) => Effect.gen(function* () {
        const [task] = yield* tryPostgres(() => postgres.insert(tableScheduledTask).values({
          guildId,
          channelId,
          prompt,
          ...toScheduleColumns(schedule),
          createdBy: requester.id,
          updatedBy: requester.id,
        }).returning({ id: tableScheduledTask.id }));
        if (task === undefined) return yield* new ScheduledTaskError({ message: "Task not created" });
        return { taskId: task.id };
      }),
    }),

    task_update: discordTool({
      description: "Replace the channel, prompt and schedule of a scheduled task. It will then run with the requester's permissions.",
      inputSchema: Schema.Struct({ taskId, ...taskFields }),
      approval: (input) => `Modifier la tâche planifiée \`${input.taskId}\` :\n${describeTask(input)}`,
      permission: { guild: 0n },
      authorize: ({ channelId }, requester) => requireChannelPermission(requester, channelId, Flags.ViewChannel),
      execute: ({ taskId, guildId, channelId, prompt, schedule }, { requester }) => Effect.gen(function* () {
        const updatedByAt = DateTime.toDateUtc(yield* DateTime.now);
        const [task] = yield* tryPostgres(() => postgres.update(tableScheduledTask)
          .set({ channelId, prompt, ...toScheduleColumns(schedule), updatedBy: requester.id, updatedByAt })
          .where(and(eq(tableScheduledTask.id, taskId), eq(tableScheduledTask.guildId, guildId), isNull(tableScheduledTask.deletedAt)))
          .returning({ id: tableScheduledTask.id }));
        if (task === undefined) return yield* new ScheduledTaskError({ message: "Task not found" });
        return { taskId: task.id };
      }),
    }),

    task_delete: discordTool({
      description: "Delete a scheduled task.",
      inputSchema: Schema.Struct({ guildId: snowflake, taskId }),
      approval: ({ taskId }) => `Supprimer la tâche planifiée \`${taskId}\`.`,
      permission: { guild: 0n },
      execute: ({ guildId, taskId }, { requester }) => Effect.gen(function* () {
        const deletedAt = DateTime.toDateUtc(yield* DateTime.now);
        const [task] = yield* tryPostgres(() => postgres.update(tableScheduledTask)
          .set({ deletedAt, deletedBy: requester.id })
          .where(and(eq(tableScheduledTask.id, taskId), eq(tableScheduledTask.guildId, guildId), isNull(tableScheduledTask.deletedAt)))
          .returning({ id: tableScheduledTask.id }));
        if (task === undefined) return yield* new ScheduledTaskError({ message: "Task not found" });
        return { taskId: task.id };
      }),
    }),
  };
});
