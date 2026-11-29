import type { DiscordError } from "#/integrations/discord.client";
import type { DiscordToolName as ToolName, DiscordTools } from "#/tools/discord";
import type { RequestApproval } from "#/tools/discord-approval";
import type { AnyEffectTool } from "#/utils/ai-tool";
import type { GuildBasedChannel, GuildMember, Message } from "discord.js";
import { DiscordClient, tryDiscord } from "#/integrations/discord.client";
import { DiscordPermissionDenied, findDiscordGuildMember, getDiscordChannelPermissions, requireDiscordChannelPermissions } from "#/integrations/discord.helper";
import { discordReadTools, getDiscordReplyToolInputSchema, getDiscordToolInputSchema, makeDiscordTools, resolveDiscordReplyToolInput } from "#/tools/discord";
import { makeDiscordApprovalTools } from "#/tools/discord-approval";
import { ChannelType, GuildScheduledEventEntityType, PermissionFlagsBits as permissionFlags } from "discord.js";
import { Effect, Schema } from "effect";

type Input = Record<string, unknown>;
type ChannelSelector = (input: Input, member: GuildMember) => unknown;
type Scope = { permission: bigint; resolve?: ChannelSelector; threadPermission?: bigint };
type Check = (input: Input, member: GuildMember) => Effect.Effect<void, DiscordPermissionDenied | DiscordError | Schema.SchemaError, DiscordClient>;
type Rule = { guild?: bigint; channel?: Scope; check?: Check };

const id = Schema.String.check(Schema.isPattern(/^\d{1,20}$/u));
const inviteCode = Schema.String.check(Schema.isPattern(/^[\w-]+$/u));
const object = Schema.Record(Schema.String, Schema.Unknown);
const parseId = Schema.decodeUnknownEffect(id);
const parseObject = Schema.decodeUnknownEffect(object);
const parseIds = Schema.decodeUnknownEffect(Schema.Array(id));
const parseObjects = Schema.decodeUnknownEffect(Schema.Array(object));
const isPresent = (value: unknown) => value !== undefined && value !== null;
const denied = () => new DiscordPermissionDenied({ message: "The requesting member does not have permission for this Discord action" });

const hasGuildPermission = (member: GuildMember, permission: bigint) => permission === 0n
  || (!member.isCommunicationDisabled() && member.permissions.has(permission));

const checkChannel = Effect.fnUntraced(function* (member: GuildMember, channelId: unknown, permission: bigint) {
  const targetId = yield* parseId(channelId);
  const channel = yield* tryDiscord(() => member.guild.channels.fetch(targetId));
  if (channel === null) return yield* denied();
  yield* requireDiscordChannelPermissions(member, channel, permission);
  return channel;
});

const permissionIn = (target: GuildBasedChannel, scope: Scope) => target.isThread() ? scope.threadPermission ?? scope.permission : scope.permission;

const checkMemberHierarchy = Effect.fnUntraced(function* (member: GuildMember, userId: unknown, allowAbsent: boolean = false) {
  const targetId = yield* parseId(userId);
  if (targetId === member.guild.ownerId || targetId === member.id) return yield* denied();
  if (member.id === member.guild.ownerId) return;

  const target = allowAbsent ? yield* findDiscordGuildMember(member.guild, targetId) : yield* tryDiscord(() => member.guild.members.fetch(targetId));
  if (target !== null && member.roles.highest.comparePositionTo(target.roles.highest) <= 0) return yield* denied();
});

const checkRoleHierarchy = Effect.fnUntraced(function* (member: GuildMember, roleId: unknown, position?: unknown) {
  const role = member.guild.roles.cache.get(yield* parseId(roleId));
  if (role === undefined || role.managed || role.id === member.guild.id) return yield* denied();
  if (member.id === member.guild.ownerId) return;
  if (member.roles.highest.comparePositionTo(role) <= 0) return yield* denied();
  if (typeof position === "number" && position >= member.roles.highest.position) return yield* denied();
});

const checkRolePermissions = Effect.fnUntraced(function* (member: GuildMember, permissions: unknown) {
  if (typeof permissions === "string" && !member.permissions.has(BigInt(permissions))) return yield* denied();
});

