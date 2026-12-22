import { Postgres, tryPostgres } from "#/integrations/postgres.client";
import { tableAiConversation } from "#/tables/ai-conversation.table";
import { tableModelUsage } from "#/tables/model-usage.table";
import { effectTool } from "#/utils/ai-tool";
import { metricInput, resolveMetricDateRange, selectPeriodStart } from "#/utils/metric";
import { and, asc, count, desc, gte, inArray, lte, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";

export const makeAiMetricTools = Effect.fn("makeAiMetricTools")(function* ({ timezone }: { timezone: string }) {
  const postgres = yield* Postgres;

  return {
    aiMetric_countConversations: effectTool({
      description: "Count your AI conversations (replies to messages and scheduled task runs), split by period, requester, channel, cause and status.",
      inputSchema: Schema.Struct({
        dateRange: metricInput.dateRange,
        period: metricInput.period,
        groupBy: metricInput.groupBy(["requester", "channel", "cause", "status"]),
        requesterIds: metricInput.snowflakes("Keep only these requester user IDs"),
        channelIds: metricInput.snowflakes("Keep only these channel or thread IDs"),
        limit: metricInput.limit,
      }),
      execute: (input) => Effect.gen(function* () {
        const { startDate, endDate, startAt, endAt } = yield* resolveMetricDateRange(input.dateRange, timezone);

        // Count conversations per requested dimension:
        const byPeriod = input.period === undefined ? undefined : selectPeriodStart(tableAiConversation.createdAt, input.period, timezone);
        const byRequester = input.groupBy?.includes("requester") ?? false;
        const byChannel = input.groupBy?.includes("channel") ?? false;
        const byCause = input.groupBy?.includes("cause") ?? false;
        const byStatus = input.groupBy?.includes("status") ?? false;
        const rows = yield* tryPostgres(() => postgres.select({
          ...(byPeriod === undefined ? {} : { periodStart: byPeriod }),
          ...(byRequester ? { requesterId: tableAiConversation.requesterId } : {}),
          ...(byChannel ? { channelId: tableAiConversation.channelId } : {}),
          ...(byCause ? { cause: tableAiConversation.cause } : {}),
          ...(byStatus ? { status: tableAiConversation.status } : {}),
          conversationCount: count(),
        }).from(tableAiConversation)
          .where(and(
            gte(tableAiConversation.createdAt, startAt),
            lte(tableAiConversation.createdAt, endAt),
            input.requesterIds === undefined ? undefined : inArray(tableAiConversation.requesterId, [...input.requesterIds]),
            input.channelIds === undefined ? undefined : inArray(tableAiConversation.channelId, [...input.channelIds]),
          ))
          .groupBy(...[
            ...(byPeriod === undefined ? [] : [byPeriod]),
            ...(byRequester ? [tableAiConversation.requesterId] : []),
            ...(byChannel ? [tableAiConversation.channelId] : []),
            ...(byCause ? [tableAiConversation.cause] : []),
            ...(byStatus ? [tableAiConversation.status] : []),
          ])
          .orderBy(...(byPeriod === undefined ? [] : [asc(byPeriod)]), desc(count()))
          .limit(input.limit ?? 200));

        return { startDate, endDate, timezone, rows };
      }),
    }),

    aiMetric_getModelUsage: effectTool({
      description: "Sum your model usage (runs, tokens and cost in USD), split by period, model and cause.",
      inputSchema: Schema.Struct({
        dateRange: metricInput.dateRange,
        period: metricInput.period,
        groupBy: metricInput.groupBy(["model", "cause"]),
        limit: metricInput.limit,
      }),
      execute: (input) => Effect.gen(function* () {
        const { startDate, endDate, startAt, endAt } = yield* resolveMetricDateRange(input.dateRange, timezone);

        // Sum the recorded usage per requested dimension:
        const byPeriod = input.period === undefined ? undefined : selectPeriodStart(tableModelUsage.createdAt, input.period, timezone);
        const byModel = input.groupBy?.includes("model") ?? false;
        const byCause = input.groupBy?.includes("cause") ?? false;
        const costUsd = sql<number>`coalesce(sum(coalesce(${tableModelUsage.inputPrice}, 0) + coalesce(${tableModelUsage.outputPrice}, 0)), 0)`.mapWith(Number);
        const rows = yield* tryPostgres(() => postgres.select({
          ...(byPeriod === undefined ? {} : { periodStart: byPeriod }),
          ...(byModel ? { model: tableModelUsage.modelUsed } : {}),
          ...(byCause ? { cause: tableModelUsage.cause } : {}),
          runCount: count(),
          inputTokenCount: sql<number>`coalesce(sum(${tableModelUsage.inputTokenCount}), 0)`.mapWith(Number),
          inputCacheReadTokenCount: sql<number>`coalesce(sum(${tableModelUsage.inputCacheReadTokenCount}), 0)`.mapWith(Number),
          outputTokenCount: sql<number>`coalesce(sum(${tableModelUsage.outputTokenCount}), 0)`.mapWith(Number),
          costUsd,
        }).from(tableModelUsage)
          .where(and(gte(tableModelUsage.createdAt, startAt), lte(tableModelUsage.createdAt, endAt)))
          .groupBy(...[
            ...(byPeriod === undefined ? [] : [byPeriod]),
            ...(byModel ? [tableModelUsage.modelUsed] : []),
            ...(byCause ? [tableModelUsage.cause] : []),
          ])
          .orderBy(...(byPeriod === undefined ? [] : [asc(byPeriod)]), desc(costUsd))
          .limit(input.limit ?? 200));

        return { startDate, endDate, timezone, rows };
      }),
    }),
  };
});
