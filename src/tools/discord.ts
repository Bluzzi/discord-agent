import type { ConversationFiles } from "#/utils/conversation-file";
import type { GuildVoiceChannelResolvable, REST, RESTGetAPIGuildInvitesResult, RESTGetAPIGuildScheduledEventsResult, RESTGetAPIGuildThreadsResult } from "discord.js";
import { DiscordClient, tryDiscord } from "#/integrations/discord.client";
import { getDiscordAllowedMentions, requireDiscordChannelPermissions, sanitizeDiscordMessage, splitDiscordMessage, summarizeDiscordEmbeds } from "#/integrations/discord.helper";
import { canSeeChannel, denied, discordTool, hasGuildPermission, requireChannelPermission, requireEventManager, requireEventVisible, requireHeldPermissions, requireInviteChannelPermission, requireMemberBelowRequester, requireMemberVoicePermission, requireRoleBelowRequester, requireWebhookPermission, stageModerator } from "#/integrations/discord.helper-permissions";
import { downloadPublicFile } from "#/utils/public-web";
import { httpUrl, isoDateTime } from "#/utils/schema";
import dedent from "dedent";
import { AuditLogEvent, ChannelType, PermissionFlagsBits as Flags, GuildScheduledEventEntityType, GuildScheduledEventPrivacyLevel, InviteTargetType, makeURLSearchParams, MessageFlags, parseEmoji, PermissionsBitField, Routes, ThreadAutoArchiveDuration } from "discord.js";
import { DateTime, Effect, Schema } from "effect";

export class DiscordToolError extends Schema.TaggedError<DiscordToolError>()("DiscordToolError", { message: Schema.String }) {}

