import type { ModelMessage } from "ai";
import type { ActivitiesOptions, APIActionRowComponent, APIButtonComponent, APIButtonComponentWithURL, GuildVoiceChannelResolvable, REST } from "discord.js";
import { DiscordClient, tryDiscord } from "#/integrations/discord.client";
import { sanitizeDiscordMessage, splitDiscordMessage } from "#/integrations/discord.helper";
import { effectTool } from "#/utils/ai-tool";
import { findConversationFile } from "#/utils/conversation-file";
import { httpUrl, isoDateTime, url } from "#/utils/schema";
import dedent from "dedent";
import { ActivityType, AuditLogEvent, ButtonStyle, ChannelType, ComponentType, GuildScheduledEventEntityType, GuildScheduledEventPrivacyLevel, InviteTargetType, makeURLSearchParams, MessageFlags, MessagePayload, parseEmoji, Routes, ThreadAutoArchiveDuration, WebhookClient } from "discord.js";
import { Effect, Schema, SchemaAST, Struct } from "effect";

export class DiscordToolError extends Schema.TaggedError<DiscordToolError>()("DiscordToolError", { message: Schema.String }) {}

const snowflake = Schema.String.check(Schema.isPattern(/^\d{1,20}$/u));
const auditReason = Schema.String.check(Schema.isMaxLength(512));
const imageData = Schema.String.check(Schema.isPattern(/^data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+$/u));
const jsonObject = Schema.Record(Schema.String, Schema.Json);
const autoArchiveDuration = Schema.Literals([60, 1440, 4320, 10080]);

const replyAttachments = Schema.Array(Schema.String.check(Schema.isMinLength(1))).check(Schema.isMaxLength(10)).annotate({ description: "fileIds returned by tools such as file_read or sandbox_readFile" });

/** Resolve the files returned by earlier tool calls within the Discord attachment budget */
const readReplyFiles = Effect.fnUntraced(function* (messages: readonly ModelMessage[], fileIds: readonly string[]) {
  const files: { attachment: Buffer; name: string }[] = [];
  let totalBytes = 0;
  for (const fileId of fileIds) {
    const file = findConversationFile(messages, fileId);
    if (file === undefined) return yield* new DiscordToolError({ message: `File ID ${fileId} not returned by a tool in this conversation` });
    totalBytes += file.data.length;
    if (totalBytes > 25 * 1024 * 1024) return yield* new DiscordToolError({ message: "Attachments exceed 25 MiB" });
    files.push({ attachment: file.data, name: file.filename });
  }
  return files;
});

