import type { DiscordError } from "#/integrations/discord.client";
import type { AnyEffectTool, ToolExecutionOptions } from "#/utils/ai-tool";
import type { GuildMember, Message } from "discord.js";
import { DiscordClient, tryDiscord } from "#/integrations/discord.client";
import { DiscordPermissionDenied, findDiscordGuildMember, getDiscordChannelPermissions, requireDiscordChannelPermissions } from "#/integrations/discord.helper";
import dedent from "dedent";
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, ComponentType, EmbedBuilder, PermissionFlagsBits as Flags, GuildScheduledEventEntityType } from "discord.js";
import { Clock, Effect, Option, Schema, SchemaAST, Struct } from "effect";

type DiscordAuthorize<Input> = (input: Input, requester: GuildMember) => Effect.Effect<unknown, DiscordPermissionDenied | DiscordError, DiscordClient>;

type DiscordToolBase<Input, Output> = {
  readonly description: string;
  readonly inputSchema: Schema.Top & { readonly Type: Input };
  /** Describe a mutation other than a message to the requester, who must approve it before it runs. Null runs the tool directly */
  readonly approval: ((input: Input, requester: GuildMember) => string) | null;
  readonly execute: (input: Input, context: ToolExecutionOptions & { readonly requester: GuildMember }) => Effect.Effect<Output, unknown>;
};

/**
 * Who may use a Discord tool, always on behalf of the requesting member:
 * - `guild`: a guild permission, checked before `authorize`.
 * - `channel`: a permission held in at least one visible channel (`thread` replaces it in threads). It only selects the offered tools, so `authorize` must check the actual target.
 */
type DiscordToolPermission<Input>
  = | { readonly permission: { readonly guild: bigint }; readonly authorize?: DiscordAuthorize<Input> }
    | { readonly permission: { readonly channel: bigint; readonly thread?: bigint }; readonly authorize: DiscordAuthorize<Input> };

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- function parameters are contravariant, so only any accepts every tool input
export type AnyDiscordTool = DiscordToolBase<any, unknown> & DiscordToolPermission<any>;
type DiscordToolSet = Record<string, AnyDiscordTool>;

/** Define a Discord tool with the permissions the requester needs to use it */
export const discordTool = <S extends Schema.Top, Output>(definition: DiscordToolBase<S["Type"], Output> & DiscordToolPermission<S["Type"]> & { readonly inputSchema: S }) => definition;

const parseSnowflake = Schema.decodeUnknownEffect(Schema.String.check(Schema.isPattern(/^\d{1,20}$/u)));
export const stageModerator = Flags.ManageChannels | Flags.MuteMembers | Flags.MoveMembers;

export const denied = () => new DiscordPermissionDenied({ message: "The requesting member does not have permission for this Discord action" });

export const hasGuildPermission = (member: GuildMember, permission: bigint) => permission === 0n
  || (!member.isCommunicationDisabled() && member.permissions.has(permission));

/** Whether the requester sees a cached channel, with an optional extra permission */
export const canSeeChannel = (requester: GuildMember, channelId: string | null | undefined, permission = 0n) => {
  if (typeof channelId !== "string") return false;
  const channel = requester.guild.channels.cache.get(channelId);
  return channel !== undefined && getDiscordChannelPermissions(requester, channel).has(Flags.ViewChannel | permission);
};

/** Fetch a channel of the requester's guild and require a permission in it */
export const requireChannelPermission = Effect.fnUntraced(function* (requester: GuildMember, channelId: string, permission: bigint) {
  const channel = yield* tryDiscord(() => requester.guild.channels.fetch(channelId));
  if (channel === null) return yield* denied();
  yield* requireDiscordChannelPermissions(requester, channel, permission);
  return channel;
});

/** Require a target member below the requester's highest role, never the owner or the requester */
export const requireMemberBelowRequester = Effect.fnUntraced(function* (requester: GuildMember, userId: string, { allowAbsent = false }: { allowAbsent?: boolean } = {}) {
  if (userId === requester.guild.ownerId || userId === requester.id) return yield* denied();
  if (requester.id === requester.guild.ownerId) return;

  const target = allowAbsent ? yield* findDiscordGuildMember(requester.guild, userId) : yield* tryDiscord(() => requester.guild.members.fetch(userId));
  if (target !== null && requester.roles.highest.comparePositionTo(target.roles.highest) <= 0) return yield* denied();
});