const guild = (permission = 0n, check?: Check): Rule => ({ guild: permission, check });
const channel = (permission = 0n, resolve: ChannelSelector = (input) => input.channelId, check?: Check): Rule => ({
  channel: { permission, resolve },
  check,
});
const manageChannel = (check?: Check): Rule => ({
  channel: { permission: permissionFlags.ManageChannels, threadPermission: permissionFlags.ManageThreads, resolve: (input) => input.channelId },
  check,
});
const bodyChannel = (input: Input) => parseObject(input.body).pipe(Effect.map((body) => body.channel_id));
const thread = (permission: bigint) => channel(permission, (input) => input.threadId);
const memberVoice = (permission: bigint, check?: Check) => channel(permission, (input, member) => {
  const memberId = input.memberId ?? input.userId;
  return typeof memberId === "string" ? member.guild.voiceStates.cache.get(memberId)?.channelId : undefined;
}, check);
const checkModerationTarget: Check = (input, member) => checkMemberHierarchy(member, input.memberId ?? input.userId);
const stageModerator = permissionFlags.ManageChannels | permissionFlags.MuteMembers | permissionFlags.MoveMembers;

const webhook = (permission: bigint, check?: Check): Rule => ({
  channel: { permission },
  check: (input, member) => Effect.gen(function* () {
    if (input.webhookUrl !== undefined) return yield* denied();
    const client = yield* DiscordClient;
    const webhookId = yield* parseId(input.webhookId);
    const target = yield* tryDiscord(() => client.fetchWebhook(webhookId));
    if (target.guildId !== member.guild.id) return yield* denied();
    const webhookChannel = yield* checkChannel(member, target.channelId, permission);
    if (input.threadId !== undefined) {
      const targetThread = yield* checkChannel(member, input.threadId, permission);
      if (!targetThread.isThread() || targetThread.parentId !== webhookChannel.id) return yield* denied();
    }
    if (check !== undefined) yield* check(input, member);
  }),
});

const readScheduledEvent = guild(0n, (input, member) => Effect.gen(function* () {
  // Check visibility in the channel hosting the event:
  const eventId = yield* parseId(input.eventId);
  const event = yield* tryDiscord(() => member.guild.scheduledEvents.fetch(eventId));
  if (event.channelId === null) return;
  yield* checkChannel(member, event.channelId, 0n);
}));

const manageScheduledEvent = guild(permissionFlags.ManageEvents, (input, member) => Effect.gen(function* () {
  // Check permissions in the existing event channel:
  const eventId = yield* parseId(input.eventId);
  const event = yield* tryDiscord(() => member.guild.scheduledEvents.fetch(eventId));
  if (event.channelId !== null) {
    const voicePermission = event.entityType === GuildScheduledEventEntityType.StageInstance ? stageModerator : permissionFlags.Connect;
    yield* checkChannel(member, event.channelId, permissionFlags.ManageEvents | voicePermission);
  }

  // Check permissions in the new channel when moving the event:
  const newChannelId = input.body === undefined ? undefined : yield* bodyChannel(input);
  if (!isPresent(newChannelId)) return;
  const target = yield* checkChannel(member, newChannelId, permissionFlags.ManageEvents);
  yield* requireDiscordChannelPermissions(member, target, target.type === ChannelType.GuildStageVoice ? stageModerator : permissionFlags.Connect);
}));

type ToolsByPermission = Partial<Record<keyof typeof permissionFlags | "Everyone", readonly ToolName[]>>;

