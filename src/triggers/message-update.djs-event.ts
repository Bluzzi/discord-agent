import type { Message, PartialMessage } from "discord.js";
import { tryDiscord } from "#/integrations/discord.client";
import { Postgres, tryPostgres } from "#/integrations/postgres.client";
import { tableDiscordMessage } from "#/tables/discord-message.table";
import { trigger } from "#/utils/trigger";
import { and, eq, isNull, lt, or } from "drizzle-orm";
import { Effect } from "effect";

export const messageUpdateTrigger = trigger.discordEvent({
  eventName: "messageUpdate",
  handler: (oldMessage, message: Message | PartialMessage) => Effect.gen(function* () {
    // Ignore updates unrelated to an edit, such as Discord expanding a link preview:
    if (message.guildId === null || message.editedAt === null || oldMessage.editedTimestamp === message.editedTimestamp) return;
    const postgres = yield* Postgres;
    const { content, editedAt, id } = message;
    // Fetch partial messages only if we already store them:
    let messageContent = content;
    let attachments = message.attachments;
    let updatedAt: Date | null = editedAt;
    if (messageContent === null) {
      const [stored] = yield* tryPostgres(() => postgres.select({ id: tableDiscordMessage.id }).from(tableDiscordMessage)
        .where(eq(tableDiscordMessage.messageId, id)));
      if (stored === undefined) return;
      const fetched = yield* tryDiscord(() => message.fetch());
      messageContent = fetched.content;
      attachments = fetched.attachments;
      updatedAt = fetched.editedAt;
    }

    // Ignore an older edit that was replayed or superseded by a fetch:
    if (updatedAt === null) return;
    yield* tryPostgres(() => postgres.update(tableDiscordMessage).set({
      messageContent,
      attachmentUrls: attachments.map((attachment) => attachment.url),
      updatedAt,
    }).where(and(
      eq(tableDiscordMessage.messageId, id),
      or(isNull(tableDiscordMessage.updatedAt), lt(tableDiscordMessage.updatedAt, updatedAt)),
    )));
  }),
  onError: (_error, message) => Effect.logError(`Could not update Discord message ${message.id}`),
});