/** Require an editable role below the requester's highest role, and a new position below it too */
export const requireRoleBelowRequester = Effect.fnUntraced(function* (requester: GuildMember, roleId: string, position?: number) {
  const role = requester.guild.roles.cache.get(roleId);
  if (role === undefined || role.managed || role.id === requester.guild.id) return yield* denied();
  if (requester.id === requester.guild.ownerId) return;
  if (requester.roles.highest.comparePositionTo(role) <= 0) return yield* denied();
  if (position !== undefined && position >= requester.roles.highest.position) return yield* denied();
});

/** Require the requester to hold every permission of a decimal bitset */
export const requireHeldPermissions = Effect.fnUntraced(function* (requester: GuildMember, permissions: string | undefined) {
  if (permissions !== undefined && !requester.permissions.has(BigInt(permissions))) return yield* denied();
});

/** Require a permission in the voice channel a member is connected to */
export const requireMemberVoicePermission = Effect.fnUntraced(function* (requester: GuildMember, memberId: string, permission: bigint) {
  const channelId = requester.guild.voiceStates.cache.get(memberId)?.channelId;
  if (channelId === undefined || channelId === null) return yield* denied();
  yield* requireChannelPermission(requester, channelId, permission);
});

/** Require a permission in the channel of an invite to the requester's guild */
export const requireInviteChannelPermission = Effect.fnUntraced(function* (requester: GuildMember, code: string, permission: bigint) {
  const client = yield* DiscordClient;
  const invite = yield* tryDiscord(() => client.fetchInvite(code));
  if (invite.guild?.id !== requester.guild.id || invite.channelId === null) return yield* denied();
  yield* requireChannelPermission(requester, invite.channelId, permission);
});

/** Require a permission in the channel of a webhook of the requester's guild, and in its thread when supplied */
export const requireWebhookPermission = Effect.fnUntraced(function* (requester: GuildMember, { webhookId, threadId }: { webhookId: string; threadId?: string | undefined }, permission: bigint) {
  const client = yield* DiscordClient;
  const webhook = yield* tryDiscord(() => client.fetchWebhook(webhookId));
  if (webhook.guildId !== requester.guild.id) return yield* denied();
  const webhookChannel = yield* requireChannelPermission(requester, webhook.channelId, permission);
  if (threadId === undefined) return;

  const thread = yield* requireChannelPermission(requester, threadId, permission);
  if (!thread.isThread() || thread.parentId !== webhookChannel.id) return yield* denied();
});

/** Require access to the channel hosting a scheduled event */
export const requireEventVisible = Effect.fnUntraced(function* (requester: GuildMember, eventId: string) {
  const event = yield* tryDiscord(() => requester.guild.scheduledEvents.fetch(eventId));
  if (event.channelId !== null) yield* requireChannelPermission(requester, event.channelId, 0n);
});

/** Require the permissions to manage a scheduled event in its current channel and in its new channel */
export const requireEventManager = Effect.fnUntraced(function* (requester: GuildMember, eventId: string, newChannelId: string | null | undefined) {
  const event = yield* tryDiscord(() => requester.guild.scheduledEvents.fetch(eventId));
  if (event.channelId !== null) {
    const voicePermission = event.entityType === GuildScheduledEventEntityType.StageInstance ? stageModerator : Flags.Connect;
    yield* requireChannelPermission(requester, event.channelId, Flags.ManageEvents | voicePermission);
  }

  if (newChannelId === undefined || newChannelId === null) return;
  const target = yield* requireChannelPermission(requester, newChannelId, Flags.ManageEvents);
  yield* requireDiscordChannelPermissions(requester, target, target.type === ChannelType.GuildStageVoice ? stageModerator : Flags.Connect);
});

export const getDiscordToolInputSchema = (tool: AnyDiscordTool) => tool.inputSchema as unknown as Schema.Struct<Schema.Struct.Fields>;

// A required guild ID is supplied by the reply's guild instead of the model:
const takesReplyGuildId = (tool: AnyDiscordTool) => {
  const guildId = getDiscordToolInputSchema(tool).fields.guildId;
  return guildId !== undefined && !SchemaAST.isOptional(guildId.ast);
};