const guildToolsByPermission = {
  Everyone: [
    "discord_getGuildInfo",
    "discord_listGuildMembers",
    "discord_searchGuildMembers",
    "discord_getGuildMember",
    "discord_getGuildMemberPermissions",
    "discord_getGuildRolePermissions",
    "discord_getMembers",
    "discord_getMemberInfo",
    "discord_getChannels",
    "discord_getActiveThreads",
    "discord_getRoles",
    "discord_getRole",
    "discord_getRoleMemberCounts",
    "discord_getGuildSoundboardSounds",
    "discord_getGuildSoundboardSound",
    "discord_getGuildEmojis",
    "discord_getGuildEmoji",
    "discord_getGuildSticker",
    "discord_getGuildStickers",
    "discord_getGuildEvents",
    "discord_getUserInfo",
    "discord_getInvite",
    "discord_getSticker",
  ],
  Administrator: ["discord_pruneMembers"],
  BanMembers: ["discord_getGuildBans", "discord_getGuildBan", "discord_unbanMember", "discord_banMember"],
  CreateEvents: ["discord_createGuildEvent"],
  CreateGuildExpressions: ["discord_createEmoji", "discord_createSticker"],
  KickMembers: ["discord_kickMember"],
  ManageChannels: ["discord_createChannel", "discord_reorderChannels"],
  ManageGuild: [
    "discord_getGuildDetails",
    "discord_editGuildIncidentActions",
    "discord_listAutoModerationRules",
    "discord_getAutoModerationRule",
    "discord_createAutoModerationRule",
    "discord_editAutoModerationRule",
    "discord_deleteAutoModerationRule",
    "discord_getGuildInvites",
    "discord_editGuild",
  ],
  ManageGuildExpressions: ["discord_editEmoji", "discord_deleteEmoji", "discord_editSticker", "discord_deleteSticker"],
  ManageNicknames: ["discord_renameMember"],
  ManageRoles: [
    "discord_createRole",
    "discord_setMemberRoles",
    "discord_editRole",
    "discord_deleteRole",
    "discord_changeRolePosition",
    "discord_reorderRoles",
    "discord_addRoleToMember",
    "discord_removeRoleFromMember",
  ],
  ManageWebhooks: ["discord_getGuildWebhooks"],
  ModerateMembers: ["discord_timeoutMember", "discord_removeMemberTimeout"],
  ViewAuditLog: ["discord_getAuditLog"],
} satisfies ToolsByPermission;

const channelToolsByPermission = {
  Everyone: [
    "discord_getChannelInfo",
    "discord_getChannelDetails",
    "discord_getChannelMemberPermissions",
    "discord_getChannelRolePermissions",
  ],
  Administrator: ["discord_deleteChannelPermission"],
  CreateInstantInvite: ["discord_createInvite"],
  CreatePrivateThreads: ["discord_createPrivateThread"],
  ManageChannels: ["discord_setChannelTopic", "discord_getChannelInvites"],
  ManageMessages: [
    "discord_deleteMessage",
    "discord_bulkDeleteMessages",
    "discord_removeReaction",
    "discord_clearEmojiReactions",
    "discord_clearMessageReactions",
    "discord_endPoll",
  ],
  ManageWebhooks: ["discord_getWebhooks", "discord_createWebhook"],
  PinMessages: ["discord_pinMessage", "discord_unpinMessage"],
  ReadMessageHistory: [
    "discord_getPublicArchivedThreads",
    "discord_getMessage",
    "discord_getChannelMessages",
    "discord_getPinnedMessages",
    "discord_getReactions",
    "discord_getReactionUsers",
    "discord_getPollVoters",
  ],
  SendMessages: ["discord_triggerTyping"],
} satisfies ToolsByPermission;