export const makeDiscordTools = Effect.fn("makeDiscordTools")(function* () {
  const client = yield* DiscordClient;

  // For raw REST responses, decode any bytes and normalize empty bodies to an object:
  const rest = (request: (api: REST) => Promise<unknown>) => tryDiscord(() => request(client.rest)).pipe(Effect.map((result) => {
    if (result instanceof ArrayBuffer) return result.byteLength === 0 ? {} : new TextDecoder().decode(result);
    return result ?? {};
  }));

  return {
  // Guilds and Members:
    discord_getBotGuilds: effectTool({
      description: "List guilds the bot belongs to.",
      inputSchema: Schema.Struct({
        query: Schema.optionalKey(Schema.Struct({
          limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(200))),
          before: Schema.optionalKey(snowflake),
          after: Schema.optionalKey(snowflake),
          with_counts: Schema.optionalKey(Schema.Boolean),
        })),
      }),
      execute: ({ query }) => rest((api) => api.get("/users/@me/guilds", {
        query: makeURLSearchParams(query),
      })),
    }),
    discord_getGuildDetails: effectTool({
      description: "Get full guild settings and features.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        query: Schema.optionalKey(Schema.Struct({ with_counts: Schema.optionalKey(Schema.Boolean) })),
      }),
      execute: ({ guildId, query }) => rest((api) => api.get(`/guilds/${guildId}`, {
        query: makeURLSearchParams(query),
      })),
    }),
    discord_editGuild: effectTool({
      description: "Edit guild settings.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        reason: Schema.optionalKey(auditReason),
        body: Schema.Struct({
          name: Schema.optionalKey(Schema.String.check(Schema.isMinLength(2), Schema.isMaxLength(100))),
          description: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(120)))),
          verification_level: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(4))),
          default_message_notifications: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(1))),
          explicit_content_filter: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(2))),
          afk_channel_id: Schema.optionalKey(Schema.NullOr(snowflake)),
          afk_timeout: Schema.optionalKey(Schema.Int),
          icon: Schema.optionalKey(Schema.NullOr(imageData)),
          splash: Schema.optionalKey(Schema.NullOr(imageData)),
          discovery_splash: Schema.optionalKey(Schema.NullOr(imageData)),
          banner: Schema.optionalKey(Schema.NullOr(imageData)),
          system_channel_id: Schema.optionalKey(Schema.NullOr(snowflake)),
          system_channel_flags: Schema.optionalKey(Schema.Int),
          rules_channel_id: Schema.optionalKey(Schema.NullOr(snowflake)),
          public_updates_channel_id: Schema.optionalKey(Schema.NullOr(snowflake)),
          safety_alerts_channel_id: Schema.optionalKey(Schema.NullOr(snowflake)),
          preferred_locale: Schema.optionalKey(Schema.String),
          features: Schema.optionalKey(Schema.Array(Schema.String)),
          premium_progress_bar_enabled: Schema.optionalKey(Schema.Boolean),
        }),
      }),
      execute: ({ guildId, reason, body }) => rest((api) => api.patch(`/guilds/${guildId}`, { reason, body })),
    }),
    discord_leaveGuild: effectTool({
      description: "Make the bot leave a guild.",
      inputSchema: Schema.Struct({ guildId: snowflake }),
      execute: ({ guildId }) => rest((api) => api.delete(`/users/@me/guilds/${guildId}`)),
    }),
    discord_listGuildMembers: effectTool({
      description: "List guild members by user ID page.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        query: Schema.optionalKey(Schema.Struct({
          limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(1000))),
          after: Schema.optionalKey(snowflake),
        })),
      }),
      execute: ({ guildId, query }) => rest((api) => api.get(`/guilds/${guildId}/members`, {
        query: makeURLSearchParams(query),
      })),
    }),
    discord_searchGuildMembers: effectTool({
      description: "Find guild members by username or nickname prefix.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        query: Schema.Struct({
          query: Schema.String.check(Schema.isMinLength(1)),
          limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(1000))),
        }),
      }),
      execute: ({ guildId, query }) => rest((api) => api.get(`/guilds/${guildId}/members/search`, {
        query: makeURLSearchParams(query),
      })),
    }),
    discord_getGuildMember: effectTool({
      description: "Get a guild member, including assigned role IDs.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        userId: snowflake,
      }),
      execute: ({ guildId, userId }) => rest((api) => api.get(`/guilds/${guildId}/members/${userId}`)),
    }),
    discord_getGuildMemberPermissions: effectTool({
      description: "Get a member's computed guild permissions.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        userId: snowflake,
      }),
      execute: ({ guildId, userId }) => rest((api) => api.get(`/guilds/${guildId}/permissions/member/${userId}`)),
    }),
    discord_getGuildRolePermissions: effectTool({
      description: "Get a role's computed guild permissions.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        roleId: snowflake,
      }),
      execute: ({ guildId, roleId }) => rest((api) => api.get(`/guilds/${guildId}/permissions/role/${roleId}`)),
    }),
    discord_setMemberRoles: effectTool({
      description: "Replace a guild member's complete list of roles.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        userId: snowflake,
        reason: Schema.optionalKey(auditReason),
        body: Schema.Struct({ roles: Schema.Array(snowflake) }),
      }),
      execute: ({ guildId, userId, reason, body }) => rest((api) => api.patch(`/guilds/${guildId}/members/${userId}`, { reason, body })),
    }),
    discord_removeMemberTimeout: effectTool({
      description: "Remove a guild member's timeout.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        userId: snowflake,
        reason: Schema.optionalKey(auditReason),
        body: Schema.Struct({
          communication_disabled_until: Schema.Null.annotate({ default: null }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
        }).annotate({ default: { communication_disabled_until: null } }).pipe(Schema.withDecodingDefaultKey(Effect.succeed({ communication_disabled_until: null }))),
      }),
      execute: ({ guildId, userId, reason, body }) => rest((api) => api.patch(`/guilds/${guildId}/members/${userId}`, { reason, body })),
    }),
    discord_kickMember: effectTool({
      description: "Remove a member from a guild.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        userId: snowflake,
        reason: Schema.optionalKey(auditReason),
      }),
      execute: ({ guildId, userId, reason }) => rest((api) => api.delete(`/guilds/${guildId}/members/${userId}`, { reason })),
    }),
    discord_getGuildBans: effectTool({
      description: "List guild bans.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        query: Schema.optionalKey(Schema.Struct({
          limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(1000))),
          before: Schema.optionalKey(snowflake),
          after: Schema.optionalKey(snowflake),
        })),
      }),
      execute: ({ guildId, query }) => rest((api) => api.get(`/guilds/${guildId}/bans`, {
        query: makeURLSearchParams(query),
      })),
    }),
    discord_getGuildBan: effectTool({
      description: "Get a guild ban.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        userId: snowflake,
      }),
      execute: ({ guildId, userId }) => rest((api) => api.get(`/guilds/${guildId}/bans/${userId}`)),
    }),
    discord_banMember: effectTool({
      description: "Ban a user from a guild.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        userId: snowflake,
        reason: Schema.optionalKey(auditReason),
        body: Schema.Struct({
          delete_message_seconds: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(604800))),
        }).annotate({ default: {} }).pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
      }),
      execute: ({ guildId, userId, reason, body }) => rest((api) => api.put(`/guilds/${guildId}/bans/${userId}`, { reason, body })),
    }),
    discord_bulkBanMembers: effectTool({
      description: "Ban up to 200 users from a guild.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        reason: Schema.optionalKey(auditReason),
        body: Schema.Struct({
          user_ids: Schema.Array(snowflake).check(Schema.isMinLength(1), Schema.isMaxLength(200)),
          delete_message_seconds: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(604800))),
        }),
      }),
      execute: ({ guildId, reason, body }) => rest((api) => api.post(`/guilds/${guildId}/bulk-ban`, { reason, body })),
    }),
    discord_unbanMember: effectTool({
      description: "Remove a user's guild ban.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        userId: snowflake,
        reason: Schema.optionalKey(auditReason),
      }),
      execute: ({ guildId, userId, reason }) => rest((api) => api.delete(`/guilds/${guildId}/bans/${userId}`, { reason })),
    }),
    discord_getPruneCount: effectTool({
      description: "Count inactive members a prune would remove.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        query: Schema.optionalKey(Schema.Struct({
          days: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(30))),
          include_roles: Schema.optionalKey(Schema.Array(snowflake).annotate({ description: "Role IDs as an array" })),
        })),
      }),
      execute: ({ guildId, query }) => rest((api) => api.get(`/guilds/${guildId}/prune`, {
        query: makeURLSearchParams({ ...query, include_roles: query?.include_roles?.join(",") }),
      })),
    }),
    discord_pruneMembers: effectTool({
      description: "Remove inactive guild members.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        reason: Schema.optionalKey(auditReason),
        body: Schema.Struct({
          days: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(30)),
          compute_prune_count: Schema.optionalKey(Schema.Boolean),
          include_roles: Schema.optionalKey(Schema.Array(snowflake)),
        }),
      }),
      // Pass the selected roles and count option to the prune endpoint:
      execute: ({ guildId, reason, body }) => rest((api) => api.post(`/guilds/${guildId}/prune`, { reason, body })),
    }),
    discord_editGuildIncidentActions: effectTool({
      description: "Temporarily pause guild invites or DMs. Null resumes them.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        body: Schema.Struct({
          invites_disabled_until: Schema.optionalKey(Schema.NullOr(isoDateTime)),
          dms_disabled_until: Schema.optionalKey(Schema.NullOr(isoDateTime)),
        }),
      }),
      execute: ({ guildId, body }) => rest((api) => api.put(`/guilds/${guildId}/incident-actions`, { body })),
    }),

    // Channels and Threads:
    discord_getChannelDetails: effectTool({
      description: "Get full channel settings and permission overwrites.",
      inputSchema: Schema.Struct({ channelId: snowflake }),
      execute: ({ channelId }) => rest((api) => api.get(`/channels/${channelId}`)),
    }),
    discord_editChannel: effectTool({
      description: "Edit a channel or thread.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        reason: Schema.optionalKey(auditReason),
        body: Schema.Struct({
          name: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100))),
          type: Schema.optionalKey(Schema.Int),
          position: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
          topic: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(4096)))),
          nsfw: Schema.optionalKey(Schema.Boolean),
          rate_limit_per_user: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(21600))),
          bitrate: Schema.optionalKey(Schema.Int),
          user_limit: Schema.optionalKey(Schema.Int),
          permission_overwrites: Schema.optionalKey(Schema.Array(Schema.Struct({
            id: snowflake,
            type: Schema.Literals([0, 1]),
            allow: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^\d+$/u))),
            deny: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^\d+$/u))),
          }))),
          parent_id: Schema.optionalKey(Schema.NullOr(snowflake)),
          rtc_region: Schema.optionalKey(Schema.NullOr(Schema.String)),
          video_quality_mode: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(2))),
          default_auto_archive_duration: Schema.optionalKey(autoArchiveDuration),
          flags: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
          available_tags: Schema.optionalKey(Schema.Array(Schema.Struct({
            id: Schema.optionalKey(snowflake),
            name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(20)),
            moderated: Schema.optionalKey(Schema.Boolean),
            emoji_id: Schema.optionalKey(Schema.NullOr(snowflake)),
            emoji_name: Schema.optionalKey(Schema.NullOr(Schema.String)),
          }))),
          applied_tags: Schema.optionalKey(Schema.Array(snowflake)),
          default_reaction_emoji: Schema.optionalKey(Schema.NullOr(Schema.Struct({
            emoji_id: Schema.optionalKey(Schema.NullOr(snowflake)),
            emoji_name: Schema.optionalKey(Schema.NullOr(Schema.String)),
          }))),
          default_thread_rate_limit_per_user: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(21600))),
          default_sort_order: Schema.optionalKey(Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(1)))),
          default_forum_layout: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(2))),
          archived: Schema.optionalKey(Schema.Boolean),
          auto_archive_duration: Schema.optionalKey(Schema.Int),
          locked: Schema.optionalKey(Schema.Boolean),
          invitable: Schema.optionalKey(Schema.Boolean),
        }),
      }),
      execute: ({ channelId, reason, body }) => rest((api) => api.patch(`/channels/${channelId}`, { reason, body })),
    }),
    discord_deleteChannel: effectTool({
      description: "Delete a guild channel or close a DM.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        reason: Schema.optionalKey(auditReason),
      }),
      execute: ({ channelId, reason }) => rest((api) => api.delete(`/channels/${channelId}`, { reason })),
    }),
    discord_reorderChannels: effectTool({
      description: "Reorder or move guild channels.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        reason: Schema.optionalKey(auditReason),
        body: Schema.Array(Schema.Struct({
          id: snowflake,
          position: Schema.optionalKey(Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)))),
          lock_permissions: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
          parent_id: Schema.optionalKey(Schema.NullOr(snowflake)),
        })).check(Schema.isMinLength(1)),
      }),
      execute: ({ guildId, reason, body }) => rest((api) => api.patch(`/guilds/${guildId}/channels`, { reason, body })),
    }),
    discord_setChannelPermission: effectTool({
      description: "Set a channel permission overwrite. Allow and deny are decimal bitsets.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        overwriteId: snowflake,
        reason: Schema.optionalKey(auditReason),
        body: Schema.Struct({
          type: Schema.Literals([0, 1]),
          allow: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^\d+$/u))),
          deny: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^\d+$/u))),
        }),
      }),
      execute: ({ channelId, overwriteId, reason, body }) => rest((api) => api.put(`/channels/${channelId}/permissions/${overwriteId}`, { reason, body })),
    }),
    discord_deleteChannelPermission: effectTool({
      description: "Delete a channel permission overwrite.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        overwriteId: snowflake,
        reason: Schema.optionalKey(auditReason),
      }),
      execute: ({ channelId, overwriteId, reason }) => rest((api) => api.delete(`/channels/${channelId}/permissions/${overwriteId}`, { reason })),
    }),
    discord_getChannelMemberPermissions: effectTool({
      description: "Get a member's computed permissions in a channel.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        userId: snowflake,
        query: Schema.optionalKey(Schema.Struct({ implicit: Schema.optionalKey(Schema.Boolean) })),
      }),
      execute: ({ channelId, userId, query }) => rest((api) => api.get(`/channels/${channelId}/permissions/member/${userId}`, {
        query: makeURLSearchParams(query),
      })),
    }),
    discord_getChannelRolePermissions: effectTool({
      description: "Get a role's computed permissions in a channel.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        roleId: snowflake,
        query: Schema.optionalKey(Schema.Struct({ implicit: Schema.optionalKey(Schema.Boolean) })),
      }),
      execute: ({ channelId, roleId, query }) => rest((api) => api.get(`/channels/${channelId}/permissions/role/${roleId}`, {
        query: makeURLSearchParams(query),
      })),
    }),
    discord_followAnnouncementChannel: effectTool({
      description: "Forward announcements to a destination channel.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        body: Schema.Struct({ webhook_channel_id: snowflake }),
      }),
      // Register the destination channel as a follower of the announcement channel:
      execute: ({ channelId, body }) => rest((api) => api.post(`/channels/${channelId}/followers`, { body })),
    }),
    discord_triggerTyping: effectTool({
      description: "Show the bot's typing indicator in a channel.",
      inputSchema: Schema.Struct({ channelId: snowflake }),
      execute: ({ channelId }) => rest((api) => api.post(`/channels/${channelId}/typing`)),
    }),
    discord_createPrivateThread: effectTool({
      description: "Create a private thread in a guild text channel.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        reason: Schema.optionalKey(auditReason),
        body: Schema.Struct({
          name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
          auto_archive_duration: Schema.optionalKey(autoArchiveDuration),
          rate_limit_per_user: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(21600))),
          type: Schema.Literal(12).annotate({ default: 12 }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(12))),
          invitable: Schema.optionalKey(Schema.Boolean),
        }),
      }),
      execute: ({ channelId, reason, body }) => rest((api) => api.post(`/channels/${channelId}/threads`, { reason, body })),
    }),
    discord_createForumPost: effectTool({
      description: "Create a post in a forum or media channel.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        body: Schema.Struct({
          name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
          auto_archive_duration: Schema.optionalKey(autoArchiveDuration),
          rate_limit_per_user: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(21600))),
          message: Schema.Struct({
            content: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2000))),
            embeds: Schema.optionalKey(Schema.Array(jsonObject).check(Schema.isMaxLength(10))),
            components: Schema.optionalKey(Schema.Array(jsonObject)),
            sticker_ids: Schema.optionalKey(Schema.Array(snowflake).check(Schema.isMaxLength(3))),
            flags: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
          }),
          applied_tags: Schema.optionalKey(Schema.Array(snowflake).check(Schema.isMaxLength(5))),
        }),
        reason: Schema.optionalKey(auditReason),
      }),
      // Restrict mentions in the first message of the forum thread:
      execute: ({ channelId, body, reason }) => tryDiscord(() => client.rest.post(Routes.threads(channelId), {
        body: { ...body, message: { ...body.message, allowed_mentions: { parse: ["users", "roles"] } } },
        reason,
      })),
    }),
    discord_getActiveThreads: effectTool({
      description: "List active guild threads visible to the bot.",
      inputSchema: Schema.Struct({ guildId: snowflake }),
      execute: ({ guildId }) => rest((api) => api.get(`/guilds/${guildId}/threads/active`)),
    }),
    discord_getPublicArchivedThreads: effectTool({
      description: "List archived public threads in a channel.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        query: Schema.optionalKey(Schema.Struct({
          limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100))),
          before: Schema.optionalKey(isoDateTime),
        })),
      }),
      execute: ({ channelId, query }) => rest((api) => api.get(`/channels/${channelId}/threads/archived/public`, {
        query: makeURLSearchParams(query),
      })),
    }),
    discord_getPrivateArchivedThreads: effectTool({
      description: "List archived private threads in a channel.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        query: Schema.optionalKey(Schema.Struct({
          limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100))),
          before: Schema.optionalKey(isoDateTime),
        })),
      }),
      execute: ({ channelId, query }) => rest((api) => api.get(`/channels/${channelId}/threads/archived/private`, {
        query: makeURLSearchParams(query),
      })),
    }),
    discord_getJoinedArchivedThreads: effectTool({
      description: "List archived private threads the bot joined.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        query: Schema.optionalKey(Schema.Struct({
          limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100))),
          before: Schema.optionalKey(snowflake),
        })),
      }),
      // Query the archive for private threads the bot joined:
      execute: ({ channelId, query }) => rest((api) => api.get(`/channels/${channelId}/users/@me/threads/archived/private`, {
        query: makeURLSearchParams(query),
      })),
    }),
    discord_joinThread: effectTool({
      description: "Join a thread.",
      inputSchema: Schema.Struct({ threadId: snowflake }),
      execute: ({ threadId }) => rest((api) => api.put(`/channels/${threadId}/thread-members/@me`)),
    }),
    discord_leaveThread: effectTool({
      description: "Leave a thread.",
      inputSchema: Schema.Struct({ threadId: snowflake }),
      execute: ({ threadId }) => rest((api) => api.delete(`/channels/${threadId}/thread-members/@me`)),
    }),
    discord_addThreadMember: effectTool({
      description: "Add a guild member to a thread.",
      inputSchema: Schema.Struct({
        threadId: snowflake,
        userId: snowflake,
      }),
      execute: ({ threadId, userId }) => rest((api) => api.put(`/channels/${threadId}/thread-members/${userId}`)),
    }),
    discord_removeThreadMember: effectTool({
      description: "Remove a member from a thread.",
      inputSchema: Schema.Struct({
        threadId: snowflake,
        userId: snowflake,
      }),
      execute: ({ threadId, userId }) => rest((api) => api.delete(`/channels/${threadId}/thread-members/${userId}`)),
    }),
    discord_getThreadMember: effectTool({
      description: "Get a thread member.",
      inputSchema: Schema.Struct({
        threadId: snowflake,
        userId: snowflake,
        query: Schema.optionalKey(Schema.Struct({ with_member: Schema.optionalKey(Schema.Boolean) })),
      }),
      execute: ({ threadId, userId, query }) => rest((api) => api.get(`/channels/${threadId}/thread-members/${userId}`, {
        query: makeURLSearchParams(query),
      })),
    }),
    discord_getThreadMembers: effectTool({
      description: "List thread members.",
      inputSchema: Schema.Struct({
        threadId: snowflake,
        query: Schema.optionalKey(Schema.Struct({
          with_member: Schema.optionalKey(Schema.Boolean),
          after: Schema.optionalKey(snowflake),
          limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100))),
        })),
      }),
      execute: ({ threadId, query }) => rest((api) => api.get(`/channels/${threadId}/thread-members`, {
        query: makeURLSearchParams(query),
      })),
    }),

    // Messages and Polls:
    discord_getMessage: effectTool({
      description: "Get a message by ID.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        messageId: snowflake,
      }),
      execute: ({ channelId, messageId }) => rest((api) => api.get(`/channels/${channelId}/messages/${messageId}`)),
    }),
    discord_searchGuildMessages: effectTool({
      description: "Search indexed messages within the specified guild channels.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        query: Schema.Struct({
          content: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1024))),
          channel_id: Schema.Array(snowflake).check(Schema.isMinLength(1), Schema.isMaxLength(500)),
          author_id: Schema.optionalKey(Schema.Array(snowflake).check(Schema.isMaxLength(100))),
          author_type: Schema.optionalKey(Schema.Array(Schema.String)),
          mentions: Schema.optionalKey(Schema.Array(snowflake).check(Schema.isMaxLength(100))),
          mentions_role_id: Schema.optionalKey(Schema.Array(snowflake).check(Schema.isMaxLength(100))),
          mention_everyone: Schema.optionalKey(Schema.Boolean),
          pinned: Schema.optionalKey(Schema.Boolean),
          has: Schema.optionalKey(Schema.Array(Schema.String)),
          embed_type: Schema.optionalKey(Schema.Array(Schema.String)),
          embed_provider: Schema.optionalKey(Schema.Array(Schema.String).check(Schema.isMaxLength(100))),
          link_hostname: Schema.optionalKey(Schema.Array(Schema.String).check(Schema.isMaxLength(100))),
          attachment_filename: Schema.optionalKey(Schema.Array(Schema.String).check(Schema.isMaxLength(100))),
          attachment_extension: Schema.optionalKey(Schema.Array(Schema.String).check(Schema.isMaxLength(100))),
          replied_to_user_id: Schema.optionalKey(Schema.Array(snowflake).check(Schema.isMaxLength(100))),
          replied_to_message_id: Schema.optionalKey(Schema.Array(snowflake).check(Schema.isMaxLength(100))),
          include_nsfw: Schema.optionalKey(Schema.Boolean),
          sort_by: Schema.optionalKey(Schema.Literals(["timestamp", "relevance"])),
          sort_order: Schema.optionalKey(Schema.Literals(["asc", "desc"])),
          slop: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(100))),
          limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(25))),
          offset: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(9975))),
          min_id: Schema.optionalKey(snowflake),
          max_id: Schema.optionalKey(snowflake),
        }),
      }),
      execute: ({ guildId, query }) => rest((api) => api.get(`/guilds/${guildId}/messages/search`, {
        query: makeURLSearchParams(query),
      })),
    }),
    discord_sendRichMessage: effectTool({
      description: "Send a Discord message with embeds, components, stickers, TTS or files.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        body: Schema.Struct({
          content: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2000))),
          embeds: Schema.optionalKey(Schema.Array(jsonObject).check(Schema.isMaxLength(10))),
          components: Schema.optionalKey(Schema.Array(jsonObject)),
          sticker_ids: Schema.optionalKey(Schema.Array(snowflake).check(Schema.isMaxLength(3))),
          flags: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
          tts: Schema.optionalKey(Schema.Boolean),
          files: Schema.optionalKey(Schema.Array(Schema.Struct({ url: httpUrl, name: Schema.String.check(Schema.isMinLength(1)) })).check(Schema.isMaxLength(10))),
        }),
      }),
      execute: ({ channelId, body: { files, ...body } }) => Effect.gen(function* () {
      // Pair multipart files with their attachment IDs and restrict mention parsing:
        const resolvedFiles = files === undefined ? undefined : yield* Effect.forEach(files, ({ url, name }) => tryDiscord(() => MessagePayload.resolveFile({ attachment: url, name })), { concurrency: "unbounded" });
        return yield* tryDiscord(() => client.rest.post(Routes.channelMessages(channelId), {
          body: { ...body, attachments: files?.map(({ name }, index) => ({ id: index, filename: name })), allowed_mentions: { parse: ["users", "roles"] } },
          files: resolvedFiles,
        }));
      }),
    }),
    discord_editRichMessage: effectTool({
      description: "Edit the text, embeds, components or retained attachments of the bot's message.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        messageId: snowflake,
        body: Schema.Struct({
          content: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(2000)))),
          embeds: Schema.optionalKey(Schema.Array(jsonObject).check(Schema.isMaxLength(10))),
          components: Schema.optionalKey(Schema.Array(jsonObject)),
          flags: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
          attachments: Schema.optionalKey(Schema.Array(Schema.Struct({
            id: snowflake,
            description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1024))),
          }))),
        }),
      }),
      // Restrict mention parsing when updating the message body:
      execute: ({ channelId, messageId, body }) => tryDiscord(() => client.rest.patch(Routes.channelMessage(channelId, messageId), {
        body: { ...body, allowed_mentions: { parse: ["users", "roles"] } },
      })),
    }),
    discord_forwardMessage: effectTool({
      description: "Forward an existing message to another channel.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        messageId: snowflake,
        toChannelId: snowflake,
        guildId: Schema.optionalKey(snowflake),
      }),
      // Send a forward reference to the original message:
      execute: ({ channelId, messageId, toChannelId, guildId }) => tryDiscord(() => client.rest.post(Routes.channelMessages(toChannelId), {
        body: { message_reference: { type: 1, channel_id: channelId, message_id: messageId, guild_id: guildId }, allowed_mentions: { parse: [] } },
      })),
    }),
    discord_crosspostMessage: effectTool({
      description: "Publish an announcement message to following channels.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        messageId: snowflake,
      }),
      execute: ({ channelId, messageId }) => rest((api) => api.post(`/channels/${channelId}/messages/${messageId}/crosspost`)),
    }),
    discord_bulkDeleteMessages: effectTool({
      description: "Delete 2–100 guild messages less than two weeks old.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        reason: Schema.optionalKey(auditReason),
        body: Schema.Struct({
          messages: Schema.Array(snowflake).check(Schema.isMinLength(2), Schema.isMaxLength(100)),
        }),
      }),
      execute: ({ channelId, reason, body }) => rest((api) => api.post(`/channels/${channelId}/messages/bulk-delete`, { reason, body })),
    }),
    discord_unpinMessage: effectTool({
      description: "Unpin a message.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        messageId: snowflake,
        reason: Schema.optionalKey(auditReason),
      }),
      execute: ({ channelId, messageId, reason }) => rest((api) => api.delete(`/channels/${channelId}/messages/pins/${messageId}`, { reason })),
    }),
    discord_getReactionUsers: effectTool({
      description: "List users who used an emoji reaction.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        messageId: snowflake,
        emoji: Schema.String.check(Schema.isMinLength(1)).annotate({ description: "Unicode emoji, name:id or custom emoji markup" }),
        after: Schema.optionalKey(snowflake),
        limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100))),
        type: Schema.optionalKey(Schema.Literals([0, 1]).annotate({ description: "0 normal, 1 super reaction" })),
      }),
      execute: ({ channelId, messageId, emoji, after, limit, type }) => Effect.gen(function* () {
      // Build the reaction pagination options:
        const query = new URLSearchParams();
        if (after !== undefined) query.set("after", after);
        if (limit !== undefined) query.set("limit", String(limit));
        if (type !== undefined) query.set("type", String(type));

        // Resolve the emoji for the reaction route:
        const parsedEmoji = parseEmoji(emoji);
        if (parsedEmoji === null) return yield* new DiscordToolError({ message: "Invalid emoji" });
        const reaction = encodeURIComponent(parsedEmoji.id === undefined ? parsedEmoji.name : `${parsedEmoji.name}:${parsedEmoji.id}`);
        return yield* tryDiscord(() => client.rest.get(Routes.channelMessageReaction(channelId, messageId, reaction), { query }));
      }),
    }),
    discord_removeReaction: effectTool({
      description: "Remove the bot's reaction or a specified user's reaction.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        messageId: snowflake,
        emoji: Schema.String.check(Schema.isMinLength(1)).annotate({ description: "Unicode emoji, name:id or custom emoji markup" }),
        userId: Schema.optionalKey(snowflake),
      }),
      execute: ({ channelId, messageId, emoji, userId }) => Effect.gen(function* () {
      // Resolve the emoji for the reaction route:
        const parsedEmoji = parseEmoji(emoji);
        if (parsedEmoji === null) return yield* new DiscordToolError({ message: "Invalid emoji" });
        const reaction = encodeURIComponent(parsedEmoji.id === undefined ? parsedEmoji.name : `${parsedEmoji.name}:${parsedEmoji.id}`);

        // Choose the route for the bot's reaction or the specified user's reaction:
        const route = userId === undefined ? Routes.channelMessageOwnReaction(channelId, messageId, reaction) : Routes.channelMessageUserReaction(channelId, messageId, reaction, userId);
        yield* tryDiscord(() => client.rest.delete(route));
        return {};
      }),
    }),
    discord_clearEmojiReactions: effectTool({
      description: "Remove all reactions with one emoji from a message.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        messageId: snowflake,
        emoji: Schema.String.check(Schema.isMinLength(1)).annotate({ description: "Unicode emoji, name:id or custom emoji markup" }),
      }),
      execute: ({ channelId, messageId, emoji }) => Effect.gen(function* () {
      // Resolve the emoji for the reaction route:
        const parsedEmoji = parseEmoji(emoji);
        if (parsedEmoji === null) return yield* new DiscordToolError({ message: "Invalid emoji" });
        const reaction = encodeURIComponent(parsedEmoji.id === undefined ? parsedEmoji.name : `${parsedEmoji.name}:${parsedEmoji.id}`);
        yield* tryDiscord(() => client.rest.delete(Routes.channelMessageReaction(channelId, messageId, reaction)));
        return {};
      }),
    }),
    discord_clearMessageReactions: effectTool({
      description: "Remove all reactions from a message.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        messageId: snowflake,
      }),
      execute: ({ channelId, messageId }) => rest((api) => api.delete(`/channels/${channelId}/messages/${messageId}/reactions`)),
    }),
    discord_endPoll: effectTool({
      description: "End a poll created by the bot.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        messageId: snowflake,
      }),
      execute: ({ channelId, messageId }) => rest((api) => api.post(`/channels/${channelId}/polls/${messageId}/expire`)),
    }),
    discord_getPollVoters: effectTool({
      description: "List voters for a specific poll answer.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        messageId: snowflake,
        answer: Schema.String.check(Schema.isMinLength(1), Schema.isPattern(/^[\w-]+$/u)),
        query: Schema.optionalKey(Schema.Struct({
          after: Schema.optionalKey(snowflake),
          limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100))),
        })),
      }),
      execute: ({ channelId, messageId, answer, query }) => rest((api) => api.get(`/channels/${channelId}/polls/${messageId}/answers/${encodeURIComponent(answer)}`, {
        query: makeURLSearchParams(query),
      })),
    }),

    // Roles and Auto Mod:
    discord_getRole: effectTool({
      description: "Get a guild role and its permissions.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        roleId: snowflake,
      }),
      execute: ({ guildId, roleId }) => rest((api) => api.get(`/guilds/${guildId}/roles/${roleId}`)),
    }),
    discord_editRole: effectTool({
      description: "Edit a guild role.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        roleId: snowflake,
        reason: Schema.optionalKey(auditReason),
        body: Schema.Struct({
          name: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(100))),
          permissions: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^\d+$/u))),
          colors: Schema.optionalKey(Schema.Struct({
            primary_color: Schema.Int,
            secondary_color: Schema.optionalKey(Schema.Int),
            tertiary_color: Schema.optionalKey(Schema.Int),
          })),
          hoist: Schema.optionalKey(Schema.Boolean),
          mentionable: Schema.optionalKey(Schema.Boolean),
          icon: Schema.optionalKey(Schema.NullOr(imageData)),
          unicode_emoji: Schema.optionalKey(Schema.NullOr(Schema.String)),
        }),
      }),
      execute: ({ guildId, roleId, reason, body }) => rest((api) => api.patch(`/guilds/${guildId}/roles/${roleId}`, { reason, body })),
    }),
    discord_deleteRole: effectTool({
      description: "Delete a guild role.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        roleId: snowflake,
        reason: Schema.optionalKey(auditReason),
      }),
      execute: ({ guildId, roleId, reason }) => rest((api) => api.delete(`/guilds/${guildId}/roles/${roleId}`, { reason })),
    }),
    discord_reorderRoles: effectTool({
      description: "Reorder guild roles.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        reason: Schema.optionalKey(auditReason),
        body: Schema.Array(Schema.Struct({
          id: snowflake,
          position: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
        })).check(Schema.isMinLength(1)),
      }),
      execute: ({ guildId, reason, body }) => rest((api) => api.patch(`/guilds/${guildId}/roles`, { reason, body })),
    }),
    discord_getRoleMemberCounts: effectTool({
      description: "Get member counts by role in a guild.",
      inputSchema: Schema.Struct({ guildId: snowflake }),
      execute: ({ guildId }) => rest((api) => api.get(`/guilds/${guildId}/roles/member-counts`)),
    }),
    discord_listAutoModerationRules: effectTool({
      description: "List guild AutoMod rules.",
      inputSchema: Schema.Struct({ guildId: snowflake }),
      execute: ({ guildId }) => rest((api) => api.get(`/guilds/${guildId}/auto-moderation/rules`)),
    }),
    discord_getAutoModerationRule: effectTool({
      description: "Get an AutoMod rule.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        ruleId: snowflake,
      }),
      execute: ({ guildId, ruleId }) => rest((api) => api.get(`/guilds/${guildId}/auto-moderation/rules/${ruleId}`)),
    }),
    discord_createAutoModerationRule: effectTool({
      description: "Create an AutoMod rule.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        reason: Schema.optionalKey(auditReason),
        body: Schema.Struct({
          name: Schema.String.check(Schema.isMinLength(1)),
          event_type: Schema.Int,
          trigger_metadata: Schema.optionalKey(jsonObject),
          actions: Schema.Array(Schema.Struct({ type: Schema.Int, metadata: Schema.optionalKey(jsonObject) })),
          enabled: Schema.optionalKey(Schema.Boolean),
          exempt_roles: Schema.optionalKey(Schema.Array(snowflake)),
          exempt_channels: Schema.optionalKey(Schema.Array(snowflake)),
          trigger_type: Schema.Int,
        }),
      }),
      execute: ({ guildId, reason, body }) => rest((api) => api.post(`/guilds/${guildId}/auto-moderation/rules`, { reason, body })),
    }),
    discord_editAutoModerationRule: effectTool({
      description: "Edit an AutoMod rule.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        ruleId: snowflake,
        reason: Schema.optionalKey(auditReason),
        body: Schema.Struct({
          name: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
          event_type: Schema.optionalKey(Schema.Int),
          trigger_metadata: Schema.optionalKey(jsonObject),
          actions: Schema.optionalKey(Schema.Array(Schema.Struct({ type: Schema.Int, metadata: Schema.optionalKey(jsonObject) }))),
          enabled: Schema.optionalKey(Schema.Boolean),
          exempt_roles: Schema.optionalKey(Schema.Array(snowflake)),
          exempt_channels: Schema.optionalKey(Schema.Array(snowflake)),
        }),
      }),
      execute: ({ guildId, ruleId, reason, body }) => rest((api) => api.patch(`/guilds/${guildId}/auto-moderation/rules/${ruleId}`, { reason, body })),
    }),
    discord_deleteAutoModerationRule: effectTool({
      description: "Delete an AutoMod rule.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        ruleId: snowflake,
        reason: Schema.optionalKey(auditReason),
      }),
      execute: ({ guildId, ruleId, reason }) => rest((api) => api.delete(`/guilds/${guildId}/auto-moderation/rules/${ruleId}`, { reason })),
    }),

    // Invites and Webhooks:
    discord_getInvite: effectTool({
      description: "Get an invite by code.",
      inputSchema: Schema.Struct({
        code: Schema.String.check(Schema.isMinLength(1), Schema.isPattern(/^[\w-]+$/u)),
        query: Schema.optionalKey(Schema.Struct({
          with_counts: Schema.optionalKey(Schema.Boolean),
          with_expiration: Schema.optionalKey(Schema.Boolean),
          guild_scheduled_event_id: Schema.optionalKey(snowflake),
        })),
      }),
      execute: ({ code, query }) => rest((api) => api.get(`/invites/${encodeURIComponent(code)}`, {
        query: makeURLSearchParams(query),
      })),
    }),
    discord_getChannelInvites: effectTool({
      description: "List channel invites.",
      inputSchema: Schema.Struct({ channelId: snowflake }),
      execute: ({ channelId }) => rest((api) => api.get(`/channels/${channelId}/invites`)),
    }),
    discord_getGuildInvites: effectTool({
      description: "List guild invites.",
      inputSchema: Schema.Struct({ guildId: snowflake }),
      execute: ({ guildId }) => rest((api) => api.get(`/guilds/${guildId}/invites`)),
    }),
    discord_deleteInvite: effectTool({
      description: "Revoke an invite.",
      inputSchema: Schema.Struct({
        code: Schema.String.check(Schema.isMinLength(1), Schema.isPattern(/^[\w-]+$/u)),
        reason: Schema.optionalKey(auditReason),
      }),
      execute: ({ code, reason }) => rest((api) => api.delete(`/invites/${encodeURIComponent(code)}`, { reason })),
    }),
    discord_getGuildWebhooks: effectTool({
      description: "List guild webhooks.",
      inputSchema: Schema.Struct({ guildId: snowflake }),
      execute: ({ guildId }) => Effect.gen(function* () {
        const guild = yield* tryDiscord(() => client.guilds.fetch(guildId));
        return (yield* tryDiscord(() => guild.fetchWebhooks())).map((webhook) => ({
          id: webhook.id,
          name: webhook.name,
          channelId: webhook.channelId,
          type: webhook.type,
          avatarUrl: webhook.avatarURL(),
        }));
      }),
    }),
    discord_getWebhook: effectTool({
      description: "Get webhook details.",
      inputSchema: Schema.Struct({ webhookId: snowflake }),
      execute: ({ webhookId }) => Effect.gen(function* () {
        const webhook = yield* tryDiscord(() => client.fetchWebhook(webhookId));
        return {
          id: webhook.id,
          name: webhook.name,
          channelId: webhook.channelId,
          type: webhook.type,
          avatarUrl: webhook.avatarURL(),
        };
      }),
    }),
    discord_editWebhook: effectTool({
      description: "Edit a webhook's name, avatar or channel.",
      inputSchema: Schema.Struct({
        webhookId: snowflake,
        body: Schema.Struct({
          name: Schema.optionalKey(Schema.String),
          avatar: Schema.optionalKey(Schema.NullOr(Schema.String)),
          channel_id: Schema.optionalKey(snowflake),
        }),
        reason: Schema.optionalKey(auditReason),
      }),
      execute: ({ webhookId, body, reason }) => Effect.gen(function* () {
        const webhook = yield* tryDiscord(() => client.fetchWebhook(webhookId));
        const editedWebhook = yield* tryDiscord(() => webhook.edit({ name: body.name, avatar: body.avatar, channel: body.channel_id, reason }));
        return {
          id: editedWebhook.id,
          name: editedWebhook.name,
          channelId: editedWebhook.channelId,
          type: editedWebhook.type,
          avatarUrl: editedWebhook.avatarURL(),
        };
      }),
    }),
    discord_deleteWebhook: effectTool({
      description: "Delete a webhook.",
      inputSchema: Schema.Struct({
        webhookId: snowflake,
        reason: Schema.optionalKey(auditReason),
      }),
      execute: ({ webhookId, reason }) => rest((api) => api.delete(`/webhooks/${webhookId}`, { reason })),
    }),
    discord_getWebhookMessage: effectTool({
      description: "Get a message sent by a webhook.",
      inputSchema: Schema.Struct({
        webhookId: snowflake,
        messageId: snowflake,
        threadId: Schema.optionalKey(snowflake),
      }),
      execute: ({ webhookId, messageId, threadId }) => Effect.gen(function* () {
      // Fetch the message through its webhook, using the thread when supplied:
        const webhook = yield* tryDiscord(() => client.fetchWebhook(webhookId));
        const message = yield* tryDiscord(() => webhook.fetchMessage(messageId, { threadId }));
        return { id: message.id, content: message.content, channelId: message.channelId, createdAt: message.createdAt.toISOString() };
      }),
    }),
    discord_editWebhookMessage: effectTool({
      description: "Edit the text of a webhook message.",
      inputSchema: Schema.Struct({
        webhookId: snowflake,
        messageId: snowflake,
        threadId: Schema.optionalKey(snowflake),
        content: Schema.NullOr(Schema.String.check(Schema.isMaxLength(2000))),
      }),
      execute: ({ webhookId, messageId, threadId, content }) => Effect.gen(function* () {
      // Edit through the original webhook and restrict mention parsing:
        const webhook = yield* tryDiscord(() => client.fetchWebhook(webhookId));
        const message = yield* tryDiscord(() => webhook.editMessage(messageId, { content, threadId, allowedMentions: { parse: ["users", "roles"] } }));
        return { messageId: message.id };
      }),
    }),
    discord_deleteWebhookMessage: effectTool({
      description: "Delete a message sent by a webhook.",
      inputSchema: Schema.Struct({
        webhookId: snowflake,
        messageId: snowflake,
        threadId: Schema.optionalKey(snowflake),
      }),
      execute: ({ webhookId, messageId, threadId }) => Effect.gen(function* () {
      // Delete through the original webhook, using the thread when supplied:
        const webhook = yield* tryDiscord(() => client.fetchWebhook(webhookId));
        yield* tryDiscord(() => webhook.deleteMessage(messageId, threadId));
        return {};
      }),
    }),

    // Expressions and events:
    discord_getGuildEmoji: effectTool({
      description: "Get a custom guild emoji.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        emojiId: snowflake,
      }),
      execute: ({ guildId, emojiId }) => rest((api) => api.get(`/guilds/${guildId}/emojis/${emojiId}`)),
    }),
    discord_editEmoji: effectTool({
      description: "Edit a guild emoji's name or allowed roles.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        emojiId: snowflake,
        reason: Schema.optionalKey(auditReason),
        body: Schema.Struct({
          name: Schema.optionalKey(Schema.String.check(Schema.isMinLength(2), Schema.isMaxLength(32))),
          roles: Schema.optionalKey(Schema.NullOr(Schema.Array(snowflake))),
        }),
      }),
      execute: ({ guildId, emojiId, reason, body }) => rest((api) => api.patch(`/guilds/${guildId}/emojis/${emojiId}`, { reason, body })),
    }),
    discord_deleteEmoji: effectTool({
      description: "Delete a custom guild emoji.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        emojiId: snowflake,
        reason: Schema.optionalKey(auditReason),
      }),
      execute: ({ guildId, emojiId, reason }) => rest((api) => api.delete(`/guilds/${guildId}/emojis/${emojiId}`, { reason })),
    }),
    discord_getApplicationEmojis: effectTool({
      description: "List emojis owned by the application.",
      inputSchema: Schema.Struct({ applicationId: snowflake }),
      execute: ({ applicationId }) => rest((api) => api.get(`/applications/${applicationId}/emojis`)),
    }),
    discord_getApplicationEmoji: effectTool({
      description: "Get an application emoji.",
      inputSchema: Schema.Struct({
        applicationId: snowflake,
        emojiId: snowflake,
      }),
      execute: ({ applicationId, emojiId }) => rest((api) => api.get(`/applications/${applicationId}/emojis/${emojiId}`)),
    }),
    discord_getSticker: effectTool({
      description: "Get a sticker by ID.",
      inputSchema: Schema.Struct({ stickerId: snowflake }),
      execute: ({ stickerId }) => rest((api) => api.get(`/stickers/${stickerId}`)),
    }),
    discord_getGuildStickers: effectTool({
      description: "List custom guild stickers.",
      inputSchema: Schema.Struct({ guildId: snowflake }),
      execute: ({ guildId }) => rest((api) => api.get(`/guilds/${guildId}/stickers`)),
    }),
    discord_getGuildSticker: effectTool({
      description: "Get a custom guild sticker.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        stickerId: snowflake,
      }),
      execute: ({ guildId, stickerId }) => rest((api) => api.get(`/guilds/${guildId}/stickers/${stickerId}`)),
    }),
    discord_createSticker: effectTool({
      description: "Create a guild sticker from a PNG, APNG, GIF or Lottie URL.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        url: httpUrl,
        name: Schema.String.check(Schema.isMinLength(2), Schema.isMaxLength(30)),
        tags: Schema.String.check(Schema.isMaxLength(200)),
        description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(100))),
        reason: Schema.optionalKey(auditReason),
      }),
      execute: ({ guildId, url, name, tags, description, reason }) => Effect.gen(function* () {
      // Upload the sticker file to the target guild and return its URL:
        const guild = yield* tryDiscord(() => client.guilds.fetch(guildId));
        const sticker = yield* tryDiscord(() => guild.stickers.create({ file: url, name, tags, description, reason }));
        return { id: sticker.id, name: sticker.name, url: sticker.url };
      }),
    }),
    discord_editSticker: effectTool({
      description: "Edit a custom guild sticker.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        stickerId: snowflake,
        reason: Schema.optionalKey(auditReason),
        body: Schema.Struct({
          name: Schema.optionalKey(Schema.String.check(Schema.isMinLength(2), Schema.isMaxLength(30))),
          description: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(100)))),
          tags: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
        }),
      }),
      execute: ({ guildId, stickerId, reason, body }) => rest((api) => api.patch(`/guilds/${guildId}/stickers/${stickerId}`, { reason, body })),
    }),
    discord_deleteSticker: effectTool({
      description: "Delete a custom guild sticker.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        stickerId: snowflake,
        reason: Schema.optionalKey(auditReason),
      }),
      execute: ({ guildId, stickerId, reason }) => rest((api) => api.delete(`/guilds/${guildId}/stickers/${stickerId}`, { reason })),
    }),
    discord_getGuildEvents: effectTool({
      description: "List scheduled guild events.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        query: Schema.optionalKey(Schema.Struct({ with_user_count: Schema.optionalKey(Schema.Boolean) })),
      }),
      execute: ({ guildId, query }) => rest((api) => api.get(`/guilds/${guildId}/scheduled-events`, {
        query: makeURLSearchParams(query),
      })),
    }),
    discord_getGuildEvent: effectTool({
      description: "Get a scheduled guild event.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        eventId: snowflake,
        query: Schema.optionalKey(Schema.Struct({ with_user_count: Schema.optionalKey(Schema.Boolean) })),
      }),
      execute: ({ guildId, eventId, query }) => rest((api) => api.get(`/guilds/${guildId}/scheduled-events/${eventId}`, {
        query: makeURLSearchParams(query),
      })),
    }),
    discord_editGuildEvent: effectTool({
      description: "Edit an event or change its status (1 scheduled, 2 active, 3 completed, 4 canceled).",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        eventId: snowflake,
        reason: Schema.optionalKey(auditReason),
        body: Schema.Struct({
          name: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100))),
          description: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(1000)))),
          scheduled_start_time: Schema.optionalKey(isoDateTime),
          scheduled_end_time: Schema.optionalKey(Schema.NullOr(isoDateTime)),
          channel_id: Schema.optionalKey(Schema.NullOr(snowflake)),
          entity_type: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(3))),
          entity_metadata: Schema.optionalKey(Schema.NullOr(Schema.Struct({ location: Schema.String.check(Schema.isMaxLength(100)) }))),
          privacy_level: Schema.optionalKey(Schema.Literal(2)),
          status: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(4))),
          image: Schema.optionalKey(Schema.NullOr(imageData)),
          recurrence_rule: Schema.optionalKey(Schema.NullOr(jsonObject)),
        }),
      }),
      execute: ({ guildId, eventId, reason, body }) => rest((api) => api.patch(`/guilds/${guildId}/scheduled-events/${eventId}`, { reason, body })),
    }),
    discord_deleteGuildEvent: effectTool({
      description: "Delete a scheduled guild event.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        eventId: snowflake,
        reason: Schema.optionalKey(auditReason),
      }),
      execute: ({ guildId, eventId, reason }) => rest((api) => api.delete(`/guilds/${guildId}/scheduled-events/${eventId}`, { reason })),
    }),
    discord_getGuildEventSubscribers: effectTool({
      description: "List users interested in a scheduled guild event.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        eventId: snowflake,
        query: Schema.optionalKey(Schema.Struct({
          limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100))),
          before: Schema.optionalKey(snowflake),
          after: Schema.optionalKey(snowflake),
          with_member: Schema.optionalKey(Schema.Boolean),
        })),
      }),
      execute: ({ guildId, eventId, query }) => rest((api) => api.get(`/guilds/${guildId}/scheduled-events/${eventId}/users`, {
        query: makeURLSearchParams(query),
      })),
    }),
    // Direct messages:
    discord_openDm: effectTool({
      description: "Open a direct message channel with a user.",
      inputSchema: Schema.Struct({ body: Schema.Struct({ recipient_id: snowflake }) }),
      execute: ({ body }) => rest((api) => api.post("/users/@me/channels", { body })),
    }),

    // Guilds:

    discord_getGuildInfo: effectTool({
      description: "Get a guild summary.",
      inputSchema: Schema.Struct({ guildId: Schema.String }),
      execute: ({ guildId }) => Effect.gen(function* () {
      // Fetch the guild and return its ownership and member count:
        const guild = yield* tryDiscord(() => client.guilds.fetch(guildId));

        return {
          id: guild.id,
          name: guild.name,
          memberCount: guild.memberCount,
          ownerId: guild.ownerId,
          iconUrl: guild.iconURL(),
          createdAt: guild.createdAt.toISOString(),
        };
      }),
    }),

    discord_getAuditLog: effectTool({
      description: "List recent guild audit log entries.",
      inputSchema: Schema.Struct({
        guildId: Schema.String,
        limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100)).annotate({ description: "Number of entries to fetch (default: 10)" })),
        actionType: Schema.optionalKey(Schema.Enum(AuditLogEvent)),
        userId: Schema.optionalKey(Schema.String),
        before: Schema.optionalKey(Schema.String),
        after: Schema.optionalKey(Schema.String),
      }),
      execute: ({ guildId, limit = 10, actionType, userId, before, after }) => Effect.gen(function* () {
      // Read the requested page of audit entries and report the actors and targets:
        const guild = yield* tryDiscord(() => client.guilds.fetch(guildId));

        const auditLogs = yield* tryDiscord(() => guild.fetchAuditLogs({ limit, type: actionType, user: userId, before, after }));

        return auditLogs.entries.map((entry) => ({
          id: entry.id,
          action: AuditLogEvent[entry.action],
          actionType: entry.actionType,
          executorId: entry.executorId,
          executorUsername: entry.executor?.username ?? null,
          targetId: entry.targetId,
          reason: entry.reason,
          createdAt: entry.createdAt.toISOString(),
        }));
      }),
    }),

    // Channels:

    discord_getChannels: effectTool({
      description: "List guild channels, optionally filtered by name.",
      inputSchema: Schema.Struct({
        guildId: Schema.String,
        nameFilter: Schema.optionalKey(Schema.String.annotate({ description: "Filter channels by name (case-insensitive, spaces ignored)" })),
      }),
      execute: ({ guildId, nameFilter }) => Effect.gen(function* () {
      // Read all guild channels before applying the optional name filter:
        const guild = yield* tryDiscord(() => client.guilds.fetch(guildId));

        let channels = (yield* tryDiscord(() => guild.channels.fetch())).filter((channel) => channel !== null).map((channel) => ({
          id: channel.id,
          name: channel.name,
          type: ChannelType[channel.type],
        }));

        if (nameFilter !== undefined && nameFilter !== "") {
          const filter = nameFilter.toLowerCase().replace(/\s+/gu, "");
          channels = channels.filter((channel) => {
            const channelName = channel.name.toLowerCase().replace(/\s+/gu, "");
            return channelName.includes(filter);
          });
        }

        return channels;
      }),
    }),

    discord_getChannelInfo: effectTool({
      description: "Get a channel summary.",
      inputSchema: Schema.Struct({ channelId: Schema.String }),
      execute: ({ channelId }) => Effect.gen(function* () {
      // Fetch the channel and return the fields supported by its type:
        const channel = yield* tryDiscord(() => client.channels.fetch(channelId));
        if (channel === null) return yield* new DiscordToolError({ message: "Channel not found" });

        return {
          id: channel.id,
          name: "name" in channel ? channel.name : null,
          type: ChannelType[channel.type],
          guildId: "guild" in channel ? channel.guild.id : null,
          parentId: "parentId" in channel ? channel.parentId : null,
          nsfw: "nsfw" in channel ? channel.nsfw : undefined,
          topic: "topic" in channel ? channel.topic : null,
        };
      }),
    }),

    discord_createChannel: effectTool({
      description: "Create a guild channel.",
      inputSchema: Schema.Struct({
        guildId: Schema.String,
        name: Schema.String.annotate({ description: "The name for the new channel" }),
        type: Schema.Literals(["text", "voice", "category", "announcement", "stage", "forum", "media"]),
        categoryId: Schema.optionalKey(Schema.String.annotate({ description: "Category ID to place the channel under" })),
      }),
      execute: ({ guildId, name, type, categoryId }) => Effect.gen(function* () {
      // Create the channel with the requested Discord type and settings:
        const guild = yield* tryDiscord(() => client.guilds.fetch(guildId));

        const channelTypes = {
          text: ChannelType.GuildText,
          voice: ChannelType.GuildVoice,
          category: ChannelType.GuildCategory,
          announcement: ChannelType.GuildAnnouncement,
          stage: ChannelType.GuildStageVoice,
          forum: ChannelType.GuildForum,
          media: ChannelType.GuildMedia,
        } as const;

        const channel = yield* tryDiscord(() => guild.channels.create({
          name,
          type: channelTypes[type],
          parent: categoryId ?? undefined,
        }));

        return {
          channelId: channel.id,
          channelName: channel.name,
          channelType: type,
        };
      }),
    }),

    discord_renameChannel: effectTool({
      description: "Rename a channel.",
      inputSchema: Schema.Struct({ channelId: Schema.String, newName: Schema.String }),
      execute: ({ channelId, newName }) => Effect.gen(function* () {
      // Resolve a renamable channel and record its previous name:
        const channel = yield* tryDiscord(() => client.channels.fetch(channelId));
        if (channel === null) return yield* new DiscordToolError({ message: "Channel not found" });
        if (!("setName" in channel)) {
          return yield* new DiscordToolError({ message: "This channel type cannot be renamed" });
        }

        const oldName = "name" in channel ? channel.name : null;
        yield* tryDiscord(() => channel.setName(newName));

        return {
          channelId: channel.id,
          oldName,
          newName,
        };
      }),
    }),

    discord_setChannelTopic: effectTool({
      description: "Set or clear a channel topic.",
      inputSchema: Schema.Struct({
        channelId: Schema.String,
        topic: Schema.String.check(Schema.isMaxLength(1024)).annotate({ description: "The new channel topic (empty string to clear)" }),
      }),
      execute: ({ channelId, topic }) => Effect.gen(function* () {
      // Resolve a channel type that supports topics before updating it:
        const channel = yield* tryDiscord(() => client.channels.fetch(channelId));
        if (channel === null) return yield* new DiscordToolError({ message: "Channel not found" });
        if (channel.type !== ChannelType.GuildText && channel.type !== ChannelType.GuildAnnouncement && channel.type !== ChannelType.GuildForum && channel.type !== ChannelType.GuildMedia) {
          return yield* new DiscordToolError({ message: "Channel does not support topics" });
        }

        yield* tryDiscord(() => channel.edit({ topic: topic === "" ? null : topic }));

        return {
          channelId: channel.id,
          topic,
        };
      }),
    }),

    discord_createThread: effectTool({
      description: "Create a thread, optionally from a message.",
      inputSchema: Schema.Struct({
        channelId: Schema.String,
        name: Schema.String.annotate({ description: "The thread name" }),
        messageId: Schema.optionalKey(Schema.String.annotate({ description: "Message ID to start the thread from" })),
        autoArchiveMinutes: Schema.optionalKey(Schema.Literals([ThreadAutoArchiveDuration.OneHour, ThreadAutoArchiveDuration.OneDay, ThreadAutoArchiveDuration.ThreeDays, ThreadAutoArchiveDuration.OneWeek]).annotate({ description: "Auto-archive duration in minutes: 60 (1 hour), 1440 (1 day), 4320 (3 days), 10080 (1 week). Default: 1 day" })),
      }),
      execute: ({ channelId, name, messageId, autoArchiveMinutes = ThreadAutoArchiveDuration.OneDay }) => Effect.gen(function* () {
      // Resolve the parent channel and validate the requested thread target:
        const channel = yield* tryDiscord(() => client.channels.fetch(channelId));
        if (channel === null) return yield* new DiscordToolError({ message: "Channel not found" });
        if (!channel.isTextBased()) return yield* new DiscordToolError({ message: "Channel does not support messages" });
        if (!("threads" in channel)) {
          return yield* new DiscordToolError({ message: "This channel type does not support threads" });
        }

        if (messageId !== undefined) {
          const message = yield* tryDiscord(() => channel.messages.fetch(messageId));
          const thread = yield* tryDiscord(() => message.startThread({ name, autoArchiveDuration: autoArchiveMinutes }));

          return { threadId: thread.id, threadName: thread.name };
        }

        const thread = yield* tryDiscord(() => channel.threads.create({ name, autoArchiveDuration: autoArchiveMinutes }));

        return { threadId: thread.id, threadName: thread.name };
      }),
    }),

    // Members:

    discord_getMembers: effectTool({
      description: "Find guild members and their voice and presence information.",
      inputSchema: Schema.Struct({
        guildId: Schema.String,
        nameFilter: Schema.optionalKey(Schema.String.annotate({ description: "Filter members by username or display name (a numeric value is treated as a user ID)" })),
        inVoice: Schema.optionalKey(Schema.Boolean.annotate({ description: "Only return members currently in a voice channel (ignored when nameFilter is provided)" })),
      }),
      execute: ({ guildId, nameFilter, inVoice }) => Effect.gen(function* () {
        const guild = yield* tryDiscord(() => client.guilds.fetch(guildId));

        // Select members by ID, name, voice presence or the default server list:
        const hasNameFilter = nameFilter !== undefined && nameFilter !== "";
        const memberById = hasNameFilter && (/^\d+$/u).test(nameFilter) ? yield* tryDiscord(() => guild.members.fetch(nameFilter)) : undefined;
        const membersInVoice = !hasNameFilter && inVoice === true ? guild.members.cache.filter((member) => member.voice.channelId !== null) : undefined;
        const memberQuery = hasNameFilter ? { query: nameFilter, limit: 100 } : { limit: 100 };
        const members = memberById === undefined ? [...(membersInVoice ?? (yield* tryDiscord(() => guild.members.fetch(memberQuery)))).values()] : [memberById];

        // Return the member details with their current presence:
        return members.map((member) => ({
          id: member.id,
          username: member.user.username,
          displayName: member.displayName,
          status: member.presence?.status ?? "offline",
          activities: member.presence?.activities.map((activity) => ({
            name: activity.name,
            type: activity.type,
            details: activity.details ?? undefined,
            state: activity.state ?? undefined,
            url: activity.url ?? undefined,
          })) ?? [],
          voiceChannelId: member.voice.channelId,
          voiceChannelName: member.voice.channel?.name ?? null,
        }));
      }),
    }),

    discord_getMemberInfo: effectTool({
      description: "Get a guild member profile and permissions.",
      inputSchema: Schema.Struct({ guildId: Schema.String, userId: Schema.String }),
      execute: ({ guildId, userId }) => Effect.gen(function* () {
      // Fetch the member and summarize their guild permissions and voice state:
        const guild = yield* tryDiscord(() => client.guilds.fetch(guildId));

        const member = yield* tryDiscord(() => guild.members.fetch(userId));

        return {
          userId: member.id,
          username: member.user.username,
          displayName: member.displayName,
          avatarUrl: member.displayAvatarURL({ size: 1024, extension: "png" }),
          status: member.presence?.status ?? "offline",
          isAdmin: member.permissions.has("Administrator"),
          permissions: member.permissions.toArray(),
          voiceChannelId: member.voice.channelId,
          voiceChannelName: member.voice.channel?.name ?? null,
        };
      }),
    }),

    discord_getUserInfo: effectTool({
      description: "Get a user profile, optionally with their guild display name.",
      inputSchema: Schema.Struct({
        userId: Schema.String,
        guildId: Schema.optionalKey(Schema.String.annotate({ description: "Guild ID to also fetch the member display name" })),
      }),
      execute: ({ userId, guildId }) => Effect.gen(function* () {
      // Look up the optional guild display name before reading the Discord user:
        let displayName: string | undefined;
        if (guildId !== undefined) {
          const guild = yield* tryDiscord(() => client.guilds.fetch(guildId));
          const member = yield* tryDiscord(() => guild.members.fetch(userId));
          displayName = member.displayName;
        }

        const user = yield* tryDiscord(() => client.users.fetch(userId));

        return {
          id: user.id,
          username: user.username,
          globalName: user.globalName,
          avatarUrl: user.displayAvatarURL({ size: 1024, extension: "png" }),
          isBot: user.bot,
          createdAt: user.createdAt.toISOString(),
          displayName,
        };
      }),
    }),

    discord_renameMember: effectTool({
      description: "Set or clear a guild nickname.",
      inputSchema: Schema.Struct({
        guildId: Schema.String,
        memberId: Schema.String,
        nickname: Schema.NullOr(Schema.String.check(Schema.isMaxLength(32))).annotate({ description: "Null clears the nickname" }),
      }),
      execute: ({ guildId, memberId, nickname }) => Effect.gen(function* () {
      // Resolve the member and retain the old nickname for the result:
        const guild = yield* tryDiscord(() => client.guilds.fetch(guildId));

        const member = yield* tryDiscord(() => guild.members.fetch(memberId));
        const oldNickname = member.nickname;
        yield* tryDiscord(() => member.setNickname(nickname));

        return {
          memberId: member.id,
          oldNickname,
          newNickname: nickname,
        };
      }),
    }),

    discord_timeoutMember: effectTool({
      description: "Time out a guild member for up to 28 days.",
      inputSchema: Schema.Struct({
        guildId: Schema.String,
        memberId: Schema.String,
        durationMinutes: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(40_320)).annotate({ description: "Timeout duration in minutes, 1 to 40320 (28 days). Default: 10" })),
        reason: Schema.optionalKey(Schema.String.annotate({ description: "Reason shown in the audit log" })),
      }),
      execute: ({ guildId, memberId, durationMinutes = 10, reason }) => Effect.gen(function* () {
      // Apply the timeout and report its effective end time:
        const guild = yield* tryDiscord(() => client.guilds.fetch(guildId));

        const member = yield* tryDiscord(() => guild.members.fetch(memberId));
        const updatedMember = yield* tryDiscord(() => member.timeout(durationMinutes * 60_000, reason));

        const until = updatedMember.communicationDisabledUntil;
        if (until === null) {
          return yield* new DiscordToolError({ message: "Timeout did not apply (the member may have a higher role than the bot)" });
        }

        return {
          memberName: member.displayName,
          until: until.toISOString(),
        };
      }),
    }),

    // Roles:

    discord_getRoles: effectTool({
      description: "List the roles of a guild, optionally filtered by name.",
      inputSchema: Schema.Struct({
        guildId: Schema.String,
        nameFilter: Schema.optionalKey(Schema.String.annotate({ description: "Filter roles by name (case-insensitive, spaces ignored)" })),
      }),
      execute: ({ guildId, nameFilter }) => Effect.gen(function* () {
      // Read all guild roles before applying the optional name filter:
        const guild = yield* tryDiscord(() => client.guilds.fetch(guildId));

        let roles = (yield* tryDiscord(() => guild.roles.fetch())).map((role) => ({
          id: role.id,
          name: role.name,
          color: role.hexColor,
          position: role.position,
        }));

        if (nameFilter !== undefined && nameFilter !== "") {
          const filter = nameFilter.toLowerCase().replace(/\s+/gu, "");
          roles = roles.filter((role) => {
            const roleName = role.name.toLowerCase().replace(/\s+/gu, "");
            return roleName.includes(filter);
          });
        }

        return roles;
      }),
    }),

    discord_createRole: effectTool({
      description: "Create a role in a guild.",
      inputSchema: Schema.Struct({
        guildId: Schema.String,
        name: Schema.String.annotate({ description: "The name for the new role" }),
        color: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^#[0-9a-fA-F]{6}$/u)).annotate({ description: "Hex color code (e.g. #5865F2)" })),
      }),
      execute: ({ guildId, name, color }) => Effect.gen(function* () {
      // Convert the optional hex color when creating the role in the guild:
        const guild = yield* tryDiscord(() => client.guilds.fetch(guildId));

        const role = yield* tryDiscord(() => guild.roles.create({
          name,
          color: color !== undefined ? Number.parseInt(color.slice(1), 16) : undefined,
        }));

        return {
          roleId: role.id,
          roleName: role.name,
          color: role.hexColor,
        };
      }),
    }),

    discord_addRoleToMember: effectTool({
      description: "Add a role to a member.",
      inputSchema: Schema.Struct({ guildId: Schema.String, memberId: Schema.String, roleId: Schema.String }),
      execute: ({ guildId, memberId, roleId }) => Effect.gen(function* () {
      // Resolve the member and role in the requested guild:
        const guild = yield* tryDiscord(() => client.guilds.fetch(guildId));

        const member = yield* tryDiscord(() => guild.members.fetch(memberId));
        const role = yield* tryDiscord(() => guild.roles.fetch(roleId));
        if (role === null) {
          return yield* new DiscordToolError({ message: "Role not found" });
        }

        // Grant the role and report the affected member:
        yield* tryDiscord(() => member.roles.add(role));

        return {
          memberName: member.displayName,
          roleName: role.name,
        };
      }),
    }),

    discord_removeRoleFromMember: effectTool({
      description: "Remove a role from a member.",
      inputSchema: Schema.Struct({ guildId: Schema.String, memberId: Schema.String, roleId: Schema.String }),
      execute: ({ guildId, memberId, roleId }) => Effect.gen(function* () {
      // Resolve the member and role in the requested guild:
        const guild = yield* tryDiscord(() => client.guilds.fetch(guildId));

        const member = yield* tryDiscord(() => guild.members.fetch(memberId));
        const role = yield* tryDiscord(() => guild.roles.fetch(roleId));
        if (role === null) {
          return yield* new DiscordToolError({ message: "Role not found" });
        }

        // Remove the role and report the affected member:
        yield* tryDiscord(() => member.roles.remove(role));

        return {
          memberName: member.displayName,
          roleName: role.name,
        };
      }),
    }),

    discord_changeRolePosition: effectTool({
      description: "Move a role in the guild hierarchy.",
      inputSchema: Schema.Struct({
        guildId: Schema.String,
        roleId: Schema.String,
        position: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({ description: "The new position for the role (higher = higher in hierarchy)" }),
      }),
      execute: ({ guildId, roleId, position }) => Effect.gen(function* () {
      // Resolve the role in the requested guild:
        const guild = yield* tryDiscord(() => client.guilds.fetch(guildId));

        const role = yield* tryDiscord(() => guild.roles.fetch(roleId));
        if (role === null) {
          return yield* new DiscordToolError({ message: "Role not found" });
        }

        // Move the role and report the old and new positions:
        const oldPosition = role.position;
        const updatedRole = yield* tryDiscord(() => role.setPosition(position));

        return {
          roleName: role.name,
          oldPosition,
          newPosition: updatedRole.position,
        };
      }),
    }),

    // Messages:

    discord_getChannelMessages: effectTool({
      description: "List channel messages, newest first.",
      inputSchema: Schema.Struct({
        channelId: Schema.String,
        limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100)).annotate({ description: "Default: 10" })),
        before: Schema.optionalKey(Schema.String.annotate({ description: "Message ID before which to fetch" })),
        after: Schema.optionalKey(Schema.String.annotate({ description: "Message ID after which to fetch" })),
        around: Schema.optionalKey(Schema.String.annotate({ description: "Message ID around which to fetch" })),
      }),
      execute: ({ channelId, limit = 10, before, after, around }) => Effect.gen(function* () {
      // Reject conflicting pagination cursors:
        if ([before, after, around].filter((cursor) => cursor !== undefined).length > 1) {
          return yield* new DiscordToolError({ message: "Use one cursor: before, after or around" });
        }

        // Resolve a channel with message history:
        const channel = yield* tryDiscord(() => client.channels.fetch(channelId));
        if (channel === null) return yield* new DiscordToolError({ message: "Channel not found" });
        if (!channel.isTextBased()) return yield* new DiscordToolError({ message: "Channel does not support messages" });

        // Fetch and format the requested page:
        const messages = yield* tryDiscord(() => channel.messages.fetch({ limit, before, after, around }));

        return Array.from(messages.values()).map((message) => ({
          id: message.id,
          authorId: message.author.id,
          authorUsername: message.author.username,
          content: message.content,
          createdAt: message.createdAt.toISOString(),
          hasAttachments: message.attachments.size > 0,
          attachments: message.attachments.map((attachment) => ({
            url: attachment.url,
            name: attachment.name,
            contentType: attachment.contentType,
          })),
        }));
      }),
    }),

    discord_sendMessage: effectTool({
      description: "Send a channel message with Discord Markdown. Long text is split automatically, preserving links and inline code that fit in one message.",
      inputSchema: Schema.Struct({
        channelId: Schema.String,
        content: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)).annotate({ description: dedent`
        Discord Markdown supports:
        - Plain text with paragraphs separated by blank lines.
        - Bold (**text**), italics (*text* or _text_), underline (__text__), strikethrough (~~text~~), and spoilers (||text||).
        - Headings (# Heading, ## Heading, ### Heading) and subtext (-# text) at the start of a line.
        - Bulleted lists (- item or * item), numbered lists (1. item), and nested lists with indentation.
        - Single-line quotes (> text) and quotes that continue to the end of the message (>>> text), starting on a new line.
        - Inline code with single backticks and code blocks with triple backticks, optionally followed by a language name on the opening line.
        - Links as bare URLs or with labels ([label](https://example.com)).

        Discord also supports native message syntax:
        - User mentions (<@USER_ID>), channel or thread links (<#CHANNEL_ID>), and role mentions (<@&ROLE_ID>).
        - Custom emoji (<:name:EMOJI_ID>) and animated custom emoji (<a:name:EMOJI_ID>).
        - Slash command links (</command:COMMAND_ID>, </command subcommand:COMMAND_ID>, or </command group subcommand:COMMAND_ID>).
        - Localized timestamps (<t:UNIX_SECONDS:f>) and relative timestamps (<t:UNIX_SECONDS:R>).
      ` })),
        attachments: Schema.optionalKey(replyAttachments),
      }),
      execute: ({ channelId, content, attachments = [] }, { messages }) => Effect.gen(function* () {
      // Resolve the requested files and split outgoing text:
        if (content === undefined && attachments.length === 0) return yield* new DiscordToolError({ message: "Reply requires text or an attachment" });
        const files = yield* readReplyFiles(messages, attachments);
        const chunks = content === undefined ? [undefined] : splitDiscordMessage(sanitizeDiscordMessage(content), { prefixContinuations: true });

        // Resolve a channel that can receive the message:
        const channel = yield* tryDiscord(() => client.channels.fetch(channelId));
        if (channel === null) return yield* new DiscordToolError({ message: "Channel not found" });
        if (!channel.isSendable()) return yield* new DiscordToolError({ message: "Channel does not support sending messages" });

        // Send chunks in order and attach files to the final chunk:
        const messageIds: string[] = [];

        for (const [index, chunk] of chunks.entries()) {
          const message = yield* tryDiscord(() => channel.send({
            content: chunk,
            files: files.length > 0 && index === chunks.length - 1 ? files : undefined,
            flags: MessageFlags.SuppressEmbeds,
          }));
          messageIds.push(message.id);
        }

        return { messageIds };
      }),
    }),

    discord_sendEmbed: effectTool({
      description: "Send an embed to a channel or user.",
      inputSchema: Schema.Struct({
        channelId: Schema.optionalKey(Schema.String.annotate({ description: "Target channel ID (provide either channelId or userId)" })),
        userId: Schema.optionalKey(Schema.String.annotate({ description: "Target user ID to send the embed as a direct message (provide either channelId or userId)" })),
        title: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256)).annotate({ description: "Embed title" })),
        description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4096)).annotate({ description: "Embed description" })),
        color: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^#[0-9a-fA-F]{6}$/u)).annotate({ description: "Embed accent color as hex (e.g. #5865F2)" })),
        thumbnail: Schema.optionalKey(Schema.Struct({ url: url.annotate({ description: "Thumbnail image URL" }) }).annotate({ description: "Thumbnail shown at the top-right of the embed" })),
        fields: Schema.optionalKey(Schema.Array(Schema.Struct({
          name: Schema.String.annotate({ description: "Field name" }),
          value: Schema.String.annotate({ description: "Field value" }),
          inline: Schema.optionalKey(Schema.Boolean.annotate({ description: "Display the field inline (default: false)" })),
        })).check(Schema.isMaxLength(25)).annotate({ description: "Embed fields" })),
        buttons: Schema.optionalKey(Schema.Array(Schema.Struct({
          label: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)).annotate({ description: "Button label" }),
          url: url.annotate({ description: "Button target URL" }),
        })).check(Schema.isMaxLength(5)).annotate({ description: "Link buttons shown below the embed (only link buttons are supported)" })),
      }),
      execute: ({ channelId, userId, title, description, color, thumbnail, fields, buttons }) => Effect.gen(function* () {
      // Require exactly one destination:
        if (channelId === undefined && userId === undefined) {
          return yield* new DiscordToolError({ message: "Provide a target: channelId or userId" });
        }
        if (channelId !== undefined && userId !== undefined) {
          return yield* new DiscordToolError({ message: "Provide only one target: channelId or userId" });
        }

        // Build the embed and its link buttons:
        const components: APIActionRowComponent<APIButtonComponent>[] = (buttons !== undefined && buttons.length > 0) ? [{
          type: ComponentType.ActionRow,
          components: buttons.map((button): APIButtonComponentWithURL => ({
            type: ComponentType.Button,
            label: button.label,
            style: ButtonStyle.Link,
            url: button.url,
          })),
        }] : [];

        const payload = {
          embeds: [{
            title,
            description,
            color: color !== undefined ? Number.parseInt(color.slice(1), 16) : undefined,
            thumbnail,
            fields: fields === undefined ? undefined : [...fields],
          }],
          components: components.length > 0 ? components : undefined,
        };

        // Send the embed to the specified channel:
        if (channelId !== undefined) {
          const channel = yield* tryDiscord(() => client.channels.fetch(channelId));
          if (channel === null) return yield* new DiscordToolError({ message: "Channel not found" });
          if (!channel.isSendable()) return yield* new DiscordToolError({ message: "Channel does not support sending messages" });

          const message = yield* tryDiscord(() => channel.send(payload));
          return { messageId: message.id };
        }

        // Open a direct message and send the embed:
        const user = yield* tryDiscord(() => client.users.fetch(userId!));
        const dmChannel = yield* tryDiscord(() => user.createDM());

        const message = yield* tryDiscord(() => dmChannel.send(payload));

        return { messageId: message.id };
      }),
    }),

    discord_sendDm: effectTool({
      description: "Send a direct message with Discord Markdown. Long text is split automatically, preserving links and inline code that fit in one message.",
      inputSchema: Schema.Struct({
        userId: Schema.String,
        content: Schema.String.check(Schema.isMinLength(1)).annotate({ description: dedent`
        Discord Markdown supports:
        - Plain text with paragraphs separated by blank lines.
        - Bold (**text**), italics (*text* or _text_), underline (__text__), strikethrough (~~text~~), and spoilers (||text||).
        - Headings (# Heading, ## Heading, ### Heading) and subtext (-# text) at the start of a line.
        - Bulleted lists (- item or * item), numbered lists (1. item), and nested lists with indentation.
        - Single-line quotes (> text) and quotes that continue to the end of the message (>>> text), starting on a new line.
        - Inline code with single backticks and code blocks with triple backticks, optionally followed by a language name on the opening line.
        - Links as bare URLs or with labels ([label](https://example.com)).

        Discord also supports native message syntax:
        - User mentions (<@USER_ID>), channel or thread links (<#CHANNEL_ID>), and role mentions (<@&ROLE_ID>).
        - Custom emoji (<:name:EMOJI_ID>) and animated custom emoji (<a:name:EMOJI_ID>).
        - Slash command links (</command:COMMAND_ID>, </command subcommand:COMMAND_ID>, or </command group subcommand:COMMAND_ID>).
        - Localized timestamps (<t:UNIX_SECONDS:f>) and relative timestamps (<t:UNIX_SECONDS:R>).
      ` }),
      }),
      execute: ({ userId, content }) => Effect.gen(function* () {
      // Open the recipient's DM and send the text in Discord-sized chunks:
        const user = yield* tryDiscord(() => client.users.fetch(userId));
        const dmChannel = yield* tryDiscord(() => user.createDM());

        const messageIds: string[] = [];

        for (const chunk of splitDiscordMessage(content, { prefixContinuations: true })) {
          const message = yield* tryDiscord(() => dmChannel.send(chunk));
          messageIds.push(message.id);
        }

        return { messageIds };
      }),
    }),

    discord_addReaction: effectTool({
      description: "React with a Unicode or custom emoji.",
      inputSchema: Schema.Struct({
        channelId: Schema.String,
        messageId: Schema.String,
        emoji: Schema.String.annotate({ description: "The emoji to react with (Unicode or custom emoji identifier)" }),
      }),
      execute: ({ channelId, messageId, emoji }) => Effect.gen(function* () {
      // Resolve the target message before adding the requested reaction:
        const channel = yield* tryDiscord(() => client.channels.fetch(channelId));
        if (channel === null) return yield* new DiscordToolError({ message: "Channel not found" });
        if (!channel.isTextBased()) return yield* new DiscordToolError({ message: "Channel does not support messages" });

        const message = yield* tryDiscord(() => channel.messages.fetch(messageId));
        yield* tryDiscord(() => message.react(emoji));

        return {};
      }),
    }),

    discord_createPoll: effectTool({
      description: "Create a poll in a channel.",
      inputSchema: Schema.Struct({
        channelId: Schema.String,
        question: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)),
        answers: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(55))).check(Schema.isMinLength(2), Schema.isMaxLength(10)),
        duration: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(168)).annotate({ description: "Poll duration in hours, 1 to 168 (default: 24)" })),
        allowMultiselect: Schema.optionalKey(Schema.Boolean.annotate({ description: "Allow multiple selections (default: false)" })),
      }),
      execute: ({ channelId, question, answers, duration = 24, allowMultiselect = false }) => Effect.gen(function* () {
      // Resolve a sendable channel and post the poll:
        const channel = yield* tryDiscord(() => client.channels.fetch(channelId));
        if (channel === null) return yield* new DiscordToolError({ message: "Channel not found" });
        if (!channel.isSendable()) return yield* new DiscordToolError({ message: "Channel does not support sending messages" });

        const message = yield* tryDiscord(() => channel.send({
          poll: {
            question: { text: question },
            answers: answers.map((answer) => ({ text: answer })),
            duration,
            allowMultiselect,
          },
        }));

        return { messageId: message.id };
      }),
    }),

    discord_sendFile: effectTool({
      description: "Send a file from a URL, with optional text.",
      inputSchema: Schema.Struct({
        channelId: Schema.String,
        url: url.annotate({ description: "URL of the file to download and send" }),
        name: Schema.optionalKey(Schema.String.annotate({ description: "File name shown in Discord (default: derived from the URL)" })),
        content: Schema.optionalKey(Schema.String.annotate({ description: "Optional text message sent along with the file" })),
      }),
      execute: ({ channelId, url, name, content }) => Effect.gen(function* () {
      // Resolve the destination before downloading the file:
        const channel = yield* tryDiscord(() => client.channels.fetch(channelId));
        if (channel === null) return yield* new DiscordToolError({ message: "Channel not found" });
        if (!channel.isSendable()) return yield* new DiscordToolError({ message: "Channel does not support sending messages" });

        // Download the file and derive a fallback filename from its URL:
        const response = yield* tryDiscord(() => fetch(url));
        if (!response.ok) {
          return yield* new DiscordToolError({ message: `Failed to download file (HTTP ${String(response.status)})` });
        }

        const urlName = decodeURIComponent(new URL(url).pathname.split("/").pop() ?? "");
        const fileName = name ?? (urlName !== "" ? urlName : "file");

        const bytes = yield* tryDiscord(() => response.arrayBuffer());
        const message = yield* tryDiscord(() => channel.send({
          content: content !== undefined ? sanitizeDiscordMessage(content) : undefined,
          files: [{ attachment: Buffer.from(bytes), name: fileName }],
        }));

        return { messageId: message.id };
      }),
    }),

    discord_editMessage: effectTool({
      description: "Edit the bot's own message.",
      inputSchema: Schema.Struct({ channelId: Schema.String, messageId: Schema.String, newContent: Schema.String }),
      execute: ({ channelId, messageId, newContent }) => Effect.gen(function* () {
      // Resolve an editable message in the requested channel:
        const channel = yield* tryDiscord(() => client.channels.fetch(channelId));
        if (channel === null) return yield* new DiscordToolError({ message: "Channel not found" });
        if (!channel.isTextBased()) return yield* new DiscordToolError({ message: "Channel does not support messages" });

        const message = yield* tryDiscord(() => channel.messages.fetch(messageId));
        if (!message.editable) {
          return yield* new DiscordToolError({ message: "Only messages sent by the bot itself can be edited" });
        }

        // Edit the message with mass mentions neutralized:
        yield* tryDiscord(() => message.edit(sanitizeDiscordMessage(newContent)));

        return { messageId: message.id };
      }),
    }),

    discord_deleteMessage: effectTool({
      description: "Delete a message.",
      inputSchema: Schema.Struct({ channelId: Schema.String, messageId: Schema.String }),
      execute: ({ channelId, messageId }) => Effect.gen(function* () {
      // Resolve a deletable message in the requested channel:
        const channel = yield* tryDiscord(() => client.channels.fetch(channelId));
        if (channel === null) return yield* new DiscordToolError({ message: "Channel not found" });
        if (!channel.isTextBased()) return yield* new DiscordToolError({ message: "Channel does not support messages" });

        const message = yield* tryDiscord(() => channel.messages.fetch(messageId));
        if (!message.deletable) {
          return yield* new DiscordToolError({ message: "This message cannot be deleted (missing Manage Messages permission)" });
        }

        // Delete the selected message:
        yield* tryDiscord(() => message.delete());

        return {};
      }),
    }),

    discord_sendReply: effectTool({
      description: "Reply to a message with Discord Markdown. Long text is split automatically, preserving links and inline code that fit in one message.",
      inputSchema: Schema.Struct({
        channelId: Schema.String,
        messageId: Schema.String,
        content: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)).annotate({ description: dedent`
        Discord Markdown supports:
        - Plain text with paragraphs separated by blank lines.
        - Bold (**text**), italics (*text* or _text_), underline (__text__), strikethrough (~~text~~), and spoilers (||text||).
        - Headings (# Heading, ## Heading, ### Heading) and subtext (-# text) at the start of a line.
        - Bulleted lists (- item or * item), numbered lists (1. item), and nested lists with indentation.
        - Single-line quotes (> text) and quotes that continue to the end of the message (>>> text), starting on a new line.
        - Inline code with single backticks and code blocks with triple backticks, optionally followed by a language name on the opening line.
        - Links as bare URLs or with labels ([label](https://example.com)).

        Discord also supports native message syntax:
        - User mentions (<@USER_ID>), channel or thread links (<#CHANNEL_ID>), and role mentions (<@&ROLE_ID>).
        - Custom emoji (<:name:EMOJI_ID>) and animated custom emoji (<a:name:EMOJI_ID>).
        - Slash command links (</command:COMMAND_ID>, </command subcommand:COMMAND_ID>, or </command group subcommand:COMMAND_ID>).
        - Localized timestamps (<t:UNIX_SECONDS:f>) and relative timestamps (<t:UNIX_SECONDS:R>).
      ` })),
        attachments: Schema.optionalKey(replyAttachments),
      }),
      execute: ({ channelId, messageId, content, attachments = [] }, { messages }) => Effect.gen(function* () {
      // Resolve the requested files and split outgoing text:
        if (content === undefined && attachments.length === 0) return yield* new DiscordToolError({ message: "Reply requires text or an attachment" });
        const files = yield* readReplyFiles(messages, attachments);
        const chunks = content === undefined ? [undefined] : splitDiscordMessage(sanitizeDiscordMessage(content));

        // Resolve a channel that can receive the reply:
        const channel = yield* tryDiscord(() => client.channels.fetch(channelId));
        if (channel === null) return yield* new DiscordToolError({ message: "Channel not found" });
        if (!channel.isSendable()) return yield* new DiscordToolError({ message: "Channel does not support sending messages" });

        // Send chunks in order and attach files to the final chunk:
        const messageIds: string[] = [];

        for (const [index, chunk] of chunks.entries()) {
          const message = yield* tryDiscord(() => channel.send({
            content: chunk,
            files: files.length > 0 && index === chunks.length - 1 ? files : undefined,
            flags: MessageFlags.SuppressEmbeds,
            reply: { messageReference: messageId },
          }));
          messageIds.push(message.id);
        }

        return { messageIds };
      }),
    }),

    discord_getReactions: effectTool({
      description: "List reactions and up to 100 users per emoji.",
      inputSchema: Schema.Struct({ channelId: Schema.String, messageId: Schema.String }),
      execute: ({ channelId, messageId }) => Effect.gen(function* () {
      // Resolve the target message and read the users for each reaction:
        const channel = yield* tryDiscord(() => client.channels.fetch(channelId));
        if (channel === null) return yield* new DiscordToolError({ message: "Channel not found" });
        if (!channel.isTextBased()) return yield* new DiscordToolError({ message: "Channel does not support messages" });

        const message = yield* tryDiscord(() => channel.messages.fetch(messageId));

        return yield* Effect.forEach(message.reactions.cache.values(), (reaction) => Effect.gen(function* () {
          const users = yield* tryDiscord(() => reaction.users.fetch({ limit: 100 }));
          const reactionEmoji = reaction.emoji;
          const emoji = reactionEmoji.id !== null && reactionEmoji.name !== null ? `<${reactionEmoji.animated === true ? "a" : ""}:${reactionEmoji.name}:${reactionEmoji.id}>` : reactionEmoji.name ?? "?";

          return {
            emoji,
            count: reaction.count,
            users: users.map((user) => ({
              id: user.id,
              username: user.username,
              globalName: user.globalName,
            })),
          };
        }), { concurrency: "unbounded" });
      }),
    }),

    discord_pinMessage: effectTool({
      description: "Pin a message in its channel.",
      inputSchema: Schema.Struct({ channelId: Schema.String, messageId: Schema.String }),
      execute: ({ channelId, messageId }) => Effect.gen(function* () {
      // Resolve the target message before pinning it:
        const channel = yield* tryDiscord(() => client.channels.fetch(channelId));
        if (channel === null) return yield* new DiscordToolError({ message: "Channel not found" });
        if (!channel.isTextBased()) return yield* new DiscordToolError({ message: "Channel does not support messages" });

        const message = yield* tryDiscord(() => channel.messages.fetch(messageId));
        yield* tryDiscord(() => message.pin());

        return {};
      }),
    }),

    discord_getPinnedMessages: effectTool({
      description: "Get the pinned messages of a channel.",
      inputSchema: Schema.Struct({
        channelId: Schema.String,
        before: Schema.optionalKey(isoDateTime),
        limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(50))),
      }),
      execute: ({ channelId, before, limit }) => Effect.gen(function* () {
      // Resolve a channel with message history and read its pinned messages:
        const channel = yield* tryDiscord(() => client.channels.fetch(channelId));
        if (channel === null) return yield* new DiscordToolError({ message: "Channel not found" });
        if (!channel.isTextBased()) return yield* new DiscordToolError({ message: "Channel does not support messages" });

        const pinned = yield* tryDiscord(() => channel.messages.fetchPins({ before, limit }));

        return pinned.items.map((pin) => ({
          id: pin.message.id,
          authorId: pin.message.author.id,
          authorUsername: pin.message.author.username,
          content: pin.message.content,
          createdAt: pin.message.createdAt.toISOString(),
          pinnedAt: pin.pinnedAt.toISOString(),
        }));
      }),
    }),

    // Voice channel management:

    discord_getMemberVoiceState: effectTool({
      description: "Get a member's voice state.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        userId: snowflake,
      }),
      execute: ({ guildId, userId }) => rest((api) => api.get(`/guilds/${guildId}/voice-states/${userId}`)),
    }),

    discord_setVoiceChannelStatus: effectTool({
      description: "Set or clear a voice channel status.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        reason: Schema.optionalKey(auditReason),
        body: Schema.Struct({ status: Schema.NullOr(Schema.String.check(Schema.isMaxLength(500))) }),
      }),
      execute: ({ channelId, reason, body }) => rest((api) => api.put(`/channels/${channelId}/voice-status`, { reason, body })),
    }),

    discord_getGuildSoundboardSounds: effectTool({
      description: "List guild soundboard sounds.",
      inputSchema: Schema.Struct({ guildId: snowflake }),
      execute: ({ guildId }) => rest((api) => api.get(`/guilds/${guildId}/soundboard-sounds`)),
    }),

    discord_getGuildSoundboardSound: effectTool({
      description: "Get a guild soundboard sound.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        soundId: snowflake,
      }),
      execute: ({ guildId, soundId }) => rest((api) => api.get(`/guilds/${guildId}/soundboard-sounds/${soundId}`)),
    }),

    discord_disconnectMember: effectTool({
      description: "Disconnect a member from voice.",
      inputSchema: Schema.Struct({ guildId: Schema.String, memberId: Schema.String }),
      execute: ({ guildId, memberId }) => Effect.gen(function* () {
      // Require a connected member before disconnecting them:
        const guild = yield* tryDiscord(() => client.guilds.fetch(guildId));

        const member = yield* tryDiscord(() => guild.members.fetch(memberId));
        if (member.voice.channelId === null) {
          return yield* new DiscordToolError({ message: "Member is not in a voice channel" });
        }

        yield* tryDiscord(() => member.voice.disconnect());

        return { memberName: member.displayName };
      }),
    }),

    discord_muteMember: effectTool({
      description: "Server-mute a member in voice.",
      inputSchema: Schema.Struct({ guildId: Schema.String, memberId: Schema.String }),
      execute: ({ guildId, memberId }) => Effect.gen(function* () {
      // Require a connected member before muting them:
        const guild = yield* tryDiscord(() => client.guilds.fetch(guildId));

        const member = yield* tryDiscord(() => guild.members.fetch(memberId));
        if (member.voice.channelId === null) {
          return yield* new DiscordToolError({ message: "Member is not in a voice channel" });
        }

        yield* tryDiscord(() => member.voice.setMute(true));

        return { memberName: member.displayName };
      }),
    }),

    discord_unmuteMember: effectTool({
      description: "Remove a server mute.",
      inputSchema: Schema.Struct({ guildId: Schema.String, memberId: Schema.String }),
      execute: ({ guildId, memberId }) => Effect.gen(function* () {
      // Require a connected member before unmuting them:
        const guild = yield* tryDiscord(() => client.guilds.fetch(guildId));

        const member = yield* tryDiscord(() => guild.members.fetch(memberId));
        if (member.voice.channelId === null) {
          return yield* new DiscordToolError({ message: "Member is not in a voice channel" });
        }

        yield* tryDiscord(() => member.voice.setMute(false));

        return { memberName: member.displayName };
      }),
    }),

    discord_undeafenMember: effectTool({
      description: "Remove a server deafen.",
      inputSchema: Schema.Struct({ guildId: Schema.String, memberId: Schema.String }),
      execute: ({ guildId, memberId }) => Effect.gen(function* () {
      // Require a connected member before undeafening them:
        const guild = yield* tryDiscord(() => client.guilds.fetch(guildId));

        const member = yield* tryDiscord(() => guild.members.fetch(memberId));
        if (member.voice.channelId === null) {
          return yield* new DiscordToolError({ message: "Member is not in a voice channel" });
        }

        yield* tryDiscord(() => member.voice.setDeaf(false));

        return { memberName: member.displayName };
      }),
    }),

    discord_startVoiceActivity: effectTool({
      description: "Create a voice invite for an embedded activity.",
      inputSchema: Schema.Struct({
        guildId: Schema.String,
        channelId: Schema.String,
        activity: Schema.optionalKey(Schema.Literals(["watch-together", "poker-night", "betrayal-io", "fishington-io", "chess-in-the-park", "checkers-in-the-park", "blazing-v8", "letter-tiles", "words-party", "spellcast", "sketch-heads", "putt-party"]).annotate({ description: "Activity to launch" })),
        applicationId: Schema.optionalKey(Schema.String.annotate({ description: "Raw Discord application ID of an activity, for activities not in the list (overrides activity)" })),
      }),
      execute: ({ guildId, channelId, activity, applicationId }) => Effect.gen(function* () {
      // Resolve the voice channel before selecting the activity application:
        const guild = yield* tryDiscord(() => client.guilds.fetch(guildId));

        const channel = yield* tryDiscord(() => guild.channels.fetch(channelId));
        if (channel?.isVoiceBased() !== true) {
          return yield* new DiscordToolError({ message: "Voice channel not found" });
        }

        const activityIds = {
          "watch-together": "880218394200925916",
          "poker-night": "755827207812648013",
          "betrayal-io": "773336526917861400",
          "fishington-io": "814068430860810754",
          "chess-in-the-park": "832012774040913931",
          "checkers-in-the-park": "832013003968101148",
          "blazing-v8": "832025144509633155",
          "letter-tiles": "879863976003133513",
          "words-party": "879864070101264428",
          "spellcast": "852509694341286777",
          "sketch-heads": "879864047378042920",
          "putt-party": "945737671223945399",
        } as const;

        const targetApplicationId = applicationId ?? (activity !== undefined ? activityIds[activity] : undefined);
        if (targetApplicationId === undefined) {
          return yield* new DiscordToolError({ message: "Provide an activity or an applicationId" });
        }

        const invite = yield* tryDiscord(() => channel.createInvite({
          targetType: InviteTargetType.EmbeddedApplication,
          targetApplication: targetApplicationId,
          maxAge: 0,
        }));

        return {
          url: invite.url,
          activityName: invite.targetApplication?.name ?? activity ?? null,
          channelName: channel.name,
        };
      }),
    }),

    discord_moveAllMembers: effectTool({
      description: "Move all members between voice channels.",
      inputSchema: Schema.Struct({ guildId: Schema.String, fromChannelId: Schema.String, toChannelId: Schema.String }),
      execute: ({ guildId, fromChannelId, toChannelId }) => Effect.gen(function* () {
      // Resolve the source and destination voice channels:
        const guild = yield* tryDiscord(() => client.guilds.fetch(guildId));

        const fromChannel = yield* tryDiscord(() => guild.channels.fetch(fromChannelId));
        if (fromChannel?.isVoiceBased() !== true) {
          return yield* new DiscordToolError({ message: "Source voice channel not found" });
        }

        const toChannel = yield* tryDiscord(() => guild.channels.fetch(toChannelId));
        if (toChannel?.isVoiceBased() !== true) {
          return yield* new DiscordToolError({ message: "Destination voice channel not found" });
        }

        // Move members present in the source channel:
        const members = [...fromChannel.members.values()];
        for (const member of members) {
          yield* tryDiscord(() => member.voice.setChannel(toChannel));
        }

        return {
          movedCount: members.length,
          fromChannelName: fromChannel.name,
          toChannelName: toChannel.name,
        };
      }),
    }),

    // Invites and webhooks:

    discord_createInvite: effectTool({
      description: "Create an invite link for a channel.",
      inputSchema: Schema.Struct({
        channelId: Schema.String,
        maxAge: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(604_800)).annotate({ description: "Invite lifetime in seconds, 0 for never expires (default: 86400 = 24h)" })),
        maxUses: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(100)).annotate({ description: "Maximum number of uses, 0 for unlimited (default: 0)" })),
        temporary: Schema.optionalKey(Schema.Boolean),
        unique: Schema.optionalKey(Schema.Boolean),
        reason: Schema.optionalKey(auditReason),
      }),
      execute: ({ channelId, maxAge = 86_400, maxUses = 0, temporary, unique, reason }) => Effect.gen(function* () {
      // Resolve a channel that supports invitations before creating the invite:
        const channel = yield* tryDiscord(() => client.channels.fetch(channelId));
        if (channel === null) return yield* new DiscordToolError({ message: "Channel not found" });
        if (!("createInvite" in channel)) {
          return yield* new DiscordToolError({ message: "This channel type does not support invites" });
        }

        const invite = yield* tryDiscord(() => channel.createInvite({ maxAge, maxUses, temporary, unique, reason }));

        return {
          url: invite.url,
          code: invite.code,
          expiresAt: invite.expiresAt?.toISOString() ?? null,
          maxUses: invite.maxUses ?? maxUses,
        };
      }),
    }),

    discord_getWebhooks: effectTool({
      description: "List the webhooks of a channel.",
      inputSchema: Schema.Struct({ channelId: Schema.String }),
      execute: ({ channelId }) => Effect.gen(function* () {
      // Resolve a channel that supports webhooks before listing them:
        const channel = yield* tryDiscord(() => client.channels.fetch(channelId));
        if (channel === null) return yield* new DiscordToolError({ message: "Channel not found" });
        if (!("fetchWebhooks" in channel)) {
          return yield* new DiscordToolError({ message: "This channel type does not support webhooks" });
        }

        const webhooks = yield* tryDiscord(() => channel.fetchWebhooks());

        return webhooks.map((webhook) => ({
          id: webhook.id,
          name: webhook.name,
          avatarUrl: webhook.avatarURL(),
        }));
      }),
    }),

    discord_createWebhook: effectTool({
      description: "Create a channel webhook.",
      inputSchema: Schema.Struct({
        channelId: Schema.String,
        name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
        avatarUrl: Schema.optionalKey(httpUrl),
      }),
      execute: ({ channelId, name, avatarUrl }) => Effect.gen(function* () {
      // Resolve a channel that supports webhooks:
        const channel = yield* tryDiscord(() => client.channels.fetch(channelId));
        if (channel === null) return yield* new DiscordToolError({ message: "Channel not found" });
        if (!("createWebhook" in channel)) {
          return yield* new DiscordToolError({ message: "This channel type does not support webhooks" });
        }

        // Download the optional avatar before creating the webhook:
        let avatar: Buffer | undefined;
        if (avatarUrl !== undefined) {
          const response = yield* tryDiscord(() => fetch(avatarUrl));
          if (!response.ok) {
            return yield* new DiscordToolError({ message: `Failed to download webhook avatar (HTTP ${String(response.status)})` });
          }
          avatar = Buffer.from(yield* tryDiscord(() => response.arrayBuffer()));
        }

        const webhook = yield* tryDiscord(() => channel.createWebhook({ name, avatar }));

        return {
          id: webhook.id,
          name: webhook.name,
        };
      }),
    }),

    discord_sendWebhookMessage: effectTool({
      description: "Send a message through a Discord webhook.",
      inputSchema: Schema.Struct({
        webhookId: Schema.optionalKey(snowflake),
        webhookUrl: Schema.optionalKey(url.check(Schema.isPattern(/^https:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/(?:v10\/)?webhooks\/\d{1,20}\/[\w-]+$/u)).annotate({ description: "Discord webhook URL, as an alternative to webhookId" })),
        content: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2000)),
        username: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80))),
        avatarUrl: Schema.optionalKey(url),
        threadId: Schema.optionalKey(Schema.String),
        threadName: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)).annotate({ description: "Create a post in a forum or media channel" })),
        appliedTags: Schema.optionalKey(Schema.Array(Schema.String).check(Schema.isMaxLength(5))),
      }),
      execute: ({ webhookId, webhookUrl, content, username, avatarUrl, threadId, threadName, appliedTags }) => Effect.gen(function* () {
      // Require exactly one webhook identifier or URL:
        if ((webhookId === undefined) === (webhookUrl === undefined)) {
          return yield* new DiscordToolError({ message: "Provide exactly one of webhookId or webhookUrl" });
        }

        // Resolve the webhook and post to the selected thread when supplied:
        const webhook = webhookId !== undefined ? yield* tryDiscord(() => client.fetchWebhook(webhookId)) : new WebhookClient({ url: webhookUrl! });
        const message = yield* tryDiscord(() => webhook.send({
          content: sanitizeDiscordMessage(content),
          username,
          avatarURL: avatarUrl,
          threadId,
          threadName,
          appliedTags,
          allowedMentions: { parse: ["users", "roles"] },
        }));
        return { messageId: message.id };
      }),
    }),

    // Emojis:

    discord_getGuildEmojis: effectTool({
      description: "List custom guild emojis.",
      inputSchema: Schema.Struct({ guildId: Schema.String }),
      execute: ({ guildId }) => Effect.gen(function* () {
      // Fetch guild emojis and return their display syntax and image URLs:
        const guild = yield* tryDiscord(() => client.guilds.fetch(guildId));

        const emojis = yield* tryDiscord(() => guild.emojis.fetch());

        return emojis.map((emoji) => ({
          id: emoji.id,
          name: emoji.name,
          animated: emoji.animated,
          display: emoji.toString(),
          url: emoji.imageURL(),
        }));
      }),
    }),

    discord_createEmoji: effectTool({
      description: "Create a custom guild emoji from an image URL.",
      inputSchema: Schema.Struct({
        guildId: Schema.String,
        name: Schema.String.check(Schema.isPattern(/^[a-z0-9_]{2,32}$/u)).annotate({ description: "Emoji name (2-32 characters: letters, numbers, underscores)" }),
        imageUrl: url.annotate({ description: "Image URL for the emoji (max 256 KB)" }),
      }),
      execute: ({ guildId, name, imageUrl }) => Effect.gen(function* () {
      // Upload the image as a custom emoji in the target guild:
        const guild = yield* tryDiscord(() => client.guilds.fetch(guildId));

        const emoji = yield* tryDiscord(() => guild.emojis.create({ attachment: imageUrl, name }));

        return {
          id: emoji.id,
          name: emoji.name,
          display: emoji.toString(),
          url: emoji.imageURL(),
        };
      }),
    }),

    // Events:

    discord_createGuildEvent: effectTool({
      description: "Schedule a voice, stage or external event.",
      inputSchema: Schema.Struct({
        guildId: Schema.String,
        name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)).annotate({ description: "Event name" }),
        description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1000)).annotate({ description: "Event description" })),
        startAt: isoDateTime.annotate({ description: "Start date and time (ISO 8601)" }),
        durationMinutes: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(43_200)).annotate({ description: "Event duration in minutes (default: 60)" })),
        channelId: Schema.optionalKey(Schema.String.annotate({ description: "Voice or stage channel ID for the event (provide either channelId or location)" })),
        location: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(100)).annotate({ description: "External location description (provide either channelId or location)" })),
      }),
      execute: ({ guildId, name, description, startAt, durationMinutes = 60, channelId, location }) => Effect.gen(function* () {
      // Resolve the server and validate the event destination:
        const guild = yield* tryDiscord(() => client.guilds.fetch(guildId));
        if ((channelId === undefined) === (location === undefined)) {
          return yield* new DiscordToolError({ message: "Provide exactly one of channelId or location" });
        }

        // Validate the start and calculate the end time:
        const startDate = new Date(startAt);
        if (Number.isNaN(startDate.getTime())) {
          return yield* new DiscordToolError({ message: `Invalid start date: ${startAt}` });
        }
        const endDate = new Date(startDate.getTime() + durationMinutes * 60_000);

        // Resolve the Discord channel and event type when one was supplied:
        let eventChannel: GuildVoiceChannelResolvable | undefined;
        let entityType = GuildScheduledEventEntityType.External;

        if (channelId !== undefined) {
          const voiceChannel = yield* tryDiscord(() => guild.channels.fetch(channelId));
          if (voiceChannel === null) {
            return yield* new DiscordToolError({ message: "Channel not found" });
          }
          if (voiceChannel.type !== ChannelType.GuildVoice && voiceChannel.type !== ChannelType.GuildStageVoice) {
            return yield* new DiscordToolError({ message: "Channel is not a voice or stage channel" });
          }

          eventChannel = voiceChannel;
          entityType = voiceChannel.type === ChannelType.GuildStageVoice ? GuildScheduledEventEntityType.StageInstance : GuildScheduledEventEntityType.Voice;
        }

        // Create the scheduled event with the resolved destination:
        const event = yield* tryDiscord(() => guild.scheduledEvents.create({
          name,
          description,
          scheduledStartTime: startDate,
          scheduledEndTime: endDate,
          privacyLevel: GuildScheduledEventPrivacyLevel.GuildOnly,
          entityType,
          channel: eventChannel,
          entityMetadata: location !== undefined ? { location } : undefined,
        }));

        return {
          id: event.id,
          name: event.name,
          url: `https://discord.com/events/${guild.id}/${event.id}`,
          startAt: startDate.toISOString(),
          endAt: endDate.toISOString(),
        };
      }),
    }),

    // Bot presence:

    discord_setBotPresence: effectTool({
      description: "Set the bot's status or activity.",
      inputSchema: Schema.Struct({
        status: Schema.optionalKey(Schema.Literals(["online", "idle", "dnd", "invisible"]).annotate({ description: "Presence status" })),
        activityType: Schema.optionalKey(Schema.Literals(["playing", "streaming", "listening", "watching", "competing", "custom"]).annotate({ description: "Activity type (default: playing)" })),
        activityName: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128))).annotate({ description: "Null clears the activity" })),
        url: Schema.optionalKey(url.annotate({ description: "Stream URL (required for the streaming activity type)" })),
      }),
      execute: ({ status, activityType, activityName, url }) => Effect.gen(function* () {
      // Validate the requested presence and streaming URL:
        if (status === undefined && activityName === undefined) {
          return yield* new DiscordToolError({ message: "Provide a status or an activity" });
        }
        if (typeof activityName === "string" && activityType === "streaming" && url === undefined) {
          return yield* new DiscordToolError({ message: "The streaming activity type requires a url" });
        }

        // Resolve the connected bot user:
        const selfUser = client.user;
        if (selfUser === null) {
          return yield* new DiscordToolError({ message: "Discord client is not ready yet" });
        }

        const activityTypes = {
          playing: ActivityType.Playing,
          streaming: ActivityType.Streaming,
          listening: ActivityType.Listening,
          watching: ActivityType.Watching,
          competing: ActivityType.Competing,
          custom: ActivityType.Custom,
        } as const;

        // Keep the current activities for status-only updates:
        const activities: ActivitiesOptions[] = activityName === undefined ? selfUser.presence.activities.map((activity) => ({
          name: activity.name,
          type: activity.type,
          state: activity.state ?? undefined,
          url: activity.url ?? undefined,
        })) : [];

        // Set the requested activity, or clear it when the name is null:
        if (typeof activityName === "string") {
          const resolvedType = activityType ?? "playing";
          activities.push(resolvedType === "custom" ? { name: "Custom Status", type: activityTypes.custom, state: activityName } : { name: activityName, type: activityTypes[resolvedType], url: resolvedType === "streaming" ? url : undefined });
        }

        // Apply the presence and report the requested values:
        selfUser.setPresence({
          status,
          activities,
        });

        return {
          status: status ?? null,
          activityName: activityName ?? null,
        };
      }),
    }),
  };
});