export const getDiscordReplyToolInputSchema = (tool: AnyDiscordTool) => {
  const schema = getDiscordToolInputSchema(tool);
  return takesReplyGuildId(tool) ? Schema.Struct(Struct.omit(schema.fields, ["guildId"])) : schema;
};

export const resolveDiscordReplyToolInput = (tool: AnyDiscordTool, input: Record<string, unknown>, guildId: string) => {
  if (!takesReplyGuildId(tool)) return input;
  return { ...input, guildId };
};

/** List the tools offered to a member: with their guild permission, or their channel permission in at least one visible channel */
export const getOfferedDiscordToolNames = <Tools extends DiscordToolSet>(tools: Tools, member: GuildMember) => {
  const visibleChannels = member.guild.channels.cache
    .map((channel) => ({ channel, permissions: getDiscordChannelPermissions(member, channel) }))
    .filter(({ permissions }) => permissions.has(Flags.ViewChannel));

  const offeredTools = Object.entries(tools).filter(([, { permission }]) => {
    if ("guild" in permission) return hasGuildPermission(member, permission.guild);
    return visibleChannels.some(({ channel, permissions }) => permissions.has(channel.isThread() ? permission.thread ?? permission.channel : permission.channel));
  });
  return offeredTools.map(([name]) => name as keyof Tools & string);
};

/** Check that the requester may run a Discord tool with this decoded input */
export const authorizeDiscordTool = Effect.fnUntraced(function* (tool: AnyDiscordTool, input: Record<string, unknown>, requester: GuildMember) {
  // Validate the top-level Discord identifiers before checking targets (scheduled task IDs are UUIDs):
  for (const [key, value] of Object.entries(input)) {
    if (key.endsWith("Id") && key !== "taskId" && value !== undefined) yield* parseSnowflake(value);
  }

  // Reject other guilds and missing guild permissions:
  if (input.guildId !== undefined && input.guildId !== requester.guild.id) return yield* denied();
  if ("guild" in tool.permission && !hasGuildPermission(requester, tool.permission.guild)) return yield* denied();

  // Check the requester's permissions on the actual targets:
  if (tool.authorize !== undefined) yield* tool.authorize(input, requester);
});