const additionalChecks: Partial<Record<ToolName, Check>> = {
  discord_editGuild: ({ body }, member) => Effect.gen(function* () {
    const settings = yield* parseObject(body);
    if (settings.features !== undefined && !hasGuildPermission(member, permissionFlags.Administrator)) return yield* denied();
    for (const field of ["afk_channel_id", "system_channel_id", "rules_channel_id", "public_updates_channel_id", "safety_alerts_channel_id"]) {
      if (isPresent(settings[field])) yield* checkChannel(member, settings[field], 0n);
    }
  }),
  discord_getUserInfo: ({ userId }, member) => Effect.gen(function* () {
    const targetId = yield* parseId(userId);
    yield* tryDiscord(() => member.guild.members.fetch(targetId));
  }),
  discord_setMemberRoles: ({ userId, body }, member) => Effect.gen(function* () {
    yield* checkMemberHierarchy(member, userId);
    const targetId = yield* parseId(userId);
    const target = yield* tryDiscord(() => member.guild.members.fetch(targetId));
    const roles = yield* parseIds((yield* parseObject(body)).roles);
    for (const roleId of new Set([...roles, ...target.roles.cache.keys()])) {
      if (roleId !== member.guild.id && roles.includes(roleId) !== target.roles.cache.has(roleId)) {
        yield* checkRoleHierarchy(member, roleId);
      }
    }
  }),
  discord_renameMember: checkModerationTarget,
  discord_timeoutMember: checkModerationTarget,
  discord_removeMemberTimeout: checkModerationTarget,
  discord_kickMember: checkModerationTarget,
  discord_banMember: ({ userId }, member) => checkMemberHierarchy(member, userId, true),
  discord_createChannel: ({ categoryId }, member) => Effect.gen(function* () {
    if (categoryId !== undefined) yield* checkChannel(member, categoryId, permissionFlags.ManageChannels);
  }),
  discord_reorderChannels: ({ body }, member) => Effect.gen(function* () {
    for (const item of yield* parseObjects(body)) {
      yield* checkChannel(member, item.id, permissionFlags.ManageChannels | (item.lock_permissions === true ? permissionFlags.Administrator : 0n));
      if (isPresent(item.parent_id)) yield* checkChannel(member, item.parent_id, permissionFlags.ManageChannels);
    }
  }),
  discord_editRole: ({ roleId, body }, member) => Effect.gen(function* () {
    yield* checkRoleHierarchy(member, roleId);
    yield* checkRolePermissions(member, (yield* parseObject(body)).permissions);
  }),
  discord_deleteRole: ({ roleId }, member) => checkRoleHierarchy(member, roleId),
  discord_changeRolePosition: ({ roleId, position }, member) => checkRoleHierarchy(member, roleId, position),
  discord_reorderRoles: ({ body }, member) => Effect.gen(function* () {
    for (const role of yield* parseObjects(body)) yield* checkRoleHierarchy(member, role.id, role.position);
  }),
  discord_addRoleToMember: ({ memberId, roleId }, member) => Effect.gen(function* () {
    yield* checkMemberHierarchy(member, memberId);
    yield* checkRoleHierarchy(member, roleId);
  }),
  discord_removeRoleFromMember: ({ memberId, roleId }, member) => Effect.gen(function* () {
    yield* checkMemberHierarchy(member, memberId);
    yield* checkRoleHierarchy(member, roleId);
  }),
  discord_getInvite: ({ code }, member) => Effect.gen(function* () {
    const client = yield* DiscordClient;
    const inviteCodeValue = yield* Schema.decodeUnknownEffect(inviteCode)(code);
    const invite = yield* tryDiscord(() => client.fetchInvite(inviteCodeValue));
    if (invite.guild?.id !== member.guild.id) return yield* denied();
    yield* checkChannel(member, invite.channelId, 0n);
  }),
  discord_getSticker: ({ stickerId }, member) => Effect.gen(function* () {
    const client = yield* DiscordClient;
    const targetId = yield* parseId(stickerId);
    const sticker = yield* tryDiscord(() => client.fetchSticker(targetId));
    if (sticker.guildId !== null && sticker.guildId !== member.guild.id) return yield* denied();
  }),
  discord_createGuildEvent: ({ channelId }, member) => Effect.gen(function* () {
    if (channelId === undefined) return;
    const target = yield* checkChannel(member, channelId, permissionFlags.CreateEvents);
    yield* checkChannel(member, channelId, target.type === ChannelType.GuildStageVoice ? stageModerator : permissionFlags.Connect);
  }),
};