export const makeDiscordTools = Effect.fn("makeDiscordTools")(function* ({ conversationFiles }: { conversationFiles: ConversationFiles }) {
  const snowflake = Schema.String.check(Schema.isPattern(/^[1-9]\d{16,19}$/u));
  const auditReason = Schema.String.check(Schema.isMaxLength(512));
  const imageData = Schema.String.check(Schema.isPattern(/^data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+$/u));
  const jsonObject = Schema.Record(Schema.String, Schema.Json);
  const autoArchiveDuration = Schema.Literals([60, 1440, 4320, 10080]);

  const maxDownloadBytes = 25 * 1024 * 1024;
  const replyAttachments = Schema.Array(Schema.String.check(Schema.isMinLength(1))).check(Schema.isMaxLength(10)).annotate({ description: "fileIds returned by tools such as file_read or sandbox_readFile" });

  /** Resolve the files returned by earlier tool calls within the Discord attachment budget */
  const readReplyFiles = Effect.fnUntraced(function* (fileIds: readonly string[]) {
    const files: { attachment: Buffer; name: string }[] = [];
    let totalBytes = 0;
    for (const fileId of fileIds) {
      const file = conversationFiles.get(fileId);
      if (file === undefined) return yield* new DiscordToolError({ message: `File ID ${fileId} not returned by a tool in this conversation` });
      totalBytes += file.data.length;
      if (totalBytes > maxDownloadBytes) return yield* new DiscordToolError({ message: "Attachments exceed 25 MiB" });
      files.push({ attachment: file.data, name: file.filename });
    }
    return files;
  });

  const client = yield* DiscordClient;

  // For raw REST responses, decode any bytes and normalize empty bodies to an object:
  const rest = (request: (api: REST) => Promise<unknown>) => tryDiscord(() => request(client.rest)).pipe(Effect.map((result) => {
    if (result instanceof ArrayBuffer) return result.byteLength === 0 ? {} : new TextDecoder().decode(result);
    return result ?? {};
  }));

  // Resolve the mentions allowed in a channel's guild:
  const allowedMentionsIn = (channelId: string) => tryDiscord(() => client.channels.fetch(channelId)).pipe(
    Effect.map((channel) => getDiscordAllowedMentions(channel !== null && "guild" in channel ? channel.guild : null)),
  );

  // Describe the targets and options shown to the requester in approval requests:
  const reasonLine = (reason: string | undefined) => reason === undefined ? "" : `\nRaison : ${reason}`;
  const quote = (text: string | undefined) => text === undefined || text === "" ? "" : `\n${text.slice(0, 1000).split("\n").map((line) => `> ${line}`).join("\n")}`;
  const changedFields = (body: object) => Object.keys(body).map((key) => `\`${key}\``).join(", ");
  const changeList = (changes: (string | null)[]) => changes.filter((change) => change !== null).map((change) => `\n- ${change}`).join("");
  const otherChanges = (body: object) => Object.keys(body).length === 0 ? null : `Autres paramètres : ${changedFields(body)}`;
  const messageLink = (guildId: string, channelId: string, messageId: string) => `[ce message](https://discord.com/channels/${guildId}/${channelId}/${messageId})`;
  const permissionNames = (bitfield: string) => new PermissionsBitField(BigInt(bitfield)).toArray().join(", ") || "aucune";
  const discordTime = (isoDateTime: string) => `<t:${String(Math.floor(DateTime.toEpochMillis(DateTime.makeUnsafe(isoDateTime)) / 1000))}:f>`;
  const mentionList = (ids: readonly string[], prefix: "@" | "@&" | "#") => {
    const shownMentions = ids.slice(0, 20).map((id) => `<${prefix}${id}>`).join(", ");
    return ids.length > 20 ? `${shownMentions} et ${String(ids.length - 20)} autres` : shownMentions;
  };
  const formatSeconds = (seconds: number) => {
    if (seconds % 86_400 === 0) return `${String(seconds / 86_400)} jour(s)`;
    if (seconds % 3600 === 0) return `${String(seconds / 3600)} heure(s)`;
    if (seconds % 60 === 0) return `${String(seconds / 60)} minute(s)`;
    return `${String(seconds)} seconde(s)`;
  };

  return {
    // Guilds and Members:
    discord_getGuildDetails: discordTool({
      description: "Get full guild settings and features.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        query: Schema.optionalKey(Schema.Struct({ with_counts: Schema.optionalKey(Schema.Boolean) })),
      }),
      approval: null,
      permission: { guild: Flags.ManageGuild },
      execute: ({ guildId, query }) => rest((api) => api.get(`/guilds/${guildId}`, {
        query: makeURLSearchParams(query),
      })),
    }),
    discord_editGuild: discordTool({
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
      approval: ({ reason, body: { name, description, icon, banner, ...otherFields } }) => `Modifier les paramètres du serveur :${changeList([
        name === undefined ? null : `Renommer le serveur en « ${name} »`,
        description === undefined ? null : description === null || description === "" ? "Retirer la description" : `Description : « ${description} »`,
        icon === undefined ? null : icon === null ? "Retirer l'icône" : "Remplacer l'icône",
        banner === undefined ? null : banner === null ? "Retirer la bannière" : "Remplacer la bannière",
        otherChanges(otherFields),
      ])}${reasonLine(reason)}`,
      permission: { guild: Flags.ManageGuild },
      authorize: ({ body }, requester) => Effect.gen(function* () {
        // Require Administrator to change features, and access to every referenced channel:
        if (body.features !== undefined && !hasGuildPermission(requester, Flags.Administrator)) return yield* denied();
        for (const channelId of [body.afk_channel_id, body.system_channel_id, body.rules_channel_id, body.public_updates_channel_id, body.safety_alerts_channel_id]) {
          if (typeof channelId === "string") yield* requireChannelPermission(requester, channelId, 0n);
        }
      }),
      execute: ({ guildId, reason, body }) => rest((api) => api.patch(`/guilds/${guildId}`, { reason, body })),
    }),
    discord_getGuildRolePermissions: discordTool({
      description: "Get a role's computed guild permissions.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        roleId: snowflake,
      }),
      approval: null,
      permission: { guild: 0n },
      execute: ({ guildId, roleId }) => rest((api) => api.get(`/guilds/${guildId}/permissions/role/${roleId}`)),
    }),
    discord_removeMemberTimeout: discordTool({
      description: "Remove a guild member's timeout.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        userId: snowflake,
        reason: Schema.optionalKey(auditReason),
        body: Schema.Struct({
          communication_disabled_until: Schema.Null.annotate({ default: null }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
        }).annotate({ default: { communication_disabled_until: null } }).pipe(Schema.withDecodingDefaultKey(Effect.succeed({ communication_disabled_until: null }))),
      }),
      approval: ({ userId, reason }) => `Lever l'exclusion temporaire de <@${userId}>.${reasonLine(reason)}`,
      permission: { guild: Flags.ModerateMembers },
      authorize: ({ userId }, requester) => requireMemberBelowRequester(requester, userId),
      execute: ({ guildId, userId, reason, body }) => rest((api) => api.patch(`/guilds/${guildId}/members/${userId}`, { reason, body })),
    }),
    discord_kickMember: discordTool({
      description: "Remove a member from a guild.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        userId: snowflake,
        reason: Schema.optionalKey(auditReason),
      }),
      approval: ({ userId, reason }) => `Expulser <@${userId}> du serveur.${reasonLine(reason)}`,
      permission: { guild: Flags.KickMembers },
      authorize: ({ userId }, requester) => requireMemberBelowRequester(requester, userId),
      execute: ({ guildId, userId, reason }) => rest((api) => api.delete(`/guilds/${guildId}/members/${userId}`, { reason })),
    }),
    discord_getGuildBans: discordTool({
      description: "List guild bans.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        query: Schema.optionalKey(Schema.Struct({
          limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(1000))),
          before: Schema.optionalKey(snowflake),
          after: Schema.optionalKey(snowflake),
        })),
      }),
      approval: null,
      permission: { guild: Flags.BanMembers },
      execute: ({ guildId, query }) => rest((api) => api.get(`/guilds/${guildId}/bans`, {
        query: makeURLSearchParams(query),
      })),
    }),
    discord_getGuildBan: discordTool({
      description: "Get a guild ban.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        userId: snowflake,
      }),
      approval: null,
      permission: { guild: Flags.BanMembers },
      execute: ({ guildId, userId }) => rest((api) => api.get(`/guilds/${guildId}/bans/${userId}`)),
    }),
    discord_banMember: discordTool({
      description: "Ban a user from a guild.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        userId: snowflake,
        reason: Schema.optionalKey(auditReason),
        body: Schema.Struct({
          delete_message_seconds: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(604800))),
        }).annotate({ default: {} }).pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
      }),
      approval: ({ userId, reason, body }) => `Bannir <@${userId}> du serveur${body.delete_message_seconds === undefined || body.delete_message_seconds === 0 ? "" : ` et supprimer ses messages récents (${formatSeconds(body.delete_message_seconds)})`}.${reasonLine(reason)}`,
      permission: { guild: Flags.BanMembers },
      authorize: ({ userId }, requester) => requireMemberBelowRequester(requester, userId, { allowAbsent: true }),
      execute: ({ guildId, userId, reason, body }) => rest((api) => api.put(`/guilds/${guildId}/bans/${userId}`, { reason, body })),
    }),
    discord_bulkBanMembers: discordTool({
      description: "Ban up to 200 users from a guild.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        reason: Schema.optionalKey(auditReason),
        body: Schema.Struct({
          user_ids: Schema.Array(snowflake).check(Schema.isMinLength(1), Schema.isMaxLength(200)),
          delete_message_seconds: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(604800))),
        }),
      }),
      approval: ({ reason, body }) => `Bannir ${String(body.user_ids.length)} utilisateurs du serveur : ${mentionList(body.user_ids, "@")}.${reasonLine(reason)}`,
      permission: { guild: Flags.BanMembers | Flags.ManageGuild },
      authorize: ({ body }, requester) => Effect.forEach(new Set(body.user_ids), (userId) => requireMemberBelowRequester(requester, userId, { allowAbsent: true }), { concurrency: "unbounded", discard: true }),
      execute: ({ guildId, reason, body }) => rest((api) => api.post(`/guilds/${guildId}/bulk-ban`, { reason, body })),
    }),
    discord_unbanMember: discordTool({
      description: "Remove a user's guild ban.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        userId: snowflake,
        reason: Schema.optionalKey(auditReason),
      }),
      approval: ({ userId, reason }) => `Débannir <@${userId}>.${reasonLine(reason)}`,
      permission: { guild: Flags.BanMembers },
      execute: ({ guildId, userId, reason }) => rest((api) => api.delete(`/guilds/${guildId}/bans/${userId}`, { reason })),
    }),
    discord_getPruneCount: discordTool({
      description: "Count inactive members a prune would remove.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        query: Schema.optionalKey(Schema.Struct({
          days: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(30))),
          include_roles: Schema.optionalKey(Schema.Array(snowflake).annotate({ description: "Role IDs as an array" })),
        })),
      }),
      approval: null,
      permission: { guild: Flags.ManageGuild | Flags.KickMembers },
      execute: ({ guildId, query }) => rest((api) => api.get(`/guilds/${guildId}/prune`, {
        query: makeURLSearchParams({ ...query, include_roles: query?.include_roles?.join(",") }),
      })),
    }),
    discord_pruneMembers: discordTool({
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
      approval: ({ reason, body }) => `Expulser les membres inactifs depuis ${String(body.days)} jours${body.include_roles === undefined ? "" : `, y compris ceux qui ont ${mentionList(body.include_roles, "@&")}`}.${reasonLine(reason)}`,
      permission: { guild: Flags.Administrator },
      // Pass the selected roles and count option to the prune endpoint:
      execute: ({ guildId, reason, body }) => rest((api) => api.post(`/guilds/${guildId}/prune`, { reason, body })),
    }),
    discord_editGuildIncidentActions: discordTool({
      description: "Temporarily pause guild invites or DMs. Null resumes them.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        body: Schema.Struct({
          invites_disabled_until: Schema.optionalKey(Schema.NullOr(isoDateTime)),
          dms_disabled_until: Schema.optionalKey(Schema.NullOr(isoDateTime)),
        }),
      }),
      approval: ({ body }) => [body.invites_disabled_until === undefined ? null : body.invites_disabled_until === null ? "Réactiver les invitations du serveur." : `Suspendre les invitations du serveur jusqu'au ${discordTime(body.invites_disabled_until)}.`, body.dms_disabled_until === undefined ? null : body.dms_disabled_until === null ? "Réactiver les messages privés entre membres." : `Suspendre les messages privés entre membres jusqu'au ${discordTime(body.dms_disabled_until)}.`].filter((line) => line !== null).join("\n"),
      permission: { guild: Flags.ManageGuild },
      execute: ({ guildId, body }) => rest((api) => api.put(`/guilds/${guildId}/incident-actions`, { body })),
    }),

    // Channels and Threads:
    discord_getChannelDetails: discordTool({
      description: "Get full channel settings and permission overwrites.",
      inputSchema: Schema.Struct({ channelId: snowflake }),
      approval: null,
      permission: { channel: 0n },
      authorize: ({ channelId }, requester) => requireChannelPermission(requester, channelId, 0n),
      execute: ({ channelId }) => rest((api) => api.get(`/channels/${channelId}`)),
    }),
    discord_editChannel: discordTool({
      description: "Edit a channel or thread: name, topic, slowmode, category, permission overwrites, forum tags, archive or lock state, and other settings.",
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
      approval: ({ channelId, reason, body: { name, topic, parent_id: parentId, rate_limit_per_user: slowmode, nsfw, archived, locked, permission_overwrites: overwrites, ...otherFields } }) => `Modifier le salon <#${channelId}> :${changeList([
        name === undefined ? null : `Renommer en « ${name} »`,
        topic === undefined ? null : topic === null || topic === "" ? "Retirer le sujet" : `Sujet : « ${topic.slice(0, 200)} »`,
        parentId === undefined ? null : parentId === null ? "Sortir de sa catégorie" : `Déplacer dans la catégorie <#${parentId}>`,
        slowmode === undefined ? null : slowmode === 0 ? "Désactiver le mode lent" : `Mode lent : ${formatSeconds(slowmode)}`,
        nsfw === undefined ? null : nsfw ? "Marquer comme NSFW" : "Retirer le marquage NSFW",
        archived === undefined ? null : archived ? "Archiver le fil" : "Désarchiver le fil",
        locked === undefined ? null : locked ? "Verrouiller le fil" : "Déverrouiller le fil",
        overwrites === undefined ? null : `Remplacer toutes les permissions spécifiques du salon (${String(overwrites.length)} entrée(s))`,
        otherChanges(otherFields),
      ])}${reasonLine(reason)}`,
      permission: { channel: Flags.ManageChannels, thread: Flags.ManageThreads },
      authorize: ({ channelId, body }, requester) => Effect.gen(function* () {
        // Require Manage Threads in a thread and Manage Channels elsewhere:
        const target = yield* requireChannelPermission(requester, channelId, 0n);
        yield* requireDiscordChannelPermissions(requester, target, target.isThread() ? Flags.ManageThreads : Flags.ManageChannels);

        // Require Manage Channels in the new category and Administrator to replace permission overwrites:
        if (typeof body.parent_id === "string") yield* requireChannelPermission(requester, body.parent_id, Flags.ManageChannels);
        if (body.permission_overwrites !== undefined) yield* requireChannelPermission(requester, channelId, Flags.Administrator);
      }),
      execute: ({ channelId, reason, body }) => rest((api) => api.patch(`/channels/${channelId}`, { reason, body })),
    }),
    discord_deleteChannel: discordTool({
      description: "Delete a guild channel or close a DM.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        reason: Schema.optionalKey(auditReason),
      }),
      approval: ({ channelId, reason }) => `Supprimer le salon <#${channelId}>.${reasonLine(reason)}`,
      permission: { channel: Flags.ManageChannels, thread: Flags.ManageThreads },
      authorize: ({ channelId }, requester) => Effect.gen(function* () {
        // Require Manage Threads in a thread and Manage Channels elsewhere:
        const target = yield* requireChannelPermission(requester, channelId, 0n);
        yield* requireDiscordChannelPermissions(requester, target, target.isThread() ? Flags.ManageThreads : Flags.ManageChannels);
      }),
      execute: ({ channelId, reason }) => rest((api) => api.delete(`/channels/${channelId}`, { reason })),
    }),
    discord_reorderChannels: discordTool({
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
      approval: ({ reason, body }) => `Réorganiser les salons :${changeList(body.map(({ id, position, parent_id: parentId, lock_permissions: lockPermissions }) => `<#${id}> : ${[
        parentId === undefined ? null : parentId === null ? "sortir de sa catégorie" : `déplacer dans la catégorie <#${parentId}>`,
        position === undefined || position === null ? null : `placer en position ${String(position)}`,
        lockPermissions === true ? "synchroniser ses permissions avec la catégorie" : null,
      ].filter((change) => change !== null).join(", ") || "inchangé"}`))}${reasonLine(reason)}`,
      permission: { guild: Flags.ManageChannels },
      authorize: ({ body }, requester) => Effect.gen(function* () {
        // Require Administrator to sync permissions with the category:
        for (const item of body) {
          yield* requireChannelPermission(requester, item.id, Flags.ManageChannels | (item.lock_permissions === true ? Flags.Administrator : 0n));
          if (typeof item.parent_id === "string") yield* requireChannelPermission(requester, item.parent_id, Flags.ManageChannels);
        }
      }),
      execute: ({ guildId, reason, body }) => rest((api) => api.patch(`/guilds/${guildId}/channels`, { reason, body })),
    }),
    discord_setChannelPermission: discordTool({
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
      approval: ({ channelId, overwriteId, reason, body }, requester) => `Définir les permissions de ${body.type === 1 ? `<@${overwriteId}>` : overwriteId === requester.guild.id ? "@everyone" : `<@&${overwriteId}>`} dans <#${channelId}>.${body.allow === undefined ? "" : `\nAutorisées : ${permissionNames(body.allow)}`}${body.deny === undefined ? "" : `\nRefusées : ${permissionNames(body.deny)}`}${reasonLine(reason)}`,
      permission: { channel: Flags.ManageRoles },
      authorize: ({ channelId, overwriteId, body }, requester) => Effect.gen(function* () {
        const target = yield* requireChannelPermission(requester, channelId, Flags.ManageRoles);

        // Require the hierarchy over the targeted role or member:
        if (body.type === 0 && overwriteId !== requester.guild.id) yield* requireRoleBelowRequester(requester, overwriteId);
        if (body.type === 1) yield* requireMemberBelowRequester(requester, overwriteId);

        // Require every permission that is allowed, denied or replaced:
        yield* requireHeldPermissions(requester, body.allow);
        yield* requireHeldPermissions(requester, body.deny);
        if (target.isThread()) return;
        const previous = target.permissionOverwrites.cache.get(overwriteId);
        yield* requireHeldPermissions(requester, previous?.allow.bitfield.toString());
        yield* requireHeldPermissions(requester, previous?.deny.bitfield.toString());
      }),
      execute: ({ channelId, overwriteId, reason, body }) => rest((api) => api.put(`/channels/${channelId}/permissions/${overwriteId}`, { reason, body })),
    }),
    discord_deleteChannelPermission: discordTool({
      description: "Delete a channel permission overwrite.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        overwriteId: snowflake,
        reason: Schema.optionalKey(auditReason),
      }),
      approval: ({ channelId, overwriteId, reason }, requester) => `Retirer les permissions spécifiques de ${overwriteId === requester.guild.id ? "@everyone" : requester.guild.roles.cache.has(overwriteId) ? `<@&${overwriteId}>` : `<@${overwriteId}>`} dans <#${channelId}>.${reasonLine(reason)}`,
      permission: { channel: Flags.Administrator },
      authorize: ({ channelId }, requester) => requireChannelPermission(requester, channelId, Flags.Administrator),
      execute: ({ channelId, overwriteId, reason }) => rest((api) => api.delete(`/channels/${channelId}/permissions/${overwriteId}`, { reason })),
    }),
    discord_getChannelMemberPermissions: discordTool({
      description: "Get a member's computed permissions in a channel.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        userId: snowflake,
        query: Schema.optionalKey(Schema.Struct({ implicit: Schema.optionalKey(Schema.Boolean) })),
      }),
      approval: null,
      permission: { channel: 0n },
      authorize: ({ channelId }, requester) => requireChannelPermission(requester, channelId, 0n),
      execute: ({ channelId, userId, query }) => rest((api) => api.get(`/channels/${channelId}/permissions/member/${userId}`, {
        query: makeURLSearchParams(query),
      })),
    }),
    discord_getChannelRolePermissions: discordTool({
      description: "Get a role's computed permissions in a channel.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        roleId: snowflake,
        query: Schema.optionalKey(Schema.Struct({ implicit: Schema.optionalKey(Schema.Boolean) })),
      }),
      approval: null,
      permission: { channel: 0n },
      authorize: ({ channelId }, requester) => requireChannelPermission(requester, channelId, 0n),
      execute: ({ channelId, roleId, query }) => rest((api) => api.get(`/channels/${channelId}/permissions/role/${roleId}`, {
        query: makeURLSearchParams(query),
      })),
    }),
    discord_followAnnouncementChannel: discordTool({
      description: "Forward announcements to a destination channel.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        body: Schema.Struct({ webhook_channel_id: snowflake }),
      }),
      approval: ({ channelId, body }) => `Relayer les annonces de <#${channelId}> dans <#${body.webhook_channel_id}>.`,
      permission: { channel: 0n },
      authorize: ({ channelId, body }, requester) => Effect.gen(function* () {
        yield* requireChannelPermission(requester, channelId, 0n);
        yield* requireChannelPermission(requester, body.webhook_channel_id, Flags.ManageWebhooks);
      }),
      // Register the destination channel as a follower of the announcement channel:
      execute: ({ channelId, body }) => rest((api) => api.post(`/channels/${channelId}/followers`, { body })),
    }),
    discord_triggerTyping: discordTool({
      description: "Show the bot's typing indicator in a channel.",
      inputSchema: Schema.Struct({ channelId: snowflake }),
      approval: ({ channelId }) => `Afficher l'indicateur de saisie du bot dans <#${channelId}>.`,
      permission: { channel: Flags.SendMessages },
      authorize: ({ channelId }, requester) => requireChannelPermission(requester, channelId, Flags.SendMessages),
      execute: ({ channelId }) => rest((api) => api.post(`/channels/${channelId}/typing`)),
    }),
    discord_createPrivateThread: discordTool({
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
      approval: ({ channelId, reason, body }) => `Créer le fil privé « ${body.name} » dans <#${channelId}>.${reasonLine(reason)}`,
      permission: { channel: Flags.CreatePrivateThreads },
      authorize: ({ channelId }, requester) => requireChannelPermission(requester, channelId, Flags.CreatePrivateThreads),
      execute: ({ channelId, reason, body }) => rest((api) => api.post(`/channels/${channelId}/threads`, { reason, body })),
    }),
    discord_createForumPost: discordTool({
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
      approval: ({ channelId, reason, body }) => `Publier « ${body.name} » dans <#${channelId}>.${quote(body.message.content)}${reasonLine(reason)}`,
      permission: { channel: Flags.SendMessages | Flags.EmbedLinks },
      authorize: ({ channelId, body }, requester) => Effect.gen(function* () {
        const target = yield* requireChannelPermission(requester, channelId, Flags.SendMessages | Flags.EmbedLinks);

        // Require Manage Threads to apply a moderated tag:
        const tagIds = body.applied_tags ?? [];
        if ((target.type === ChannelType.GuildForum || target.type === ChannelType.GuildMedia)
          && target.availableTags.some(({ id, moderated }) => moderated && tagIds.includes(id))) {
          yield* requireDiscordChannelPermissions(requester, target, Flags.ManageThreads);
        }
      }),
      // Restrict mentions in the first message of the forum thread:
      execute: ({ channelId, body, reason }) => Effect.gen(function* () {
        const allowedMentions = yield* allowedMentionsIn(channelId);
        return yield* tryDiscord(() => client.rest.post(Routes.threads(channelId), {
          body: { ...body, message: { ...body.message, allowed_mentions: allowedMentions } },
          reason,
        }));
      }),
    }),
    discord_getActiveThreads: discordTool({
      description: "List active guild threads visible to the bot.",
      inputSchema: Schema.Struct({ guildId: snowflake }),
      approval: null,
      permission: { guild: 0n },
      execute: ({ guildId }, { requester }) => Effect.gen(function* () {
        // Keep the threads of channels the requester sees, and private threads they manage:
        const { threads, members } = yield* tryDiscord(() => client.rest.get(Routes.guildActiveThreads(guildId)) as Promise<RESTGetAPIGuildThreadsResult>);
        const visibleThreads = threads.filter((thread) => "parent_id" in thread
          && canSeeChannel(requester, thread.parent_id, thread.type === ChannelType.PrivateThread ? Flags.ManageThreads : 0n));
        const visibleThreadIds = new Set(visibleThreads.map(({ id }) => id));
        return { threads: visibleThreads, members: members.filter(({ id }) => id !== undefined && visibleThreadIds.has(id)) };
      }),
    }),
    discord_getPublicArchivedThreads: discordTool({
      description: "List archived public threads in a channel.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        query: Schema.optionalKey(Schema.Struct({
          limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100))),
          before: Schema.optionalKey(isoDateTime),
        })),
      }),
      approval: null,
      permission: { channel: Flags.ReadMessageHistory },
      authorize: ({ channelId }, requester) => requireChannelPermission(requester, channelId, Flags.ReadMessageHistory),
      execute: ({ channelId, query }) => rest((api) => api.get(`/channels/${channelId}/threads/archived/public`, {
        query: makeURLSearchParams(query),
      })),
    }),
    discord_getPrivateArchivedThreads: discordTool({
      description: "List archived private threads in a channel.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        query: Schema.optionalKey(Schema.Struct({
          limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100))),
          before: Schema.optionalKey(isoDateTime),
        })),
      }),
      approval: null,
      permission: { channel: Flags.ReadMessageHistory | Flags.ManageThreads },
      authorize: ({ channelId }, requester) => requireChannelPermission(requester, channelId, Flags.ReadMessageHistory | Flags.ManageThreads),
      execute: ({ channelId, query }) => rest((api) => api.get(`/channels/${channelId}/threads/archived/private`, {
        query: makeURLSearchParams(query),
      })),
    }),
    discord_getJoinedArchivedThreads: discordTool({
      description: "List archived private threads the bot joined.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        query: Schema.optionalKey(Schema.Struct({
          limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100))),
          before: Schema.optionalKey(snowflake),
        })),
      }),
      approval: null,
      permission: { channel: Flags.ReadMessageHistory | Flags.ManageThreads },
      authorize: ({ channelId }, requester) => requireChannelPermission(requester, channelId, Flags.ReadMessageHistory | Flags.ManageThreads),
      // Query the archive for private threads the bot joined:
      execute: ({ channelId, query }) => rest((api) => api.get(`/channels/${channelId}/users/@me/threads/archived/private`, {
        query: makeURLSearchParams(query),
      })),
    }),
    discord_joinThread: discordTool({
      description: "Join a thread.",
      inputSchema: Schema.Struct({ threadId: snowflake }),
      approval: ({ threadId }) => `Faire rejoindre le fil <#${threadId}> au bot.`,
      permission: { channel: Flags.SendMessages },
      authorize: ({ threadId }, requester) => requireChannelPermission(requester, threadId, Flags.SendMessages),
      execute: ({ threadId }) => rest((api) => api.put(`/channels/${threadId}/thread-members/@me`)),
    }),
    discord_leaveThread: discordTool({
      description: "Leave a thread.",
      inputSchema: Schema.Struct({ threadId: snowflake }),
      approval: ({ threadId }) => `Faire quitter le fil <#${threadId}> au bot.`,
      permission: { channel: Flags.SendMessages },
      authorize: ({ threadId }, requester) => requireChannelPermission(requester, threadId, Flags.SendMessages),
      execute: ({ threadId }) => rest((api) => api.delete(`/channels/${threadId}/thread-members/@me`)),
    }),
    discord_addThreadMember: discordTool({
      description: "Add a guild member to a thread.",
      inputSchema: Schema.Struct({
        threadId: snowflake,
        userId: snowflake,
      }),
      approval: ({ threadId, userId }) => `Ajouter <@${userId}> au fil <#${threadId}>.`,
      permission: { channel: Flags.SendMessages },
      authorize: ({ threadId }, requester) => Effect.gen(function* () {
        const target = yield* requireChannelPermission(requester, threadId, Flags.SendMessages);

        // Require Manage Threads when members cannot invite others to the private thread:
        if (target.type === ChannelType.PrivateThread && target.invitable !== true) {
          yield* requireDiscordChannelPermissions(requester, target, Flags.ManageThreads);
        }
      }),
      execute: ({ threadId, userId }) => rest((api) => api.put(`/channels/${threadId}/thread-members/${userId}`)),
    }),
    discord_removeThreadMember: discordTool({
      description: "Remove a member from a thread.",
      inputSchema: Schema.Struct({
        threadId: snowflake,
        userId: snowflake,
      }),
      approval: ({ threadId, userId }) => `Retirer <@${userId}> du fil <#${threadId}>.`,
      permission: { channel: Flags.ManageThreads },
      authorize: ({ threadId }, requester) => requireChannelPermission(requester, threadId, Flags.ManageThreads),
      execute: ({ threadId, userId }) => rest((api) => api.delete(`/channels/${threadId}/thread-members/${userId}`)),
    }),
    discord_getThreadMember: discordTool({
      description: "Get a thread member.",
      inputSchema: Schema.Struct({
        threadId: snowflake,
        userId: snowflake,
        query: Schema.optionalKey(Schema.Struct({ with_member: Schema.optionalKey(Schema.Boolean) })),
      }),
      approval: null,
      permission: { channel: Flags.ReadMessageHistory },
      authorize: ({ threadId }, requester) => requireChannelPermission(requester, threadId, Flags.ReadMessageHistory),
      execute: ({ threadId, userId, query }) => rest((api) => api.get(`/channels/${threadId}/thread-members/${userId}`, {
        query: makeURLSearchParams(query),
      })),
    }),
    discord_getThreadMembers: discordTool({
      description: "List thread members.",
      inputSchema: Schema.Struct({
        threadId: snowflake,
        query: Schema.optionalKey(Schema.Struct({
          with_member: Schema.optionalKey(Schema.Boolean),
          after: Schema.optionalKey(snowflake),
          limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100))),
        })),
      }),
      approval: null,
      permission: { channel: Flags.ReadMessageHistory },
      authorize: ({ threadId }, requester) => requireChannelPermission(requester, threadId, Flags.ReadMessageHistory),
      execute: ({ threadId, query }) => rest((api) => api.get(`/channels/${threadId}/thread-members`, {
        query: makeURLSearchParams(query),
      })),
    }),

    // Messages and Polls:
    discord_getMessage: discordTool({
      description: "Get a message by ID.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        messageId: snowflake,
      }),
      approval: null,
      permission: { channel: Flags.ReadMessageHistory },
      authorize: ({ channelId }, requester) => requireChannelPermission(requester, channelId, Flags.ReadMessageHistory),
      execute: ({ channelId, messageId }) => rest((api) => api.get(`/channels/${channelId}/messages/${messageId}`)),
    }),
    discord_searchGuildMessages: discordTool({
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
          has: Schema.optionalKey(Schema.Array(Schema.Literals(["image", "sound", "video", "file", "sticker", "embed", "link", "poll", "snapshot", "-image", "-sound", "-video", "-file", "-sticker", "-embed", "-link", "-poll", "-snapshot"]))),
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
      approval: null,
      permission: { channel: Flags.ReadMessageHistory },
      authorize: ({ query }, requester) => Effect.forEach(query.channel_id, (channelId) => requireChannelPermission(requester, channelId, Flags.ReadMessageHistory), { concurrency: "unbounded", discard: true }),
      execute: ({ guildId, query }) => rest((api) => api.get(`/guilds/${guildId}/messages/search`, {
        query: makeURLSearchParams(query),
      })),
    }),
    discord_sendRichMessage: discordTool({
      description: "Send a channel message with text, embeds, components, stickers, TTS, or files downloaded from URLs.",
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
      approval: ({ channelId, body }) => `Envoyer un message dans <#${channelId}>${body.embeds === undefined ? "" : ` avec ${String(body.embeds.length)} embed(s)`}${body.files === undefined ? "" : ` et les fichiers ${body.files.map(({ name }) => `\`${name}\``).join(", ")}`}.${quote(body.content)}`,
      permission: { channel: Flags.SendMessages },
      authorize: ({ channelId, body }, requester) => {
        // Require the permissions of the message parts that are actually sent:
        const partsPermission = (body.embeds === undefined ? 0n : Flags.EmbedLinks)
          | (body.files === undefined ? 0n : Flags.AttachFiles)
          | (body.tts === true ? Flags.SendTTSMessages : 0n)
          | (body.sticker_ids === undefined ? 0n : Flags.UseExternalStickers);
        return requireChannelPermission(requester, channelId, Flags.SendMessages | partsPermission);
      },
      execute: ({ channelId, body: { files, ...body } }) => Effect.gen(function* () {
        // Download public files, pair them with their attachment IDs and restrict mention parsing:
        const resolvedFiles = files === undefined ? undefined : yield* Effect.forEach(files, ({ url, name }) => downloadPublicFile(url, maxDownloadBytes).pipe(
          Effect.map(({ data, contentType }) => ({ name, data, contentType })),
        ), { concurrency: "unbounded" });
        const allowedMentions = yield* allowedMentionsIn(channelId);
        return yield* tryDiscord(() => client.rest.post(Routes.channelMessages(channelId), {
          body: { ...body, attachments: files?.map(({ name }, index) => ({ id: index, filename: name })), allowed_mentions: allowedMentions },
          files: resolvedFiles,
        }));
      }),
    }),
    discord_editRichMessage: discordTool({
      description: "Edit a message sent by the bot: its text, embeds, components or retained attachments.",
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
      approval: ({ channelId, messageId, body: { content, ...otherFields } }, requester) => `Modifier ${messageLink(requester.guild.id, channelId, messageId)} du bot :${changeList([
        content === undefined ? null : content === null || content === "" ? "Retirer le texte" : `Remplacer le texte par :${quote(content)}`,
        otherChanges(otherFields),
      ])}`,
      permission: { channel: Flags.SendMessages | Flags.ManageMessages },
      authorize: ({ channelId, body }, requester) => requireChannelPermission(requester, channelId, Flags.SendMessages | Flags.ManageMessages | (body.embeds === undefined ? 0n : Flags.EmbedLinks)),
      // Restrict mention parsing when updating the message body:
      execute: ({ channelId, messageId, body }) => Effect.gen(function* () {
        const allowedMentions = yield* allowedMentionsIn(channelId);
        return yield* tryDiscord(() => client.rest.patch(Routes.channelMessage(channelId, messageId), {
          body: { ...body, allowed_mentions: allowedMentions },
        }));
      }),
    }),
    discord_forwardMessage: discordTool({
      description: "Forward an existing message to another channel.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        messageId: snowflake,
        toChannelId: snowflake,
        guildId: Schema.optionalKey(snowflake),
      }),
      approval: ({ channelId, messageId, toChannelId, guildId }, requester) => `Transférer ${messageLink(guildId ?? requester.guild.id, channelId, messageId)} dans <#${toChannelId}>.`,
      permission: { channel: Flags.ReadMessageHistory },
      authorize: ({ channelId, toChannelId }, requester) => Effect.gen(function* () {
        yield* requireChannelPermission(requester, channelId, Flags.ReadMessageHistory);
        yield* requireChannelPermission(requester, toChannelId, Flags.SendMessages);
      }),
      // Send a forward reference to the original message:
      execute: ({ channelId, messageId, toChannelId, guildId }) => tryDiscord(() => client.rest.post(Routes.channelMessages(toChannelId), {
        body: { message_reference: { type: 1, channel_id: channelId, message_id: messageId, guild_id: guildId }, allowed_mentions: { parse: [] } },
      })),
    }),
    discord_crosspostMessage: discordTool({
      description: "Publish an announcement message to following channels.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        messageId: snowflake,
      }),
      approval: ({ channelId, messageId }, requester) => `Publier ${messageLink(requester.guild.id, channelId, messageId)} dans les salons qui suivent <#${channelId}>.`,
      permission: { channel: Flags.SendMessages | Flags.ManageMessages },
      authorize: ({ channelId }, requester) => requireChannelPermission(requester, channelId, Flags.SendMessages | Flags.ManageMessages),
      execute: ({ channelId, messageId }) => rest((api) => api.post(`/channels/${channelId}/messages/${messageId}/crosspost`)),
    }),
    discord_bulkDeleteMessages: discordTool({
      description: "Delete 2–100 guild messages less than two weeks old.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        reason: Schema.optionalKey(auditReason),
        body: Schema.Struct({
          messages: Schema.Array(snowflake).check(Schema.isMinLength(2), Schema.isMaxLength(100)),
        }),
      }),
      approval: ({ channelId, reason, body }) => `Supprimer ${String(body.messages.length)} messages dans <#${channelId}>.${reasonLine(reason)}`,
      permission: { channel: Flags.ManageMessages },
      authorize: ({ channelId }, requester) => requireChannelPermission(requester, channelId, Flags.ManageMessages),
      execute: ({ channelId, reason, body }) => rest((api) => api.post(`/channels/${channelId}/messages/bulk-delete`, { reason, body })),
    }),
    discord_unpinMessage: discordTool({
      description: "Unpin a message.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        messageId: snowflake,
        reason: Schema.optionalKey(auditReason),
      }),
      approval: ({ channelId, messageId, reason }, requester) => `Désépingler ${messageLink(requester.guild.id, channelId, messageId)}.${reasonLine(reason)}`,
      permission: { channel: Flags.PinMessages },
      authorize: ({ channelId }, requester) => requireChannelPermission(requester, channelId, Flags.PinMessages),
      execute: ({ channelId, messageId, reason }) => rest((api) => api.delete(`/channels/${channelId}/messages/pins/${messageId}`, { reason })),
    }),
    discord_getReactionUsers: discordTool({
      description: "List users who reacted to a message with an emoji. discord_getMessage lists a message's reactions and their counts.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        messageId: snowflake,
        emoji: Schema.String.check(Schema.isMinLength(1)).annotate({ description: "Unicode emoji, name:id or custom emoji markup" }),
        after: Schema.optionalKey(snowflake),
        limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100))),
        type: Schema.optionalKey(Schema.Literals([0, 1]).annotate({ description: "0 normal, 1 super reaction" })),
      }),
      approval: null,
      permission: { channel: Flags.ReadMessageHistory },
      authorize: ({ channelId }, requester) => requireChannelPermission(requester, channelId, Flags.ReadMessageHistory),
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
    discord_removeReaction: discordTool({
      description: "Remove the bot's reaction or a specified user's reaction.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        messageId: snowflake,
        emoji: Schema.String.check(Schema.isMinLength(1)).annotate({ description: "Unicode emoji, name:id or custom emoji markup" }),
        userId: Schema.optionalKey(snowflake),
      }),
      approval: ({ channelId, messageId, emoji, userId }, requester) => `Retirer la réaction ${emoji} ${userId === undefined ? "du bot" : `de <@${userId}>`} sur ${messageLink(requester.guild.id, channelId, messageId)}.`,
      permission: { channel: Flags.ManageMessages },
      authorize: ({ channelId }, requester) => requireChannelPermission(requester, channelId, Flags.ManageMessages),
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
    discord_clearEmojiReactions: discordTool({
      description: "Remove all reactions with one emoji from a message.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        messageId: snowflake,
        emoji: Schema.String.check(Schema.isMinLength(1)).annotate({ description: "Unicode emoji, name:id or custom emoji markup" }),
      }),
      approval: ({ channelId, messageId, emoji }, requester) => `Retirer toutes les réactions ${emoji} de ${messageLink(requester.guild.id, channelId, messageId)}.`,
      permission: { channel: Flags.ManageMessages },
      authorize: ({ channelId }, requester) => requireChannelPermission(requester, channelId, Flags.ManageMessages),
      execute: ({ channelId, messageId, emoji }) => Effect.gen(function* () {
        // Resolve the emoji for the reaction route:
        const parsedEmoji = parseEmoji(emoji);
        if (parsedEmoji === null) return yield* new DiscordToolError({ message: "Invalid emoji" });
        const reaction = encodeURIComponent(parsedEmoji.id === undefined ? parsedEmoji.name : `${parsedEmoji.name}:${parsedEmoji.id}`);
        yield* tryDiscord(() => client.rest.delete(Routes.channelMessageReaction(channelId, messageId, reaction)));
        return {};
      }),
    }),
    discord_clearMessageReactions: discordTool({
      description: "Remove all reactions from a message.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        messageId: snowflake,
      }),
      approval: ({ channelId, messageId }, requester) => `Retirer toutes les réactions de ${messageLink(requester.guild.id, channelId, messageId)}.`,
      permission: { channel: Flags.ManageMessages },
      authorize: ({ channelId }, requester) => requireChannelPermission(requester, channelId, Flags.ManageMessages),
      execute: ({ channelId, messageId }) => rest((api) => api.delete(`/channels/${channelId}/messages/${messageId}/reactions`)),
    }),
    discord_endPoll: discordTool({
      description: "End a poll created by the bot.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        messageId: snowflake,
      }),
      approval: ({ channelId, messageId }, requester) => `Clôturer le sondage de ${messageLink(requester.guild.id, channelId, messageId)}.`,
      permission: { channel: Flags.ManageMessages },
      authorize: ({ channelId }, requester) => requireChannelPermission(requester, channelId, Flags.ManageMessages),
      execute: ({ channelId, messageId }) => rest((api) => api.post(`/channels/${channelId}/polls/${messageId}/expire`)),
    }),
    discord_getPollVoters: discordTool({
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
      approval: null,
      permission: { channel: Flags.ReadMessageHistory },
      authorize: ({ channelId }, requester) => requireChannelPermission(requester, channelId, Flags.ReadMessageHistory),
      execute: ({ channelId, messageId, answer, query }) => rest((api) => api.get(`/channels/${channelId}/polls/${messageId}/answers/${encodeURIComponent(answer)}`, {
        query: makeURLSearchParams(query),
      })),
    }),

    // Roles and Auto Mod:
    discord_editRole: discordTool({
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
      approval: ({ roleId, reason, body: { name, permissions, colors, hoist, mentionable, ...otherFields } }) => `Modifier le rôle <@&${roleId}> :${changeList([
        name === undefined ? null : `Renommer en « ${name} »`,
        permissions === undefined ? null : `Remplacer ses permissions par : ${permissionNames(permissions)}`,
        colors === undefined ? null : `Couleur : \`#${colors.primary_color.toString(16).padStart(6, "0")}\``,
        hoist === undefined ? null : hoist ? "Afficher ses membres séparément" : "Ne plus afficher ses membres séparément",
        mentionable === undefined ? null : mentionable ? "Permettre à tous de le mentionner" : "Ne plus permettre à tous de le mentionner",
        otherChanges(otherFields),
      ])}${reasonLine(reason)}`,
      permission: { guild: Flags.ManageRoles },
      authorize: ({ roleId, body }, requester) => Effect.gen(function* () {
        yield* requireRoleBelowRequester(requester, roleId);
        yield* requireHeldPermissions(requester, body.permissions);
      }),
      execute: ({ guildId, roleId, reason, body }) => rest((api) => api.patch(`/guilds/${guildId}/roles/${roleId}`, { reason, body })),
    }),
    discord_deleteRole: discordTool({
      description: "Delete a guild role.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        roleId: snowflake,
        reason: Schema.optionalKey(auditReason),
      }),
      approval: ({ roleId, reason }) => `Supprimer le rôle <@&${roleId}>.${reasonLine(reason)}`,
      permission: { guild: Flags.ManageRoles },
      authorize: ({ roleId }, requester) => requireRoleBelowRequester(requester, roleId),
      execute: ({ guildId, roleId, reason }) => rest((api) => api.delete(`/guilds/${guildId}/roles/${roleId}`, { reason })),
    }),
    discord_reorderRoles: discordTool({
      description: "Move one or more roles in the guild hierarchy. A higher position is higher in the hierarchy.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        reason: Schema.optionalKey(auditReason),
        body: Schema.Array(Schema.Struct({
          id: snowflake,
          position: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
        })).check(Schema.isMinLength(1)),
      }),
      approval: ({ reason, body }) => `Déplacer ${body.map(({ id, position }) => `<@&${id}> en position ${String(position)}`).join(", ")}.${reasonLine(reason)}`,
      permission: { guild: Flags.ManageRoles },
      authorize: ({ body }, requester) => Effect.gen(function* () {
        for (const role of body) yield* requireRoleBelowRequester(requester, role.id, role.position);
      }),
      execute: ({ guildId, reason, body }) => rest((api) => api.patch(`/guilds/${guildId}/roles`, { reason, body })),
    }),
    discord_getRoleMemberCounts: discordTool({
      description: "Get member counts by role in a guild.",
      inputSchema: Schema.Struct({ guildId: snowflake }),
      approval: null,
      permission: { guild: 0n },
      execute: ({ guildId }) => rest((api) => api.get(`/guilds/${guildId}/roles/member-counts`)),
    }),
    discord_listAutoModerationRules: discordTool({
      description: "List guild AutoMod rules.",
      inputSchema: Schema.Struct({ guildId: snowflake }),
      approval: null,
      permission: { guild: Flags.ManageGuild },
      execute: ({ guildId }) => rest((api) => api.get(`/guilds/${guildId}/auto-moderation/rules`)),
    }),
    discord_getAutoModerationRule: discordTool({
      description: "Get an AutoMod rule.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        ruleId: snowflake,
      }),
      approval: null,
      permission: { guild: Flags.ManageGuild },
      execute: ({ guildId, ruleId }) => rest((api) => api.get(`/guilds/${guildId}/auto-moderation/rules/${ruleId}`)),
    }),
    discord_createAutoModerationRule: discordTool({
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
      approval: ({ reason, body }) => `Créer la règle AutoMod « ${body.name} ».${reasonLine(reason)}`,
      permission: { guild: Flags.ManageGuild },
      execute: ({ guildId, reason, body }) => rest((api) => api.post(`/guilds/${guildId}/auto-moderation/rules`, { reason, body })),
    }),
    discord_editAutoModerationRule: discordTool({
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
      approval: ({ ruleId, reason, body: { name, enabled, exempt_roles: exemptRoles, exempt_channels: exemptChannels, ...otherFields } }) => `Modifier la règle AutoMod \`${ruleId}\` :${changeList([
        name === undefined ? null : `Renommer en « ${name} »`,
        enabled === undefined ? null : enabled ? "Activer la règle" : "Désactiver la règle",
        exemptRoles === undefined ? null : `Rôles exemptés : ${exemptRoles.length === 0 ? "aucun" : mentionList(exemptRoles, "@&")}`,
        exemptChannels === undefined ? null : `Salons exemptés : ${exemptChannels.length === 0 ? "aucun" : mentionList(exemptChannels, "#")}`,
        otherChanges(otherFields),
      ])}${reasonLine(reason)}`,
      permission: { guild: Flags.ManageGuild },
      execute: ({ guildId, ruleId, reason, body }) => rest((api) => api.patch(`/guilds/${guildId}/auto-moderation/rules/${ruleId}`, { reason, body })),
    }),
    discord_deleteAutoModerationRule: discordTool({
      description: "Delete an AutoMod rule.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        ruleId: snowflake,
        reason: Schema.optionalKey(auditReason),
      }),
      approval: ({ ruleId, reason }) => `Supprimer la règle AutoMod \`${ruleId}\`.${reasonLine(reason)}`,
      permission: { guild: Flags.ManageGuild },
      execute: ({ guildId, ruleId, reason }) => rest((api) => api.delete(`/guilds/${guildId}/auto-moderation/rules/${ruleId}`, { reason })),
    }),

    // Invites and Webhooks:
    discord_getInvite: discordTool({
      description: "Get an invite by code.",
      inputSchema: Schema.Struct({
        code: Schema.String.check(Schema.isMinLength(1), Schema.isPattern(/^[\w-]+$/u)),
        query: Schema.optionalKey(Schema.Struct({
          with_counts: Schema.optionalKey(Schema.Boolean),
          with_expiration: Schema.optionalKey(Schema.Boolean),
          guild_scheduled_event_id: Schema.optionalKey(snowflake),
        })),
      }),
      approval: null,
      permission: { guild: 0n },
      authorize: ({ code }, requester) => requireInviteChannelPermission(requester, code, 0n),
      execute: ({ code, query }) => rest((api) => api.get(`/invites/${encodeURIComponent(code)}`, {
        query: makeURLSearchParams(query),
      })),
    }),
    discord_getChannelInvites: discordTool({
      description: "List channel invites.",
      inputSchema: Schema.Struct({ channelId: snowflake }),
      approval: null,
      permission: { channel: Flags.ManageChannels },
      authorize: ({ channelId }, requester) => requireChannelPermission(requester, channelId, Flags.ManageChannels),
      execute: ({ channelId }) => rest((api) => api.get(`/channels/${channelId}/invites`)),
    }),
    discord_getGuildInvites: discordTool({
      description: "List guild invites.",
      inputSchema: Schema.Struct({ guildId: snowflake }),
      approval: null,
      permission: { guild: Flags.ManageGuild },
      execute: ({ guildId }, { requester }) => Effect.gen(function* () {
        // Keep the invites of channels the requester manages:
        const invites = yield* tryDiscord(() => client.rest.get(Routes.guildInvites(guildId)) as Promise<RESTGetAPIGuildInvitesResult>);
        return invites.filter((invite) => canSeeChannel(requester, invite.channel?.id, Flags.ManageChannels));
      }),
    }),
    discord_deleteInvite: discordTool({
      description: "Revoke an invite.",
      inputSchema: Schema.Struct({
        code: Schema.String.check(Schema.isMinLength(1), Schema.isPattern(/^[\w-]+$/u)),
        reason: Schema.optionalKey(auditReason),
      }),
      approval: ({ code, reason }) => `Révoquer l'invitation \`${code}\`.${reasonLine(reason)}`,
      permission: { channel: Flags.ManageChannels },
      authorize: ({ code }, requester) => requireInviteChannelPermission(requester, code, Flags.ManageChannels),
      execute: ({ code, reason }) => rest((api) => api.delete(`/invites/${encodeURIComponent(code)}`, { reason })),
    }),
    discord_getGuildWebhooks: discordTool({
      description: "List guild webhooks.",
      inputSchema: Schema.Struct({ guildId: snowflake }),
      approval: null,
      permission: { guild: Flags.ManageWebhooks },
      execute: ({ guildId }, { requester }) => Effect.gen(function* () {
        // Keep the webhooks of channels where the requester manages webhooks:
        const guild = yield* tryDiscord(() => client.guilds.fetch(guildId));
        const webhooks = yield* tryDiscord(() => guild.fetchWebhooks());
        return webhooks.filter((webhook) => canSeeChannel(requester, webhook.channelId, Flags.ManageWebhooks)).map((webhook) => ({
          id: webhook.id,
          name: webhook.name,
          channelId: webhook.channelId,
          type: webhook.type,
          avatarUrl: webhook.avatarURL(),
        }));
      }),
    }),
    discord_getWebhook: discordTool({
      description: "Get webhook details.",
      inputSchema: Schema.Struct({ webhookId: snowflake }),
      approval: null,
      permission: { channel: Flags.ManageWebhooks },
      authorize: ({ webhookId }, requester) => requireWebhookPermission(requester, { webhookId }, Flags.ManageWebhooks),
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
    discord_editWebhook: discordTool({
      description: "Edit a webhook's name, avatar or channel.",
      inputSchema: Schema.Struct({
        webhookId: snowflake,
        body: Schema.Struct({
          name: Schema.optionalKey(Schema.String),
          avatar: Schema.optionalKey(Schema.NullOr(Schema.String).annotate({ description: "Image URL or data URI. Null removes the avatar" })),
          channel_id: Schema.optionalKey(snowflake),
        }),
        reason: Schema.optionalKey(auditReason),
      }),
      approval: ({ webhookId, reason, body: { name, avatar, channel_id: channelId } }) => `Modifier le webhook \`${webhookId}\` :${changeList([
        name === undefined ? null : `Renommer en « ${name} »`,
        avatar === undefined ? null : avatar === null ? "Retirer l'avatar" : "Remplacer l'avatar",
        channelId === undefined ? null : `Déplacer dans <#${channelId}>`,
      ])}${reasonLine(reason)}`,
      permission: { channel: Flags.ManageWebhooks },
      authorize: ({ webhookId, body }, requester) => Effect.gen(function* () {
        yield* requireWebhookPermission(requester, { webhookId }, Flags.ManageWebhooks);
        if (body.channel_id !== undefined) yield* requireChannelPermission(requester, body.channel_id, Flags.ManageWebhooks);
      }),
      execute: ({ webhookId, body, reason }) => Effect.gen(function* () {
        // Download an avatar URL through the public web policy, and pass data URIs as they are:
        const avatar = typeof body.avatar === "string" && !body.avatar.startsWith("data:") ? (yield* downloadPublicFile(body.avatar, maxDownloadBytes)).data : body.avatar;
        const webhook = yield* tryDiscord(() => client.fetchWebhook(webhookId));
        const editedWebhook = yield* tryDiscord(() => webhook.edit({ name: body.name, avatar, channel: body.channel_id, reason }));
        return {
          id: editedWebhook.id,
          name: editedWebhook.name,
          channelId: editedWebhook.channelId,
          type: editedWebhook.type,
          avatarUrl: editedWebhook.avatarURL(),
        };
      }),
    }),
    discord_deleteWebhook: discordTool({
      description: "Delete a webhook.",
      inputSchema: Schema.Struct({
        webhookId: snowflake,
        reason: Schema.optionalKey(auditReason),
      }),
      approval: ({ webhookId, reason }) => `Supprimer le webhook \`${webhookId}\`.${reasonLine(reason)}`,
      permission: { channel: Flags.ManageWebhooks },
      authorize: ({ webhookId }, requester) => requireWebhookPermission(requester, { webhookId }, Flags.ManageWebhooks),
      execute: ({ webhookId, reason }) => rest((api) => api.delete(`/webhooks/${webhookId}`, { reason })),
    }),
    discord_getWebhookMessage: discordTool({
      description: "Get a message sent by a webhook.",
      inputSchema: Schema.Struct({
        webhookId: snowflake,
        messageId: snowflake,
        threadId: Schema.optionalKey(snowflake),
      }),
      approval: null,
      permission: { channel: Flags.ManageWebhooks | Flags.ReadMessageHistory },
      authorize: ({ webhookId, threadId }, requester) => requireWebhookPermission(requester, { webhookId, threadId }, Flags.ManageWebhooks | Flags.ReadMessageHistory),
      execute: ({ webhookId, messageId, threadId }) => Effect.gen(function* () {
        // Fetch the message through its webhook, using the thread when supplied:
        const webhook = yield* tryDiscord(() => client.fetchWebhook(webhookId));
        const message = yield* tryDiscord(() => webhook.fetchMessage(messageId, { threadId }));
        return { id: message.id, content: message.content, channelId: message.channelId, createdAt: message.createdAt.toISOString() };
      }),
    }),
    discord_editWebhookMessage: discordTool({
      description: "Edit the text of a webhook message.",
      inputSchema: Schema.Struct({
        webhookId: snowflake,
        messageId: snowflake,
        threadId: Schema.optionalKey(snowflake),
        content: Schema.NullOr(Schema.String.check(Schema.isMaxLength(2000))),
      }),
      approval: ({ webhookId, messageId, content }) => content === null ? `Effacer le texte du message \`${messageId}\` du webhook \`${webhookId}\`.` : `Modifier le texte du message \`${messageId}\` du webhook \`${webhookId}\`.${quote(content)}`,
      permission: { channel: Flags.ManageWebhooks | Flags.SendMessages },
      authorize: ({ webhookId, threadId }, requester) => requireWebhookPermission(requester, { webhookId, threadId }, Flags.ManageWebhooks | Flags.SendMessages),
      execute: ({ webhookId, messageId, threadId, content }) => Effect.gen(function* () {
        // Edit through the original webhook and restrict mention parsing:
        const webhook = yield* tryDiscord(() => client.fetchWebhook(webhookId));
        const message = yield* tryDiscord(() => webhook.editMessage(messageId, { content, threadId, allowedMentions: getDiscordAllowedMentions(client.guilds.cache.get(webhook.guildId)) }));
        return { messageId: message.id };
      }),
    }),
    discord_deleteWebhookMessage: discordTool({
      description: "Delete a message sent by a webhook.",
      inputSchema: Schema.Struct({
        webhookId: snowflake,
        messageId: snowflake,
        threadId: Schema.optionalKey(snowflake),
      }),
      approval: ({ webhookId, messageId }) => `Supprimer le message \`${messageId}\` du webhook \`${webhookId}\`.`,
      permission: { channel: Flags.ManageWebhooks | Flags.ManageMessages },
      authorize: ({ webhookId, threadId }, requester) => requireWebhookPermission(requester, { webhookId, threadId }, Flags.ManageWebhooks | Flags.ManageMessages),
      execute: ({ webhookId, messageId, threadId }) => Effect.gen(function* () {
        // Delete through the original webhook, using the thread when supplied:
        const webhook = yield* tryDiscord(() => client.fetchWebhook(webhookId));
        yield* tryDiscord(() => webhook.deleteMessage(messageId, threadId));
        return {};
      }),
    }),

    // Expressions and events:
    discord_editEmoji: discordTool({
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
      approval: ({ emojiId, reason, body: { name, roles } }, requester) => `Modifier l'emoji ${requester.guild.emojis.cache.get(emojiId)?.toString() ?? `\`${emojiId}\``} :${changeList([
        name === undefined ? null : `Renommer en \`:${name}:\``,
        roles === undefined ? null : roles === null || roles.length === 0 ? "Le rendre utilisable par tous" : `Le réserver à ${mentionList(roles, "@&")}`,
      ])}${reasonLine(reason)}`,
      permission: { guild: Flags.ManageGuildExpressions },
      execute: ({ guildId, emojiId, reason, body }) => rest((api) => api.patch(`/guilds/${guildId}/emojis/${emojiId}`, { reason, body })),
    }),
    discord_deleteEmoji: discordTool({
      description: "Delete a custom guild emoji.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        emojiId: snowflake,
        reason: Schema.optionalKey(auditReason),
      }),
      approval: ({ emojiId, reason }, requester) => `Supprimer l'emoji ${requester.guild.emojis.cache.get(emojiId)?.toString() ?? `\`${emojiId}\``}.${reasonLine(reason)}`,
      permission: { guild: Flags.ManageGuildExpressions },
      execute: ({ guildId, emojiId, reason }) => rest((api) => api.delete(`/guilds/${guildId}/emojis/${emojiId}`, { reason })),
    }),
    discord_getSticker: discordTool({
      description: "Get a sticker by ID.",
      inputSchema: Schema.Struct({ stickerId: snowflake }),
      approval: null,
      permission: { guild: 0n },
      authorize: ({ stickerId }, requester) => Effect.gen(function* () {
        // Accept standard stickers and stickers of the requester's guild:
        const client = yield* DiscordClient;
        const sticker = yield* tryDiscord(() => client.fetchSticker(stickerId));
        if (sticker.guildId !== null && sticker.guildId !== requester.guild.id) return yield* denied();
      }),
      execute: ({ stickerId }) => rest((api) => api.get(`/stickers/${stickerId}`)),
    }),
    discord_getGuildStickers: discordTool({
      description: "List custom guild stickers.",
      inputSchema: Schema.Struct({ guildId: snowflake }),
      approval: null,
      permission: { guild: 0n },
      execute: ({ guildId }) => rest((api) => api.get(`/guilds/${guildId}/stickers`)),
    }),
    discord_getGuildSticker: discordTool({
      description: "Get a custom guild sticker.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        stickerId: snowflake,
      }),
      approval: null,
      permission: { guild: 0n },
      execute: ({ guildId, stickerId }) => rest((api) => api.get(`/guilds/${guildId}/stickers/${stickerId}`)),
    }),
    discord_createSticker: discordTool({
      description: "Create a guild sticker from a PNG, APNG, GIF or Lottie URL.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        url: httpUrl,
        name: Schema.String.check(Schema.isMinLength(2), Schema.isMaxLength(30)),
        tags: Schema.String.check(Schema.isMaxLength(200)),
        description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(100))),
        reason: Schema.optionalKey(auditReason),
      }),
      approval: ({ url, name, reason }) => `Créer le sticker « ${name} » à partir de ${url}.${reasonLine(reason)}`,
      permission: { guild: Flags.CreateGuildExpressions },
      execute: ({ guildId, url, name, tags, description, reason }) => Effect.gen(function* () {
        // Download the public sticker file and upload it to the target guild:
        const { data } = yield* downloadPublicFile(url, maxDownloadBytes);
        const guild = yield* tryDiscord(() => client.guilds.fetch(guildId));
        const sticker = yield* tryDiscord(() => guild.stickers.create({ file: data, name, tags, description, reason }));
        return { id: sticker.id, name: sticker.name, url: sticker.url };
      }),
    }),
    discord_editSticker: discordTool({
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
      approval: ({ stickerId, reason, body: { name, description, tags } }, requester) => `Modifier le sticker « ${requester.guild.stickers.cache.get(stickerId)?.name ?? stickerId} » :${changeList([
        name === undefined ? null : `Renommer en « ${name} »`,
        description === undefined ? null : description === null || description === "" ? "Retirer la description" : `Description : « ${description} »`,
        tags === undefined ? null : `Emoji associé : ${tags}`,
      ])}${reasonLine(reason)}`,
      permission: { guild: Flags.ManageGuildExpressions },
      execute: ({ guildId, stickerId, reason, body }) => rest((api) => api.patch(`/guilds/${guildId}/stickers/${stickerId}`, { reason, body })),
    }),
    discord_deleteSticker: discordTool({
      description: "Delete a custom guild sticker.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        stickerId: snowflake,
        reason: Schema.optionalKey(auditReason),
      }),
      approval: ({ stickerId, reason }, requester) => `Supprimer le sticker « ${requester.guild.stickers.cache.get(stickerId)?.name ?? stickerId} ».${reasonLine(reason)}`,
      permission: { guild: Flags.ManageGuildExpressions },
      execute: ({ guildId, stickerId, reason }) => rest((api) => api.delete(`/guilds/${guildId}/stickers/${stickerId}`, { reason })),
    }),
    discord_getGuildEvents: discordTool({
      description: "List scheduled guild events.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        query: Schema.optionalKey(Schema.Struct({ with_user_count: Schema.optionalKey(Schema.Boolean) })),
      }),
      approval: null,
      permission: { guild: 0n },
      execute: ({ guildId, query }, { requester }) => Effect.gen(function* () {
        // Keep external events and events in channels the requester sees:
        const events = yield* tryDiscord(() => client.rest.get(Routes.guildScheduledEvents(guildId), { query: makeURLSearchParams(query) }) as Promise<RESTGetAPIGuildScheduledEventsResult>);
        return events.filter((event) => event.channel_id === null || canSeeChannel(requester, event.channel_id));
      }),
    }),
    discord_getGuildEvent: discordTool({
      description: "Get a scheduled guild event.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        eventId: snowflake,
        query: Schema.optionalKey(Schema.Struct({ with_user_count: Schema.optionalKey(Schema.Boolean) })),
      }),
      approval: null,
      permission: { guild: 0n },
      authorize: ({ eventId }, requester) => requireEventVisible(requester, eventId),
      execute: ({ guildId, eventId, query }) => rest((api) => api.get(`/guilds/${guildId}/scheduled-events/${eventId}`, {
        query: makeURLSearchParams(query),
      })),
    }),
    discord_editGuildEvent: discordTool({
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
      approval: ({ eventId, reason, body: { name, description, scheduled_start_time: startTime, scheduled_end_time: endTime, channel_id: channelId, status, ...otherFields } }, requester) => `Modifier l'événement « ${requester.guild.scheduledEvents.cache.get(eventId)?.name ?? eventId} » :${changeList([
        name === undefined ? null : `Renommer en « ${name} »`,
        description === undefined ? null : description === null || description === "" ? "Retirer la description" : `Description : « ${description.slice(0, 200)} »`,
        startTime === undefined ? null : `Début : ${discordTime(startTime)}`,
        endTime === undefined ? null : endTime === null ? "Retirer l'heure de fin" : `Fin : ${discordTime(endTime)}`,
        channelId === undefined ? null : channelId === null ? "Retirer le salon" : `Salon : <#${channelId}>`,
        status === undefined ? null : ({ 1: "Repasser l'événement en planifié", 2: "Démarrer l'événement", 3: "Terminer l'événement", 4: "Annuler l'événement" })[status] ?? `Statut : ${String(status)}`,
        otherChanges(otherFields),
      ])}${reasonLine(reason)}`,
      permission: { guild: Flags.ManageEvents },
      authorize: ({ eventId, body }, requester) => requireEventManager(requester, eventId, body.channel_id),
      execute: ({ guildId, eventId, reason, body }) => rest((api) => api.patch(`/guilds/${guildId}/scheduled-events/${eventId}`, { reason, body })),
    }),
    discord_deleteGuildEvent: discordTool({
      description: "Delete a scheduled guild event.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        eventId: snowflake,
        reason: Schema.optionalKey(auditReason),
      }),
      approval: ({ eventId, reason }, requester) => `Supprimer l'événement « ${requester.guild.scheduledEvents.cache.get(eventId)?.name ?? eventId} ».${reasonLine(reason)}`,
      permission: { guild: Flags.ManageEvents },
      authorize: ({ eventId }, requester) => requireEventManager(requester, eventId, undefined),
      execute: ({ guildId, eventId, reason }) => rest((api) => api.delete(`/guilds/${guildId}/scheduled-events/${eventId}`, { reason })),
    }),
    discord_getGuildEventSubscribers: discordTool({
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
      approval: null,
      permission: { guild: 0n },
      authorize: ({ eventId }, requester) => requireEventVisible(requester, eventId),
      execute: ({ guildId, eventId, query }) => rest((api) => api.get(`/guilds/${guildId}/scheduled-events/${eventId}/users`, {
        query: makeURLSearchParams(query),
      })),
    }),

    // Guilds:

    discord_getGuildInfo: discordTool({
      description: "Get a guild summary.",
      inputSchema: Schema.Struct({ guildId: snowflake }),
      approval: null,
      permission: { guild: 0n },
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

    discord_getAuditLog: discordTool({
      description: "List recent guild audit log entries.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100)).annotate({ description: "Number of entries to fetch (default: 10)" })),
        // Action names form a single JSON Schema enum (numeric enum members become one anyOf branch each, which some providers limit):
        actionType: Schema.optionalKey(Schema.Literals(Object.keys(AuditLogEvent).filter((key) => Number.isNaN(Number(key))) as (keyof typeof AuditLogEvent)[])),
        userId: Schema.optionalKey(snowflake),
        before: Schema.optionalKey(snowflake),
        after: Schema.optionalKey(snowflake),
      }),
      approval: null,
      permission: { guild: Flags.ViewAuditLog },
      execute: ({ guildId, limit = 10, actionType, userId, before, after }) => Effect.gen(function* () {
        // Read the requested page of audit entries and report the actors and targets:
        const guild = yield* tryDiscord(() => client.guilds.fetch(guildId));

        const auditLogs = yield* tryDiscord(() => guild.fetchAuditLogs({ limit, type: actionType === undefined ? undefined : AuditLogEvent[actionType], user: userId, before, after }));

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

    discord_getChannels: discordTool({
      description: "List guild channels, optionally filtered by name.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        nameFilter: Schema.optionalKey(Schema.String.annotate({ description: "Filter channels by name (case-insensitive, spaces ignored)" })),
      }),
      approval: null,
      permission: { guild: 0n },
      execute: ({ guildId, nameFilter }, { requester }) => Effect.gen(function* () {
        // Read the guild channels the requester sees before applying the optional name filter:
        const guild = yield* tryDiscord(() => client.guilds.fetch(guildId));

        let channels = (yield* tryDiscord(() => guild.channels.fetch())).filter((channel) => channel !== null).filter((channel) => canSeeChannel(requester, channel.id)).map((channel) => ({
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

    discord_createChannel: discordTool({
      description: "Create a guild channel.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        name: Schema.String.annotate({ description: "The name for the new channel" }),
        type: Schema.Literals(["text", "voice", "category", "announcement", "stage", "forum", "media"]),
        categoryId: Schema.optionalKey(snowflake.annotate({ description: "Category ID to place the channel under" })),
      }),
      approval: ({ name, type, categoryId }) => `Créer le salon \`${type}\` « ${name} »${categoryId === undefined ? "" : ` dans la catégorie <#${categoryId}>`}.`,
      permission: { guild: Flags.ManageChannels },
      authorize: ({ categoryId }, requester) => Effect.gen(function* () {
        if (categoryId !== undefined) yield* requireChannelPermission(requester, categoryId, Flags.ManageChannels);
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

    discord_createThread: discordTool({
      description: "Create a thread, optionally from a message.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        name: Schema.String.annotate({ description: "The thread name" }),
        messageId: Schema.optionalKey(snowflake.annotate({ description: "Message ID to start the thread from" })),
        autoArchiveMinutes: Schema.optionalKey(Schema.Literals([ThreadAutoArchiveDuration.OneHour, ThreadAutoArchiveDuration.OneDay, ThreadAutoArchiveDuration.ThreeDays, ThreadAutoArchiveDuration.OneWeek]).annotate({ description: "Auto-archive duration in minutes: 60 (1 hour), 1440 (1 day), 4320 (3 days), 10080 (1 week). Default: 1 day" })),
      }),
      approval: ({ channelId, name, messageId }, requester) => `Créer le fil « ${name} » dans <#${channelId}>${messageId === undefined ? "" : ` à partir de ${messageLink(requester.guild.id, channelId, messageId)}`}.`,
      permission: { channel: Flags.CreatePublicThreads | Flags.ReadMessageHistory },
      authorize: ({ channelId }, requester) => requireChannelPermission(requester, channelId, Flags.CreatePublicThreads | Flags.ReadMessageHistory),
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

    discord_getMembers: discordTool({
      description: "Find guild members by name prefix, user ID or voice presence, or list them page by page sorted by user ID. Returns their voice and presence information.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        nameFilter: Schema.optionalKey(Schema.String.annotate({ description: "Filter members by username or display name prefix (a numeric value is treated as a user ID)" })),
        inVoice: Schema.optionalKey(Schema.Boolean.annotate({ description: "Only return members currently in a voice channel (ignored when nameFilter is provided)" })),
        limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(1000)).annotate({ description: "Maximum members when listing without filters. Default: 100" })),
        after: Schema.optionalKey(snowflake.annotate({ description: "When listing without filters, return members whose user ID is after this one (use the last ID of the previous page)" })),
      }),
      approval: null,
      permission: { guild: 0n },
      execute: ({ guildId, nameFilter, inVoice, limit = 100, after }, { requester }) => Effect.gen(function* () {
        const guild = yield* tryDiscord(() => client.guilds.fetch(guildId));

        // Select members by ID, name, presence in a voice channel the requester sees, or a page of the server list:
        const hasNameFilter = nameFilter !== undefined && nameFilter !== "";
        const memberById = hasNameFilter && (/^\d+$/u).test(nameFilter) ? yield* tryDiscord(() => guild.members.fetch(nameFilter)) : undefined;
        const membersInVoice = !hasNameFilter && inVoice === true ? guild.members.cache.filter((member) => canSeeChannel(requester, member.voice.channelId)) : undefined;
        const listMembers = hasNameFilter ? tryDiscord(() => guild.members.fetch({ query: nameFilter, limit: 100 })) : tryDiscord(() => guild.members.list({ limit, after }));
        const members = memberById === undefined ? [...(membersInVoice ?? (yield* listMembers)).values()] : [memberById];

        // Return the member details with their current presence, hiding voice channels the requester cannot see:
        return members.map((member) => {
          const voiceVisible = canSeeChannel(requester, member.voice.channelId);
          return {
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
            voiceChannelId: voiceVisible ? member.voice.channelId : null,
            voiceChannelName: voiceVisible ? member.voice.channel?.name ?? null : null,
          };
        });
      }),
    }),

    discord_getMemberInfo: discordTool({
      description: "Get a guild member's user profile, nickname, role IDs, computed guild permissions, timeout and voice state.",
      inputSchema: Schema.Struct({ guildId: snowflake, userId: snowflake }),
      approval: null,
      permission: { guild: 0n },
      execute: ({ guildId, userId }, { requester }) => Effect.gen(function* () {
        // Fetch the member and summarize their profile, roles, guild permissions and voice state:
        const guild = yield* tryDiscord(() => client.guilds.fetch(guildId));

        const member = yield* tryDiscord(() => guild.members.fetch({ user: userId, force: true }));
        const voiceVisible = canSeeChannel(requester, member.voice.channelId);

        return {
          userId: member.id,
          username: member.user.username,
          globalName: member.user.globalName,
          nickname: member.nickname,
          displayName: member.displayName,
          avatarUrl: member.displayAvatarURL({ size: 1024, extension: "png" }),
          isBot: member.user.bot,
          accountCreatedAt: member.user.createdAt.toISOString(),
          joinedAt: member.joinedAt?.toISOString() ?? null,
          timedOutUntil: member.isCommunicationDisabled() ? member.communicationDisabledUntil.toISOString() : null,
          roleIds: [...member.roles.cache.keys()].filter((roleId) => roleId !== guild.id),
          status: member.presence?.status ?? "offline",
          isAdmin: member.permissions.has("Administrator"),
          permissions: member.permissions.toArray(),
          voiceChannelId: voiceVisible ? member.voice.channelId : null,
          voiceChannelName: voiceVisible ? member.voice.channel?.name ?? null : null,
        };
      }),
    }),

    discord_renameMember: discordTool({
      description: "Set or clear a guild nickname.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        userId: snowflake,
        nickname: Schema.NullOr(Schema.String.check(Schema.isMaxLength(32))).annotate({ description: "Null clears the nickname" }),
      }),
      approval: ({ userId, nickname }) => nickname === null ? `Retirer le pseudo de <@${userId}>.` : `Renommer <@${userId}> en « ${nickname} ».`,
      permission: { guild: Flags.ManageNicknames },
      authorize: ({ userId }, requester) => requireMemberBelowRequester(requester, userId),
      execute: ({ guildId, userId, nickname }) => Effect.gen(function* () {
        // Resolve the member and retain the old nickname for the result:
        const guild = yield* tryDiscord(() => client.guilds.fetch(guildId));

        const member = yield* tryDiscord(() => guild.members.fetch(userId));
        const oldNickname = member.nickname;
        yield* tryDiscord(() => member.setNickname(nickname));

        return {
          userId: member.id,
          oldNickname,
          newNickname: nickname,
        };
      }),
    }),

    discord_timeoutMember: discordTool({
      description: "Time out a guild member for up to 28 days.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        userId: snowflake,
        durationMinutes: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(40_320)).annotate({ description: "Timeout duration in minutes, 1 to 40320 (28 days). Default: 10" })),
        reason: Schema.optionalKey(auditReason.annotate({ description: "Reason shown in the audit log" })),
      }),
      approval: ({ userId, durationMinutes = 10, reason }) => `Exclure temporairement <@${userId}> pendant ${formatSeconds(durationMinutes * 60)}.${reasonLine(reason)}`,
      permission: { guild: Flags.ModerateMembers },
      authorize: ({ userId }, requester) => requireMemberBelowRequester(requester, userId),
      execute: ({ guildId, userId, durationMinutes = 10, reason }) => Effect.gen(function* () {
        // Apply the timeout and report its effective end time:
        const guild = yield* tryDiscord(() => client.guilds.fetch(guildId));

        const member = yield* tryDiscord(() => guild.members.fetch(userId));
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

    discord_getRoles: discordTool({
      description: "List the roles of a guild with their permissions, optionally filtered by name.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        nameFilter: Schema.optionalKey(Schema.String.annotate({ description: "Filter roles by name (case-insensitive, spaces ignored)" })),
      }),
      approval: null,
      permission: { guild: 0n },
      execute: ({ guildId, nameFilter }) => Effect.gen(function* () {
        // Read all guild roles before applying the optional name filter:
        const guild = yield* tryDiscord(() => client.guilds.fetch(guildId));

        let roles = (yield* tryDiscord(() => guild.roles.fetch())).map((role) => ({
          id: role.id,
          name: role.name,
          color: role.hexColor,
          position: role.position,
          hoist: role.hoist,
          mentionable: role.mentionable,
          managed: role.managed,
          permissions: role.permissions.toArray(),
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

    discord_createRole: discordTool({
      description: "Create a role in a guild.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        name: Schema.String.annotate({ description: "The name for the new role" }),
        color: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^#[0-9a-fA-F]{6}$/u)).annotate({ description: "Hex color code (e.g. #5865F2)" })),
      }),
      approval: ({ name, color }) => `Créer le rôle « ${name} »${color === undefined ? "" : ` de couleur \`${color}\``}.`,
      permission: { guild: Flags.ManageRoles },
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

    discord_updateMemberRoles: discordTool({
      description: "Add and/or remove roles of a guild member in one change. Other roles are kept.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        userId: snowflake,
        addRoleIds: Schema.optionalKey(Schema.Array(snowflake).annotate({ description: "Role IDs to add" })),
        removeRoleIds: Schema.optionalKey(Schema.Array(snowflake).annotate({ description: "Role IDs to remove" })),
        reason: Schema.optionalKey(auditReason),
      }),
      approval: ({ userId, addRoleIds, removeRoleIds, reason }) => `Modifier les rôles de <@${userId}>.${addRoleIds === undefined || addRoleIds.length === 0 ? "" : `\nAjoutés : ${mentionList(addRoleIds, "@&")}`}${removeRoleIds === undefined || removeRoleIds.length === 0 ? "" : `\nRetirés : ${mentionList(removeRoleIds, "@&")}`}${reasonLine(reason)}`,
      permission: { guild: Flags.ManageRoles },
      authorize: ({ userId, addRoleIds = [], removeRoleIds = [] }, requester) => Effect.gen(function* () {
        yield* requireMemberBelowRequester(requester, userId);
        for (const roleId of new Set([...addRoleIds, ...removeRoleIds])) yield* requireRoleBelowRequester(requester, roleId);
      }),
      execute: ({ guildId, userId, addRoleIds = [], removeRoleIds = [], reason }) => Effect.gen(function* () {
        if (addRoleIds.length === 0 && removeRoleIds.length === 0) return yield* new DiscordToolError({ message: "Provide addRoleIds or removeRoleIds" });

        // Apply both lists to the member's current roles with a single update:
        const guild = yield* tryDiscord(() => client.guilds.fetch(guildId));
        const member = yield* tryDiscord(() => guild.members.fetch({ user: userId, force: true }));
        const roleIds = new Set([...member.roles.cache.keys()].filter((roleId) => roleId !== guild.id));
        for (const roleId of removeRoleIds) roleIds.delete(roleId);
        for (const roleId of addRoleIds) roleIds.add(roleId);
        const updatedMember = yield* tryDiscord(() => member.roles.set([...roleIds], reason));

        return {
          memberName: updatedMember.displayName,
          roleIds: [...updatedMember.roles.cache.keys()].filter((roleId) => roleId !== guild.id),
        };
      }),
    }),

    // Messages:

    discord_getChannelMessages: discordTool({
      description: "List channel messages, newest first.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100)).annotate({ description: "Default: 10" })),
        before: Schema.optionalKey(snowflake.annotate({ description: "Message ID before which to fetch" })),
        after: Schema.optionalKey(snowflake.annotate({ description: "Message ID after which to fetch" })),
        around: Schema.optionalKey(snowflake.annotate({ description: "Message ID around which to fetch" })),
      }),
      approval: null,
      permission: { channel: Flags.ReadMessageHistory },
      authorize: ({ channelId }, requester) => requireChannelPermission(requester, channelId, Flags.ReadMessageHistory),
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
          embeds: summarizeDiscordEmbeds(message.embeds),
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

    discord_sendMessage: discordTool({
      description: "Send a channel message with Discord Markdown. Long text is split automatically, preserving links and inline code that fit in one message.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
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
      approval: null,
      permission: { guild: 0n },
      authorize: ({ channelId }, requester) => requireChannelPermission(requester, channelId, Flags.SendMessages),
      execute: ({ channelId, content, attachments = [] }) => Effect.gen(function* () {
        // Resolve the requested files and split outgoing text:
        if (content === undefined && attachments.length === 0) return yield* new DiscordToolError({ message: "Reply requires text or an attachment" });
        const files = yield* readReplyFiles(attachments);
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
            allowedMentions: getDiscordAllowedMentions("guild" in channel ? channel.guild : null),
          }));
          messageIds.push(message.id);
        }

        return { messageIds };
      }),
    }),

    discord_addReaction: discordTool({
      description: "React with a Unicode or custom emoji.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        messageId: snowflake,
        emoji: Schema.String.annotate({ description: "The emoji to react with (Unicode or custom emoji identifier)" }),
      }),
      approval: ({ channelId, messageId, emoji }, requester) => `Réagir avec ${emoji} à ${messageLink(requester.guild.id, channelId, messageId)}.`,
      permission: { channel: Flags.AddReactions | Flags.ReadMessageHistory },
      authorize: ({ channelId }, requester) => requireChannelPermission(requester, channelId, Flags.AddReactions | Flags.ReadMessageHistory),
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

    discord_createPoll: discordTool({
      description: "Create a poll in a channel.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        question: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)),
        answers: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(55))).check(Schema.isMinLength(2), Schema.isMaxLength(10)),
        duration: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(168)).annotate({ description: "Poll duration in hours, 1 to 168 (default: 24)" })),
        allowMultiselect: Schema.optionalKey(Schema.Boolean.annotate({ description: "Allow multiple selections (default: false)" })),
      }),
      approval: ({ channelId, question, answers, duration = 24, allowMultiselect = false }) => `Créer un sondage de ${String(duration)} h dans <#${channelId}>${allowMultiselect ? ", à choix multiples" : ""} : « ${question} »\n${answers.map((answer) => `- ${answer}`).join("\n")}`,
      permission: { channel: Flags.SendMessages | Flags.SendPolls },
      authorize: ({ channelId }, requester) => requireChannelPermission(requester, channelId, Flags.SendMessages | Flags.SendPolls),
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

    discord_deleteMessage: discordTool({
      description: "Delete a message.",
      inputSchema: Schema.Struct({ channelId: snowflake, messageId: snowflake }),
      approval: ({ channelId, messageId }, requester) => `Supprimer ${messageLink(requester.guild.id, channelId, messageId)}.`,
      permission: { channel: Flags.ManageMessages },
      authorize: ({ channelId }, requester) => requireChannelPermission(requester, channelId, Flags.ManageMessages),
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

    discord_sendReply: discordTool({
      description: "Reply to a message with Discord Markdown. Long text is split automatically, preserving links and inline code that fit in one message.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        messageId: snowflake,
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
      approval: null,
      permission: { guild: 0n },
      execute: ({ channelId, messageId, content, attachments = [] }) => Effect.gen(function* () {
        // Resolve the requested files and split outgoing text:
        if (content === undefined && attachments.length === 0) return yield* new DiscordToolError({ message: "Reply requires text or an attachment" });
        const files = yield* readReplyFiles(attachments);
        const chunks = content === undefined ? [undefined] : splitDiscordMessage(sanitizeDiscordMessage(content), { prefixContinuations: true });

        // Resolve a channel that can receive the reply:
        const channel = yield* tryDiscord(() => client.channels.fetch(channelId));
        if (channel === null) return yield* new DiscordToolError({ message: "Channel not found" });
        if (!channel.isSendable()) return yield* new DiscordToolError({ message: "Channel does not support sending messages" });

        // Send chunks in order, reply only with the first one and attach files to the final chunk:
        const messageIds: string[] = [];

        for (const [index, chunk] of chunks.entries()) {
          const message = yield* tryDiscord(() => channel.send({
            content: chunk,
            files: files.length > 0 && index === chunks.length - 1 ? files : undefined,
            flags: MessageFlags.SuppressEmbeds,
            allowedMentions: { ...getDiscordAllowedMentions("guild" in channel ? channel.guild : null), repliedUser: true },
            reply: index === 0 ? { messageReference: messageId } : undefined,
          }));
          messageIds.push(message.id);
        }

        return { messageIds };
      }),
    }),

    discord_pinMessage: discordTool({
      description: "Pin a message in its channel.",
      inputSchema: Schema.Struct({ channelId: snowflake, messageId: snowflake }),
      approval: ({ channelId, messageId }, requester) => `Épingler ${messageLink(requester.guild.id, channelId, messageId)}.`,
      permission: { channel: Flags.PinMessages },
      authorize: ({ channelId }, requester) => requireChannelPermission(requester, channelId, Flags.PinMessages),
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

    discord_getPinnedMessages: discordTool({
      description: "Get the pinned messages of a channel.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        before: Schema.optionalKey(isoDateTime),
        limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(50))),
      }),
      approval: null,
      permission: { channel: Flags.ReadMessageHistory },
      authorize: ({ channelId }, requester) => requireChannelPermission(requester, channelId, Flags.ReadMessageHistory),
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

    discord_getMemberVoiceState: discordTool({
      description: "Get a member's voice state.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        userId: snowflake,
      }),
      approval: null,
      permission: { channel: 0n },
      authorize: ({ userId }, requester) => requireMemberVoicePermission(requester, userId, 0n),
      execute: ({ guildId, userId }) => rest((api) => api.get(`/guilds/${guildId}/voice-states/${userId}`)),
    }),

    discord_setVoiceChannelStatus: discordTool({
      description: "Set or clear a voice channel status.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        reason: Schema.optionalKey(auditReason),
        body: Schema.Struct({ status: Schema.NullOr(Schema.String.check(Schema.isMaxLength(500))) }),
      }),
      approval: ({ channelId, reason, body }) => (body.status === null || body.status === "" ? `Effacer le statut de <#${channelId}>.` : `Définir le statut de <#${channelId}> : « ${body.status} ».`) + reasonLine(reason),
      permission: { channel: Flags.SetVoiceChannelStatus },
      authorize: ({ channelId }, requester) => {
        // Require Manage Channels outside the requester's own voice channel:
        const permission = Flags.SetVoiceChannelStatus | (requester.voice.channelId === channelId ? 0n : Flags.ManageChannels);
        return requireChannelPermission(requester, channelId, permission);
      },
      execute: ({ channelId, reason, body }) => rest((api) => api.put(`/channels/${channelId}/voice-status`, { reason, body })),
    }),

    discord_getGuildSoundboardSounds: discordTool({
      description: "List guild soundboard sounds.",
      inputSchema: Schema.Struct({ guildId: snowflake }),
      approval: null,
      permission: { guild: 0n },
      execute: ({ guildId }) => rest((api) => api.get(`/guilds/${guildId}/soundboard-sounds`)),
    }),

    discord_getGuildSoundboardSound: discordTool({
      description: "Get a guild soundboard sound.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        soundId: snowflake,
      }),
      approval: null,
      permission: { guild: 0n },
      execute: ({ guildId, soundId }) => rest((api) => api.get(`/guilds/${guildId}/soundboard-sounds/${soundId}`)),
    }),

    discord_disconnectMember: discordTool({
      description: "Disconnect a member from voice.",
      inputSchema: Schema.Struct({ guildId: snowflake, userId: snowflake }),
      approval: ({ userId }) => `Déconnecter <@${userId}> du salon vocal.`,
      permission: { channel: Flags.MoveMembers },
      authorize: ({ userId }, requester) => Effect.gen(function* () {
        yield* requireMemberVoicePermission(requester, userId, Flags.MoveMembers);
        yield* requireMemberBelowRequester(requester, userId);
      }),
      execute: ({ guildId, userId }) => Effect.gen(function* () {
        // Require a connected member before disconnecting them:
        const guild = yield* tryDiscord(() => client.guilds.fetch(guildId));

        const member = yield* tryDiscord(() => guild.members.fetch(userId));
        if (member.voice.channelId === null) {
          return yield* new DiscordToolError({ message: "Member is not in a voice channel" });
        }

        yield* tryDiscord(() => member.voice.disconnect());

        return { memberName: member.displayName };
      }),
    }),

    discord_setMemberMute: discordTool({
      description: "Server-mute or unmute a member in voice.",
      inputSchema: Schema.Struct({ guildId: snowflake, userId: snowflake, muted: Schema.Boolean }),
      approval: ({ userId, muted }) => muted ? `Rendre <@${userId}> muet en vocal.` : `Rétablir le micro de <@${userId}> en vocal.`,
      permission: { channel: Flags.MuteMembers },
      authorize: ({ userId }, requester) => Effect.gen(function* () {
        yield* requireMemberVoicePermission(requester, userId, Flags.MuteMembers);
        yield* requireMemberBelowRequester(requester, userId);
      }),
      execute: ({ guildId, userId, muted }) => Effect.gen(function* () {
        // Require a connected member before changing their server mute:
        const guild = yield* tryDiscord(() => client.guilds.fetch(guildId));

        const member = yield* tryDiscord(() => guild.members.fetch(userId));
        if (member.voice.channelId === null) {
          return yield* new DiscordToolError({ message: "Member is not in a voice channel" });
        }

        yield* tryDiscord(() => member.voice.setMute(muted));

        return { memberName: member.displayName };
      }),
    }),

    discord_undeafenMember: discordTool({
      description: "Remove a server deafen.",
      inputSchema: Schema.Struct({ guildId: snowflake, userId: snowflake }),
      approval: ({ userId }) => `Rétablir le son de <@${userId}> en vocal.`,
      permission: { channel: Flags.DeafenMembers },
      authorize: ({ userId }, requester) => Effect.gen(function* () {
        yield* requireMemberVoicePermission(requester, userId, Flags.DeafenMembers);
        yield* requireMemberBelowRequester(requester, userId);
      }),
      execute: ({ guildId, userId }) => Effect.gen(function* () {
        // Require a connected member before undeafening them:
        const guild = yield* tryDiscord(() => client.guilds.fetch(guildId));

        const member = yield* tryDiscord(() => guild.members.fetch(userId));
        if (member.voice.channelId === null) {
          return yield* new DiscordToolError({ message: "Member is not in a voice channel" });
        }

        yield* tryDiscord(() => member.voice.setDeaf(false));

        return { memberName: member.displayName };
      }),
    }),

    discord_startVoiceActivity: discordTool({
      description: "Create a voice invite for an embedded activity.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        channelId: snowflake,
        activity: Schema.optionalKey(Schema.Literals(["watch-together", "poker-night", "betrayal-io", "fishington-io", "chess-in-the-park", "checkers-in-the-park", "blazing-v8", "letter-tiles", "words-party", "spellcast", "sketch-heads", "putt-party"]).annotate({ description: "Activity to launch" })),
        applicationId: Schema.optionalKey(snowflake.annotate({ description: "Raw Discord application ID of an activity, for activities not in the list (overrides activity)" })),
      }),
      approval: ({ channelId, activity, applicationId }) => `Lancer l'activité \`${applicationId ?? activity ?? "par défaut"}\` dans <#${channelId}>.`,
      permission: { channel: Flags.Connect | Flags.CreateInstantInvite | Flags.UseEmbeddedActivities },
      authorize: ({ channelId }, requester) => requireChannelPermission(requester, channelId, Flags.Connect | Flags.CreateInstantInvite | Flags.UseEmbeddedActivities),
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

    discord_moveAllMembers: discordTool({
      description: "Move all members between voice channels.",
      inputSchema: Schema.Struct({ guildId: snowflake, fromChannelId: snowflake, toChannelId: snowflake }),
      approval: ({ fromChannelId, toChannelId }) => `Déplacer tous les membres de <#${fromChannelId}> vers <#${toChannelId}>.`,
      permission: { channel: Flags.MoveMembers },
      authorize: ({ fromChannelId, toChannelId }, requester) => Effect.gen(function* () {
        // Require both voice channels and the hierarchy over every moved member:
        const source = yield* requireChannelPermission(requester, fromChannelId, Flags.MoveMembers);
        const destination = yield* requireChannelPermission(requester, toChannelId, Flags.MoveMembers | Flags.Connect);
        if (!source.isVoiceBased() || !destination.isVoiceBased()) return yield* denied();
        const movedMemberIds = [...source.members.keys()].filter((memberId) => memberId !== requester.id);
        yield* Effect.forEach(movedMemberIds, (memberId) => requireMemberBelowRequester(requester, memberId), { concurrency: "unbounded", discard: true });
      }),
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

    discord_createInvite: discordTool({
      description: "Create an invite link for a channel.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        maxAge: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(604_800)).annotate({ description: "Invite lifetime in seconds, 0 for never expires (default: 86400 = 24h)" })),
        maxUses: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(100)).annotate({ description: "Maximum number of uses, 0 for unlimited (default: 0)" })),
        temporary: Schema.optionalKey(Schema.Boolean),
        unique: Schema.optionalKey(Schema.Boolean),
        reason: Schema.optionalKey(auditReason),
      }),
      approval: ({ channelId, maxAge, maxUses, temporary, reason }) => `Créer une invitation pour <#${channelId}>${maxAge === undefined ? "" : maxAge === 0 ? ", sans expiration" : `, valable ${formatSeconds(maxAge)}`}${maxUses === undefined || maxUses === 0 ? "" : `, limitée à ${String(maxUses)} utilisation(s)`}${temporary === true ? ", avec adhésion temporaire" : ""}.${reasonLine(reason)}`,
      permission: { channel: Flags.CreateInstantInvite },
      authorize: ({ channelId }, requester) => requireChannelPermission(requester, channelId, Flags.CreateInstantInvite),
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

    discord_getWebhooks: discordTool({
      description: "List the webhooks of a channel.",
      inputSchema: Schema.Struct({ channelId: snowflake }),
      approval: null,
      permission: { channel: Flags.ManageWebhooks },
      authorize: ({ channelId }, requester) => requireChannelPermission(requester, channelId, Flags.ManageWebhooks),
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

    discord_createWebhook: discordTool({
      description: "Create a channel webhook.",
      inputSchema: Schema.Struct({
        channelId: snowflake,
        name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
        avatarUrl: Schema.optionalKey(httpUrl),
      }),
      approval: ({ channelId, name }) => `Créer le webhook « ${name} » dans <#${channelId}>.`,
      permission: { channel: Flags.ManageWebhooks },
      authorize: ({ channelId }, requester) => requireChannelPermission(requester, channelId, Flags.ManageWebhooks),
      execute: ({ channelId, name, avatarUrl }) => Effect.gen(function* () {
        // Resolve a channel that supports webhooks:
        const channel = yield* tryDiscord(() => client.channels.fetch(channelId));
        if (channel === null) return yield* new DiscordToolError({ message: "Channel not found" });
        if (!("createWebhook" in channel)) {
          return yield* new DiscordToolError({ message: "This channel type does not support webhooks" });
        }

        // Download the optional public avatar before creating the webhook:
        const avatar = avatarUrl === undefined ? undefined : (yield* downloadPublicFile(avatarUrl, maxDownloadBytes)).data;
        const webhook = yield* tryDiscord(() => channel.createWebhook({ name, avatar }));

        return {
          id: webhook.id,
          name: webhook.name,
        };
      }),
    }),

    discord_sendWebhookMessage: discordTool({
      description: "Send a message through a Discord webhook.",
      inputSchema: Schema.Struct({
        webhookId: snowflake,
        content: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2000)),
        username: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80))),
        avatarUrl: Schema.optionalKey(httpUrl),
        threadId: Schema.optionalKey(snowflake),
        threadName: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)).annotate({ description: "Create a post in a forum or media channel" })),
        appliedTags: Schema.optionalKey(Schema.Array(snowflake).check(Schema.isMaxLength(5))),
      }),
      approval: ({ webhookId, content, username, threadId, threadName }) => `Envoyer un message avec le webhook \`${webhookId}\`${username === undefined ? "" : ` sous le nom « ${username} »`}${threadId === undefined ? "" : ` dans <#${threadId}>`}${threadName === undefined ? "" : ` en créant le post « ${threadName} »`}.${quote(content)}`,
      permission: { channel: Flags.ManageWebhooks | Flags.SendMessages },
      authorize: ({ webhookId, threadId }, requester) => requireWebhookPermission(requester, { webhookId, threadId }, Flags.ManageWebhooks | Flags.SendMessages),
      execute: ({ webhookId, content, username, avatarUrl, threadId, threadName, appliedTags }) => Effect.gen(function* () {
        // Resolve the webhook and post to the selected thread when supplied:
        const webhook = yield* tryDiscord(() => client.fetchWebhook(webhookId));
        const message = yield* tryDiscord(() => webhook.send({
          content: sanitizeDiscordMessage(content),
          username,
          avatarURL: avatarUrl,
          threadId,
          threadName,
          appliedTags,
          allowedMentions: getDiscordAllowedMentions(client.guilds.cache.get(webhook.guildId)),
        }));
        return { messageId: message.id };
      }),
    }),

    // Emojis:

    discord_getGuildEmojis: discordTool({
      description: "List custom guild emojis.",
      inputSchema: Schema.Struct({ guildId: snowflake }),
      approval: null,
      permission: { guild: 0n },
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

    discord_createEmoji: discordTool({
      description: "Create a custom guild emoji from an image URL.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        name: Schema.String.check(Schema.isPattern(/^[a-z0-9_]{2,32}$/u)).annotate({ description: "Emoji name (2-32 characters: letters, numbers, underscores)" }),
        imageUrl: httpUrl.annotate({ description: "Image URL for the emoji (max 256 KB)" }),
      }),
      approval: ({ name, imageUrl }) => `Créer l'emoji \`:${name}:\` à partir de ${imageUrl}.`,
      permission: { guild: Flags.CreateGuildExpressions },
      execute: ({ guildId, name, imageUrl }) => Effect.gen(function* () {
        // Download the public image and upload it as a custom emoji in the target guild:
        const { data } = yield* downloadPublicFile(imageUrl, maxDownloadBytes);
        const guild = yield* tryDiscord(() => client.guilds.fetch(guildId));
        const emoji = yield* tryDiscord(() => guild.emojis.create({ attachment: data, name }));

        return {
          id: emoji.id,
          name: emoji.name,
          display: emoji.toString(),
          url: emoji.imageURL(),
        };
      }),
    }),

    // Events:

    discord_createGuildEvent: discordTool({
      description: "Schedule a voice, stage or external event.",
      inputSchema: Schema.Struct({
        guildId: snowflake,
        name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)).annotate({ description: "Event name" }),
        description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1000)).annotate({ description: "Event description" })),
        startAt: isoDateTime.annotate({ description: "Start date and time (ISO 8601)" }),
        durationMinutes: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(43_200)).annotate({ description: "Event duration in minutes (default: 60)" })),
        channelId: Schema.optionalKey(snowflake.annotate({ description: "Voice or stage channel ID for the event (provide either channelId or location)" })),
        location: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(100)).annotate({ description: "External location description (provide either channelId or location)" })),
      }),
      approval: ({ name, startAt, durationMinutes, channelId, location }) => `Planifier l'événement « ${name} » le ${discordTime(startAt)}${durationMinutes === undefined ? "" : ` pendant ${formatSeconds(durationMinutes * 60)}`}${channelId === undefined ? "" : ` dans <#${channelId}>`}${location === undefined ? "" : ` à « ${location} »`}.`,
      permission: { guild: Flags.CreateEvents },
      authorize: ({ channelId }, requester) => Effect.gen(function* () {
        // Require the permissions to host the event in its voice or stage channel:
        if (channelId === undefined) return;
        const target = yield* requireChannelPermission(requester, channelId, Flags.CreateEvents);
        yield* requireDiscordChannelPermissions(requester, target, target.type === ChannelType.GuildStageVoice ? stageModerator : Flags.Connect);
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
  };
});
