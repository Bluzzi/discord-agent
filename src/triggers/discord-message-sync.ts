import type { Message, PartialMessage } from "discord.js";
import { tryDiscord } from "#/integrations/discord.client";
import { Postgres, tryPostgres } from "#/integrations/postgres.client";
import { ensureDiscordChannelAndMember } from "#/tables/discord-channel.helper";
import { tableDiscordMessage } from "#/tables/discord-message.table";
import { trigger } from "#/utils/trigger";
import { and, eq, isNull, lt, or } from "drizzle-orm";
import { Effect } from "effect";

export const discordMessageSyncTrigger = Effect.all([
  trigger.discordEvent({
    eventName: "messageCreate",
    handler: (message) => Effect.gen(function* () {
      // Save messages from server members and bots, not webhooks or system messages:
      if (!message.inGuild() || message.webhookId !== null || message.system) return;
      const postgres = yield* Postgres;
      const { author, channel, content, createdAt, editedAt, guild, id } = message;
      // Ensure the references exist even if the initial guild sync is still running:
      const member = message.member ?? (yield* tryDiscord(() => guild.members.fetch(author.id)));
      const { guildId, channelId: storedChannelId, memberId } = yield* ensureDiscordChannelAndMember(channel, member);

      // Save the original Discord timestamps and ignore duplicate creation events:
      yield* tryPostgres(() => postgres.insert(tableDiscordMessage).values({
        guildId,
        channelId: storedChannelId,
        memberId,
        messageId: id,
        messageContent: content,
        attachmentUrls: message.attachments.map((attachment) => attachment.url),
        createdAt,
        updatedAt: editedAt,
      }).onConflictDoNothing({ target: tableDiscordMessage.messageId }));
    }),
    onError: (_error, message) => Effect.logError(`Could not save Discord message ${message.id}`),
  }),
  trigger.discordEvent({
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
  }),
], { discard: true });