const specificRules = {
  discord_bulkBanMembers: guild(permissionFlags.BanMembers | permissionFlags.ManageGuild, ({ body }, member) => Effect.gen(function* () {
    const users = yield* parseIds((yield* parseObject(body)).user_ids);
    yield* Effect.forEach(new Set(users), (userId) => checkMemberHierarchy(member, userId, true), { concurrency: "unbounded", discard: true });
  })),
  discord_getPruneCount: guild(permissionFlags.ManageGuild | permissionFlags.KickMembers),

  discord_renameChannel: manageChannel(),
  discord_editChannel: manageChannel(({ body, channelId }, member) => Effect.gen(function* () {
    const settings = yield* parseObject(body);
    if (isPresent(settings.parent_id)) yield* checkChannel(member, settings.parent_id, permissionFlags.ManageChannels);
    if (settings.permission_overwrites !== undefined) yield* checkChannel(member, channelId, permissionFlags.Administrator);
  })),
  discord_deleteChannel: manageChannel(),
  discord_setChannelPermission: channel(permissionFlags.ManageRoles, (input) => input.channelId, ({ channelId, overwriteId, body }, member) => Effect.gen(function* () {
    const target = yield* checkChannel(member, channelId, permissionFlags.ManageRoles);
    const overwrite = yield* parseObject(body);
    if (overwrite.type === 0 && overwriteId !== member.guild.id) yield* checkRoleHierarchy(member, overwriteId);
    if (overwrite.type === 1) yield* checkMemberHierarchy(member, overwriteId);
    yield* checkRolePermissions(member, overwrite.allow);
    yield* checkRolePermissions(member, overwrite.deny);
    if (!target.isThread()) {
      const old = target.permissionOverwrites.cache.get(yield* parseId(overwriteId));
      yield* checkRolePermissions(member, old?.allow.bitfield.toString());
      yield* checkRolePermissions(member, old?.deny.bitfield.toString());
    }
  })),
  discord_followAnnouncementChannel: channel(0n, (input) => input.channelId, ({ body }, member) => Effect.gen(function* () {
    yield* checkChannel(member, (yield* parseObject(body)).webhook_channel_id, permissionFlags.ManageWebhooks);
  })),
  discord_createThread: channel(permissionFlags.CreatePublicThreads | permissionFlags.ReadMessageHistory),
  discord_createForumPost: channel(permissionFlags.SendMessages | permissionFlags.EmbedLinks, (input) => input.channelId, ({ channelId, body }, member) => Effect.gen(function* () {
    const appliedTags = (yield* parseObject(body)).applied_tags;
    if (appliedTags === undefined) return;
    const tags = yield* parseIds(appliedTags);
    const target = yield* checkChannel(member, channelId, permissionFlags.SendMessages);
    if ((target.type === ChannelType.GuildForum || target.type === ChannelType.GuildMedia)
      && target.availableTags.some(({ id: tagId, moderated }) => moderated && tags.includes(tagId))) {
      yield* requireDiscordChannelPermissions(member, target, permissionFlags.ManageThreads);
    }
  })),
  discord_getPrivateArchivedThreads: channel(permissionFlags.ReadMessageHistory | permissionFlags.ManageThreads),
  discord_getJoinedArchivedThreads: channel(permissionFlags.ReadMessageHistory | permissionFlags.ManageThreads),
  discord_joinThread: thread(permissionFlags.SendMessages),
  discord_leaveThread: thread(permissionFlags.SendMessages),
  discord_addThreadMember: channel(permissionFlags.SendMessages, (input) => input.threadId, ({ threadId }, member) => Effect.gen(function* () {
    const target = yield* checkChannel(member, threadId, permissionFlags.SendMessages);
    if (target.type === ChannelType.PrivateThread && target.invitable !== true) {
      yield* requireDiscordChannelPermissions(member, target, permissionFlags.ManageThreads);
    }
  })),
  discord_removeThreadMember: thread(permissionFlags.ManageThreads),
  discord_getThreadMember: thread(permissionFlags.ReadMessageHistory),
  discord_getThreadMembers: thread(permissionFlags.ReadMessageHistory),

  discord_searchGuildMessages: {
    channel: { permission: permissionFlags.ReadMessageHistory },
    check: ({ query }, member) => Effect.gen(function* () {
      const channels = yield* Schema.decodeUnknownEffect(Schema.Array(id).check(Schema.isMinLength(1)))((yield* parseObject(query)).channel_id);
      yield* Effect.forEach(channels, (channelId) => checkChannel(member, channelId, permissionFlags.ReadMessageHistory), { concurrency: "unbounded", discard: true });
    }),
  },
  discord_sendEmbed: channel(permissionFlags.SendMessages | permissionFlags.EmbedLinks, (input) => input.channelId, ({ userId }) => Effect.gen(function* () {
    if (userId !== undefined) return yield* denied();
  })),
  discord_sendFile: channel(permissionFlags.SendMessages | permissionFlags.AttachFiles),
  discord_sendRichMessage: channel(permissionFlags.SendMessages | permissionFlags.EmbedLinks | permissionFlags.AttachFiles | permissionFlags.SendTTSMessages | permissionFlags.UseExternalStickers),
  discord_editRichMessage: channel(permissionFlags.SendMessages | permissionFlags.ManageMessages | permissionFlags.EmbedLinks | permissionFlags.AttachFiles),
  discord_forwardMessage: channel(permissionFlags.ReadMessageHistory, (input) => input.channelId, ({ toChannelId }, member) => Effect.gen(function* () {
    yield* checkChannel(member, toChannelId, permissionFlags.SendMessages);
  })),
  discord_crosspostMessage: channel(permissionFlags.SendMessages | permissionFlags.ManageMessages),
  discord_editMessage: channel(permissionFlags.SendMessages | permissionFlags.ManageMessages),
  discord_addReaction: channel(permissionFlags.AddReactions | permissionFlags.ReadMessageHistory),
  discord_createPoll: channel(permissionFlags.SendMessages | permissionFlags.SendPolls),

  discord_getMemberVoiceState: memberVoice(0n),
  discord_moveAllMembers: channel(permissionFlags.MoveMembers, (input) => input.fromChannelId, ({ fromChannelId, toChannelId }, member) => Effect.gen(function* () {
    // Validate both voice channels and the members who will be moved:
    const source = yield* checkChannel(member, fromChannelId, permissionFlags.MoveMembers);
    const destination = yield* checkChannel(member, toChannelId, permissionFlags.MoveMembers | permissionFlags.Connect);
    if (!source.isVoiceBased() || !destination.isVoiceBased()) return yield* denied();
    const movedMemberIds = [...source.members.keys()].filter((memberId) => memberId !== member.id);
    yield* Effect.forEach(movedMemberIds, (memberId) => checkMemberHierarchy(member, memberId), { concurrency: "unbounded", discard: true });
  })),
  discord_disconnectMember: memberVoice(permissionFlags.MoveMembers, checkModerationTarget),
  discord_muteMember: memberVoice(permissionFlags.MuteMembers, checkModerationTarget),
  discord_unmuteMember: memberVoice(permissionFlags.MuteMembers, checkModerationTarget),
  discord_undeafenMember: memberVoice(permissionFlags.DeafenMembers, checkModerationTarget),
  discord_startVoiceActivity: channel(permissionFlags.Connect | permissionFlags.CreateInstantInvite | permissionFlags.UseEmbeddedActivities),
  discord_setVoiceChannelStatus: channel(permissionFlags.SetVoiceChannelStatus, (input) => input.channelId, ({ channelId }, member) => Effect.gen(function* () {
    if (member.voice.channelId !== channelId) yield* checkChannel(member, channelId, permissionFlags.ManageChannels);
  })),

  discord_deleteInvite: {
    channel: { permission: permissionFlags.ManageChannels },
    check: ({ code }, member) => Effect.gen(function* () {
      const client = yield* DiscordClient;
      const inviteCodeValue = yield* Schema.decodeUnknownEffect(inviteCode)(code);
      const invite = yield* tryDiscord(() => client.fetchInvite(inviteCodeValue));
      if (invite.guild?.id !== member.guild.id) return yield* denied();
      yield* checkChannel(member, invite.channelId, permissionFlags.ManageChannels);
    }),
  },
  discord_getWebhook: webhook(permissionFlags.ManageWebhooks),
  discord_editWebhook: webhook(permissionFlags.ManageWebhooks, ({ body }, member) => Effect.gen(function* () {
    const channelId = yield* bodyChannel({ body });
    if (channelId !== undefined) yield* checkChannel(member, channelId, permissionFlags.ManageWebhooks);
  })),
  discord_deleteWebhook: webhook(permissionFlags.ManageWebhooks),
  discord_sendWebhookMessage: webhook(permissionFlags.ManageWebhooks | permissionFlags.SendMessages),
  discord_getWebhookMessage: webhook(permissionFlags.ManageWebhooks | permissionFlags.ReadMessageHistory),
  discord_editWebhookMessage: webhook(permissionFlags.ManageWebhooks | permissionFlags.SendMessages),
  discord_deleteWebhookMessage: webhook(permissionFlags.ManageWebhooks | permissionFlags.ManageMessages),

  discord_getGuildEvent: readScheduledEvent,
  discord_editGuildEvent: manageScheduledEvent,
  discord_deleteGuildEvent: manageScheduledEvent,
  discord_getGuildEventSubscribers: readScheduledEvent,
} satisfies Partial<Record<ToolName, Rule>>;