export type DiscordTools = Effect.Success<ReturnType<typeof makeDiscordTools>>;
export type DiscordToolName = keyof DiscordTools;

export const discordReadTools: ReadonlySet<DiscordToolName> = new Set<DiscordToolName>([
  "discord_getActiveThreads",
  "discord_getApplicationEmoji",
  "discord_getApplicationEmojis",
  "discord_getAuditLog",
  "discord_getAutoModerationRule",
  "discord_getBotGuilds",
  "discord_getChannelDetails",
  "discord_getChannelInfo",
  "discord_getChannelInvites",
  "discord_getChannelMemberPermissions",
  "discord_getChannelMessages",
  "discord_getChannelRolePermissions",
  "discord_getChannels",
  "discord_getGuildBan",
  "discord_getGuildBans",
  "discord_getGuildDetails",
  "discord_getGuildEmoji",
  "discord_getGuildEmojis",
  "discord_getGuildEvent",
  "discord_getGuildEvents",
  "discord_getGuildEventSubscribers",
  "discord_getGuildInfo",
  "discord_getGuildInvites",
  "discord_getGuildMember",
  "discord_getGuildMemberPermissions",
  "discord_getGuildRolePermissions",
  "discord_getGuildSoundboardSound",
  "discord_getGuildSoundboardSounds",
  "discord_getGuildSticker",
  "discord_getGuildStickers",
  "discord_getGuildWebhooks",
  "discord_getInvite",
  "discord_getJoinedArchivedThreads",
  "discord_getMemberInfo",
  "discord_getMembers",
  "discord_getMemberVoiceState",
  "discord_getMessage",
  "discord_getPinnedMessages",
  "discord_getPollVoters",
  "discord_getPrivateArchivedThreads",
  "discord_getPruneCount",
  "discord_getPublicArchivedThreads",
  "discord_getReactions",
  "discord_getReactionUsers",
  "discord_getRole",
  "discord_getRoleMemberCounts",
  "discord_getRoles",
  "discord_getSticker",
  "discord_getThreadMember",
  "discord_getThreadMembers",
  "discord_getUserInfo",
  "discord_getWebhook",
  "discord_getWebhookMessage",
  "discord_getWebhooks",
  "discord_listAutoModerationRules",
  "discord_listGuildMembers",
  "discord_searchGuildMembers",
  "discord_searchGuildMessages",
]);

export const getDiscordToolInputSchema = (tools: DiscordTools, name: DiscordToolName): Schema.Struct<Schema.Struct.Fields> => {
  return tools[name].inputSchema as Schema.Struct<Schema.Struct.Fields>;
};

// A required guild ID is supplied by the reply's guild instead of the model:
const takesReplyGuildId = (tools: DiscordTools, name: DiscordToolName) => {
  const guildId = getDiscordToolInputSchema(tools, name).fields.guildId;
  return guildId !== undefined && !SchemaAST.isOptional(guildId.ast);
};

export const getDiscordReplyToolInputSchema = (tools: DiscordTools, name: DiscordToolName) => {
  const schema = getDiscordToolInputSchema(tools, name);
  return takesReplyGuildId(tools, name) ? Schema.Struct(Struct.omit(schema.fields, ["guildId"])) : schema;
};

export const resolveDiscordReplyToolInput = (tools: DiscordTools, name: DiscordToolName, input: Record<string, unknown>, guildId: string) => {
  if (!takesReplyGuildId(tools, name)) return input;
  return { ...input, guildId };
};
