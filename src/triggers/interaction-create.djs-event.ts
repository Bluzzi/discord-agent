import type { DiscordApprovalAction } from "#/tools/discord-approval";
import type { GuildMember, SendableChannels } from "discord.js";
import { tryDiscord } from "#/integrations/discord.client";
import { executeApprovedDiscordAction, validateDiscordApprovalAction } from "#/integrations/discord.helper-permissions";
import { Postgres, tryPostgres } from "#/integrations/postgres.client";
import { makeRailwaySession } from "#/integrations/railway.helper";
import { tableWaitingApproval } from "#/tables/waiting-approval.table";
import { makeDiscordTools } from "#/tools/discord";
import { trigger } from "#/utils/trigger";
import dedent from "dedent";
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, MessageFlags } from "discord.js";
import { and, eq, lt } from "drizzle-orm";
import { DateTime, Effect, Schema } from "effect";

const applyButtonId = "discord-approval:apply";
const cancelButtonId = "discord-approval:cancel";
const approvalLifetimeMs = 15 * 60_000;

export class DiscordApprovalError extends Schema.TaggedError<DiscordApprovalError>()("DiscordApprovalError", { message: Schema.String, cause: Schema.Defect() }) {}

export const requestDiscordApproval = Effect.fn("requestDiscordApproval")(function* (
  channel: SendableChannels,
  requester: GuildMember,
  proposedActions: DiscordApprovalAction[],
  summary: string,
) {
  // Validate all proposed actions before presenting them:
  const postgres = yield* Postgres;
  const tools = yield* makeDiscordTools({ railway: yield* makeRailwaySession() });
  const actions = yield* Effect.forEach(proposedActions, ({ toolName, input }) => Effect.gen(function* () {
    const validatedInput = yield* validateDiscordApprovalAction(tools, toolName, input, requester);
    return { toolName, input: validatedInput };
  }), { concurrency: "unbounded" });

  // Build the approval message with the exact action parameters:
  const now = DateTime.toDateUtc(yield* DateTime.now);
  const expiresAt = new Date(now.getTime() + approvalLifetimeMs);
  const overview = dedent`
    - 👤 Demande de <@${requester.id}>, en attente de son approbation
    - ⏳ Expire <t:${Math.floor(expiresAt.getTime() / 1000)}:R>

    ${summary}
  `;
  const parameters = JSON.stringify(actions, null, 2);
  const inlineDescription = `${overview}\n\n\`\`\`json\n${parameters.replaceAll("`", "\\u0060")}\n\`\`\``;
  const inline = inlineDescription.length <= 4096;
  const embed = new EmbedBuilder()
    .setTitle("Actions Discord")
    .setDescription(inline ? inlineDescription : `${overview}\n\nLe détail des actions figure dans le fichier joint, dans l’ordre d’exécution.`);
  const buttons = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(cancelButtonId).setLabel("Annuler").setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(applyButtonId).setLabel("Approuver").setStyle(ButtonStyle.Success),
  );

  // Remove expired requests and send the new approval message:
  yield* tryPostgres(() => postgres.delete(tableWaitingApproval).where(lt(tableWaitingApproval.expiresAt, now)));
  const message = yield* tryDiscord(() => channel.send({
    embeds: [embed],
    components: [buttons],
    files: inline ? [] : [{ attachment: Buffer.from(parameters), name: "parametres-des-actions.json" }],
    allowedMentions: { parse: [] },
  }));

  // Save the request or remove the message if it cannot be approved:
  yield* tryPostgres(() => postgres.insert(tableWaitingApproval).values({
    requesterMember: requester.id,
    validatingMessageId: message.id,
    channelId: channel.id,
    actions,
    expiresAt,
  })).pipe(
    Effect.tapError(() => tryDiscord(() => message.delete()).pipe(
      Effect.catch(() => Effect.logWarning(`Could not delete Discord approval message ${message.id}`)),
    )),
    Effect.mapError((cause) => new DiscordApprovalError({ message: "Could not save the Discord approval request", cause })),
  );

  return { status: "waiting_approval" as const, approvalMessageUrl: message.url };
});

export const interactionCreateTrigger = trigger.discordEvent({
  eventName: "interactionCreate",
  handler: (interaction) => Effect.gen(function* () {
    // Accept approval buttons in a server:
    if (!interaction.isButton() || (interaction.customId !== applyButtonId && interaction.customId !== cancelButtonId)) return;
    const { guild, message, user } = interaction;
    if (guild === null) return;

    // Claim the request once and only for its author:
    const postgres = yield* Postgres;
    yield* tryDiscord(() => interaction.deferUpdate());
    const [approval] = yield* tryPostgres(() => postgres.delete(tableWaitingApproval).where(and(
      eq(tableWaitingApproval.validatingMessageId, message.id),
      eq(tableWaitingApproval.channelId, message.channelId),
      eq(tableWaitingApproval.requesterMember, user.id),
    )).returning());
    if (approval === undefined) {
      yield* tryDiscord(() => interaction.followUp({ content: "Cette demande est indisponible ou vous n’en êtes pas l’auteur.", flags: MessageFlags.Ephemeral }));
      return;
    }

    // Reject edited, expired or cancelled plans:
    const approvalMessage = yield* tryDiscord(() => message.fetch());
    if (approvalMessage.editedTimestamp !== null) {
      yield* tryDiscord(() => approvalMessage.edit({
        embeds: [new EmbedBuilder().setTitle("Actions Discord").setDescription("Le message d’approbation a été modifié.").setFooter({ text: "Demande annulée" })],
        components: [],
      }));
      return;
    }
    const embed = new EmbedBuilder(approvalMessage.embeds[0]?.toJSON()).setTitle("Actions Discord").setFields();
    const description = embed.data.description;
    if (description !== undefined) {
      embed.setDescription(description.replace(/^(- 👤 Demande de <@\d+>), en attente de son approbation\n- ⏳ Expire <t:\d+:R>/u, "$1"));
    }
    const now = yield* DateTime.now;
    if (approval.expiresAt.getTime() <= DateTime.toEpochMillis(now)) {
      yield* tryDiscord(() => approvalMessage.edit({ embeds: [embed.setFooter({ text: "Demande expirée" })], components: [] }));
      return;
    }
    if (interaction.customId === cancelButtonId) {
      yield* tryDiscord(() => approvalMessage.edit({ embeds: [embed.setFooter({ text: "Demande annulée" })], components: [] }));
      return;
    }

    // Report an interrupted plan on the approval message, whatever the failure:
    const interruptPlan = (text: string) => Effect.onError(() => tryDiscord(() => approvalMessage.edit({ embeds: [embed.setFooter({ text })], components: [] })).pipe(Effect.ignore));

    // Reload the requester and recheck permissions as each action runs:
    const member = yield* tryDiscord(() => guild.members.fetch({ user: user.id, force: true })).pipe(
      interruptPlan("Plan interrompu · Impossible de vérifier le membre demandeur."),
    );
    const tools = yield* makeDiscordTools({ railway: yield* makeRailwaySession() });
    let completed = 0;
    for (const { toolName, input } of approval.actions) {
      yield* executeApprovedDiscordAction(tools, toolName, input, member, `${approval.id}-${String(completed)}`).pipe(
        interruptPlan(`Plan interrompu · ${String(completed)}/${String(approval.actions.length)} actions exécutées. Arrêt sur ${toolName}.`),
      );
      completed += 1;
    }

    yield* tryDiscord(() => approvalMessage.edit({ embeds: [embed.setFooter({ text: "Demande validée" })], components: [] }));
  }),
});