const rules: Partial<Record<ToolName, Rule>> = { ...specificRules };
const registerTools = (groups: ToolsByPermission, makeRule: (permission: bigint) => Rule) => {
  for (const name of Object.keys(groups) as (keyof ToolsByPermission)[]) {
    const rule = makeRule(name === "Everyone" ? 0n : permissionFlags[name]);
    for (const toolName of groups[name] ?? []) rules[toolName] = { ...rule, check: additionalChecks[toolName] };
  }
};
registerTools(guildToolsByPermission, guild);
registerTools(channelToolsByPermission, channel);

const filterChannelResults = Effect.fnUntraced(function* (name: ToolName, result: unknown, member: GuildMember, args: Input) {
  const visible = (channelId: unknown, permission = 0n) => {
    if (typeof channelId !== "string") return false;
    const target = member.guild.channels.cache.get(channelId);
    return target !== undefined && getDiscordChannelPermissions(member, target).has(permissionFlags.ViewChannel | permission);
  };
  if (name === "discord_getChannels") return (yield* parseObjects(result)).filter((item) => visible(item.id));
  if (name === "discord_getGuildWebhooks") return (yield* parseObjects(result)).filter((item) => visible(item.channelId, permissionFlags.ManageWebhooks));
  if (name === "discord_getGuildInvites") {
    return (yield* parseObjects(result)).filter((item) => {
      const inviteChannel = item.channel;
      return typeof inviteChannel === "object" && inviteChannel !== null && "id" in inviteChannel && visible(inviteChannel.id, permissionFlags.ManageChannels);
    });
  }
  if (name === "discord_getGuildEvents") return (yield* parseObjects(result)).filter((item) => item.channel_id === null || visible(item.channel_id));
  if (name === "discord_getMembers" || name === "discord_getMemberInfo") {
    // Hide voice channel details the requester cannot see:
    const hideVoiceChannel = (item: Input) => visible(item.voiceChannelId) ? item : { ...item, voiceChannelId: null, voiceChannelName: null };
    if (name === "discord_getMemberInfo") return hideVoiceChannel(yield* parseObject(result));
    const members = yield* parseObjects(result);
    if (args.inVoice === true && (args.nameFilter === undefined || args.nameFilter === "")) {
      return members.filter((item) => visible(item.voiceChannelId));
    }
    return members.map(hideVoiceChannel);
  }
  if (name === "discord_getActiveThreads") {
    const data = yield* Schema.decodeUnknownEffect(Schema.Struct({ threads: Schema.Array(object), members: Schema.Array(object) }))(result);
    const threads = data.threads.filter((item) => visible(item.parent_id, item.type === ChannelType.PrivateThread ? permissionFlags.ManageThreads : 0n));
    const visibleThreadIds = new Set(threads.map((item) => item.id));
    return { threads, members: data.members.filter((item) => visibleThreadIds.has(item.id)) };
  }
  return result;
});