/** Adapt the Discord tools offered for a message: mutations other than messages wait for the requester's approval */
export const toDiscordMessageTools = (tools: DiscordToolSet, { message, requester, approvalTimeoutMinutes = 1 }: { message: Message<true>; requester: GuildMember; approvalTimeoutMinutes?: number }) => {
  const messageTools: Record<string, AnyEffectTool<DiscordClient>> = {};
  const approvalTimeoutMs = approvalTimeoutMinutes * 60_000;
  const approvalTimeoutLabel = approvalTimeoutMinutes === 1 ? "one minute" : `${String(approvalTimeoutMinutes)} minutes`;
  const approveButtonId = "discord-approval:approve";
  const cancelButtonId = "discord-approval:cancel";

  for (const name of getOfferedDiscordToolNames(tools, requester)) {
    const tool: AnyDiscordTool | undefined = tools[name];
    if (tool === undefined) continue;

    // Withhold actions that need an approval from a bot, which cannot click the buttons:
    if (requester.user.bot && tool.approval !== null) continue;

    messageTools[name] = {
      description: tool.approval === null ? tool.description : `${tool.description} Runs only if the author of the target message approves it.`,
      inputSchema: getDiscordReplyToolInputSchema(tool),
      execute: (input: Record<string, unknown>, options: ToolExecutionOptions) => Effect.gen(function* () {
        // Restrict replies and attachments to the originating conversation:
        const isMessage = name === "discord_sendMessage" || name === "discord_sendReply";
        if (name === "discord_sendReply" && (input.channelId !== message.channelId || input.messageId !== message.id)) return yield* denied();
        if (name === "discord_sendMessage" && input.attachments !== undefined && input.channelId !== message.channelId) return yield* denied();

        // Answer in the originating channel without other checks:
        if (isMessage && input.channelId === message.channelId) {
          const result: unknown = yield* tool.execute(input, { ...options, requester });
          return result;
        }

        // Check the requester's permissions on every other target:
        const resolvedInput = resolveDiscordReplyToolInput(tool, input, message.guildId);
        yield* authorizeDiscordTool(tool, resolvedInput, requester);
        if (tool.approval === null) {
          const result: unknown = yield* tool.execute(resolvedInput, { ...options, requester });
          return result;
        }

        // Ask the requester to approve the action before the timeout:
        const expiresAtSeconds = Math.floor(((yield* Clock.currentTimeMillis) + approvalTimeoutMs) / 1000);
        const approvalText = tool.approval(resolvedInput, requester).slice(0, 3800);
        const embed = new EmbedBuilder().setTitle("Approbation requise").setDescription(dedent`
          ${approvalText}

          - 👤 Demande de <@${requester.id}>
          - ⏳ Expire <t:${String(expiresAtSeconds)}:R>
        `);
        const buttons = new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder().setCustomId(cancelButtonId).setLabel("Annuler").setStyle(ButtonStyle.Secondary),
          new ButtonBuilder().setCustomId(approveButtonId).setLabel("Approuver").setStyle(ButtonStyle.Success),
        );
        const approvalMessage = yield* tryDiscord(() => message.channel.send({ embeds: [embed], components: [buttons], allowedMentions: { parse: [] } }));

        // Close the request by replacing the expiry countdown with its outcome:
        const closeApproval = (outcome: string) => tryDiscord(() => approvalMessage.edit({
          embeds: [embed.setDescription(`${approvalText}\n\n- 👤 Demande de <@${requester.id}>\n- ${outcome}`)],
          components: [],
        })).pipe(Effect.ignore);

        // Wait for the requester's click, a timeout counting as no approval:
        const click = yield* tryDiscord(() => approvalMessage.awaitMessageComponent({
          componentType: ComponentType.Button,
          filter: (interaction) => interaction.user.id === requester.id,
          time: approvalTimeoutMs,
        })).pipe(Effect.option, Effect.onInterrupt(() => closeApproval("⏹️ Demande interrompue")));
        if (Option.isNone(click)) {
          yield* closeApproval("⌛ Demande expirée");
          return { status: "not_approved", reason: `<@${requester.id}> (the author of the target message) did not answer the approval request within ${approvalTimeoutLabel}, so the action was not executed.` };
        }
        if (click.value.customId === cancelButtonId) {
          yield* tryDiscord(() => click.value.deferUpdate()).pipe(Effect.ignore);
          yield* closeApproval("❌ Demande annulée");
          return { status: "refused", reason: `<@${requester.id}> (the author of the target message) refused this action in the approval request, so it was not executed. Do not retry it.` };
        }

        // Recheck the current permissions of the requester, then run the approved action:
        const result: unknown = yield* Effect.gen(function* () {
          yield* tryDiscord(() => click.value.deferUpdate());
          const approver = yield* tryDiscord(() => requester.guild.members.fetch({ user: requester.id, force: true }));
          yield* authorizeDiscordTool(tool, resolvedInput, approver);
          return yield* tool.execute(resolvedInput, { ...options, requester: approver });
        }).pipe(Effect.onError(() => closeApproval("⚠️ Échec de l'action")));
        yield* closeApproval("✅ Action approuvée et exécutée");
        return result;
      }),
    };
  }

  return messageTools;
};

/** Adapt the Discord tools offered for a scheduled task: every action checks the requester's permissions and runs without approval */
export const toDiscordScheduledTaskTools = (tools: DiscordToolSet, { requester, channelId }: { requester: GuildMember; channelId: string }) => {
  const taskTools: Record<string, AnyEffectTool<DiscordClient>> = {};

  for (const name of getOfferedDiscordToolNames(tools, requester)) {
    const tool: AnyDiscordTool | undefined = tools[name];
    if (tool === undefined || name === "discord_sendReply") continue;

    taskTools[name] = {
      description: tool.description,
      inputSchema: getDiscordReplyToolInputSchema(tool),
      execute: (input: Record<string, unknown>, options: ToolExecutionOptions) => Effect.gen(function* () {
        // Restrict attachments to the task channel:
        if (name === "discord_sendMessage" && input.attachments !== undefined && input.channelId !== channelId) return yield* denied();

        // Check the requester's permissions on every target, then run the action:
        const resolvedInput = resolveDiscordReplyToolInput(tool, input, requester.guild.id);
        yield* authorizeDiscordTool(tool, resolvedInput, requester);
        const result: unknown = yield* tool.execute(resolvedInput, { ...options, requester });
        return result;
      }),
    };
  }

  return taskTools;
};
