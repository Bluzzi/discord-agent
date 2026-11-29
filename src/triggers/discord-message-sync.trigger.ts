import { tryDiscord } from "#/integrations/discord.client";
import { Postgres, tryPostgres } from "#/integrations/postgres.client";
import { ensureDiscordChannelAndMember } from "#/tables/discord-channel.helper";
import { tableDiscordMessage } from "#/tables/discord-message.table";
import { trigger } from "#/utils/trigger";
import { Effect } from "effect";

export const newMessageSaverTrigger = trigger.discordEvent({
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
});