const parseToolArguments = Effect.fnUntraced(function* (input: unknown) {
  // Validate top-level Discord identifiers before selecting targets:
  const args = yield* parseObject(input);
  for (const [key, value] of Object.entries(args)) {
    if (key.endsWith("Id") && value !== undefined) yield* parseId(value);
  }
  return args;
});

const requireGuildToolPermission = Effect.fnUntraced(function* (args: Input, requester: GuildMember | null, rule: Rule) {
  // Reject requests outside the member's guild or authority:
  if (requester === null || !hasGuildPermission(requester, rule.guild ?? 0n)) return yield* denied();
  if (args.guildId !== undefined && args.guildId !== requester.guild.id) return yield* denied();

  // Enforce target channel permissions and action-specific checks:
  const scope = rule.channel;
  if (scope?.resolve !== undefined) {
    const targetId = yield* parseId(scope.resolve(args, requester));
    const target = yield* tryDiscord(() => requester.guild.channels.fetch(targetId));
    if (target === null) return yield* denied();
    yield* requireDiscordChannelPermissions(requester, target, permissionIn(target, scope));
  }
  if (rule.check !== undefined) yield* rule.check(args, requester);
  return requester;
});

export const validateDiscordApprovalAction = Effect.fn("validateDiscordApprovalAction")(function* (tools: DiscordTools, name: string, input: unknown, requester: GuildMember) {
  // Resolve an allowed mutation and validate its exact input:
  if (!Object.hasOwn(tools, name) || !Object.hasOwn(rules, name)) return yield* denied();
  const toolName = name as ToolName;
  const rule = rules[toolName];
  if (discordReadTools.has(toolName) || rule === undefined) return yield* denied();

  // Discord tool schemas need no decoding services:
  const inputSchema = getDiscordToolInputSchema(tools, toolName) as unknown as Schema.Decoder<Record<string, unknown>>;
  const decoded = yield* Schema.decodeUnknownEffect(inputSchema)(input);
  const args = yield* parseToolArguments(decoded);
  yield* requireGuildToolPermission(args, requester, rule);
  return args;
});

export const executeApprovedDiscordAction = Effect.fn("executeApprovedDiscordAction")(function* (
  tools: DiscordTools,
  name: string,
  input: unknown,
  requester: GuildMember,
  toolCallId: string,
) {
  // Revalidate the approved input and execute the registered tool:
  const args = yield* validateDiscordApprovalAction(tools, name, input, requester);
  const definition: AnyEffectTool = tools[name as ToolName];
  yield* definition.execute(args, { toolCallId, messages: [], context: undefined });
});

export const makeDiscordToolsForMessage = Effect.fn("makeDiscordToolsForMessage")(function* <E, R>({ message, requestApproval }: {
  message: Message<true>;
  requestApproval: RequestApproval<E, R>;
}) {
  // Resolve visible channels for the initial tool selection:
  const tools = yield* makeDiscordTools();
  const member = message.member;
  const visibleChannels = member?.guild.channels.cache.map((target) => ({
    target,
    permissions: getDiscordChannelPermissions(member, target),
  })).filter(({ permissions }) => permissions.has(permissionFlags.ViewChannel)) ?? [];

  const wrap = (name: ToolName, rule: Rule): AnyEffectTool<DiscordClient> => {
    const definition: AnyEffectTool = tools[name];
    const isReply = name === "discord_sendMessage" || name === "discord_sendReply";
    return {
      ...definition,
      inputSchema: getDiscordReplyToolInputSchema(tools, name),
      execute: (input, options) => Effect.gen(function* () {
        // Restrict replies and attachments to the originating conversation:
        const args = yield* parseToolArguments(input);
        if (name === "discord_sendReply" && (args.channelId !== message.channelId || args.messageId !== message.id)) return yield* denied();
        if (name === "discord_sendMessage" && args.attachments !== undefined && args.channelId !== message.channelId) return yield* denied();
        // Allow responses in the originating channel under the conversation rules:
        if (isReply && args.channelId === message.channelId) {
          if (args.userId !== undefined) return yield* denied();
          const result: unknown = yield* definition.execute(input, options);
          return result;
        }

        // Check the requester's permissions on every other server target:
        const resolvedInput = resolveDiscordReplyToolInput(tools, name, args, message.guildId);
        const requester = yield* requireGuildToolPermission(resolvedInput, message.member, rule);
        const result: unknown = yield* definition.execute(resolvedInput, options);
        return yield* filterChannelResults(name, result, requester, resolvedInput);
      }),
    };
  };

  const available: Record<string, AnyEffectTool<DiscordClient>> = {};
  const approvalToolNames: ToolName[] = [];
  for (const [name, rule] of Object.entries(rules) as [ToolName, Rule][]) {
    // Screen server tools against the requester's capabilities:
    if (member === null || !hasGuildPermission(member, rule.guild ?? 0n)) continue;
    const scope = rule.channel;
    if (scope !== undefined && !visibleChannels.some(({ target, permissions }) => permissions.has(permissionIn(target, scope)))) continue;

    // Offer mutations as approval actions and reads as executable tools:
    if (!discordReadTools.has(name)) {
      approvalToolNames.push(name);
      continue;
    }
    available[name] = wrap(name, rule);
  }

  // Offer only the approval actions available to the requesting member:
  const [firstAction, ...otherActions] = approvalToolNames;
  const approvalTools = firstAction === undefined ? {} : makeDiscordApprovalTools({
    tools,
    actionNames: [firstAction, ...otherActions],
    guildId: message.guildId,
    requestApproval,
  });

  return {
    ...available,
    ...approvalTools,
    discord_sendMessage: wrap("discord_sendMessage", channel(permissionFlags.SendMessages)),
    discord_sendReply: wrap("discord_sendReply", {}),
  };
});
