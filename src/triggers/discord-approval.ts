import { tryDiscord } from "#/integrations/discord.client";
import { discordApprovalApplyButtonId, discordApprovalCancelButtonId, executeApprovedDiscordAction } from "#/integrations/discord.helper-approval";
import { Postgres, tryPostgres } from "#/integrations/postgres.client";
import { tableToolWaitingApproval } from "#/tables/tool-waiting-approval.table";
import { makeDiscordTools } from "#/tools/discord";
import { trigger } from "#/utils/trigger";
import { EmbedBuilder, MessageFlags } from "discord.js";
import { and, eq } from "drizzle-orm";
import { DateTime, Effect } from "effect";

export const discordApprovalTrigger = Effect.all([
  trigger.discordEvent({
    eventName: "interactionCreate",
    handler: (interaction) => Effect.gen(function* () {
      // Accept approval buttons in a server:
      if (!interaction.isButton() || (interaction.customId !== discordApprovalApplyButtonId && interaction.customId !== discordApprovalCancelButtonId)) return;
      const { guild, message, user } = interaction;
      if (guild === null) return;

      // Claim the request once and only for its author:
      const postgres = yield* Postgres;
      yield* tryDiscord(() => interaction.deferUpdate());
      const [approval] = yield* tryPostgres(() => postgres.delete(tableToolWaitingApproval).where(and(
        eq(tableToolWaitingApproval.validatingMessageId, message.id),
        eq(tableToolWaitingApproval.channelId, message.channelId),
        eq(tableToolWaitingApproval.requesterMember, user.id),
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
      if (interaction.customId === discordApprovalCancelButtonId) {
        yield* tryDiscord(() => approvalMessage.edit({ embeds: [embed.setFooter({ text: "Demande annulée" })], components: [] }));
        return;
      }

      // Report an interrupted plan on the approval message, whatever the failure:
      const interruptPlan = (text: string) => Effect.onError(() => tryDiscord(() => approvalMessage.edit({ embeds: [embed.setFooter({ text })], components: [] })).pipe(Effect.ignore));

      // Reload the requester and recheck permissions as each action runs:
      const member = yield* tryDiscord(() => guild.members.fetch({ user: user.id, force: true })).pipe(
        interruptPlan("Plan interrompu · Impossible de vérifier le membre demandeur."),
      );
      const tools = yield* makeDiscordTools();
      let completed = 0;
      for (const { toolName, input } of approval.actions) {
        yield* executeApprovedDiscordAction(tools, toolName, input, member, `${approval.id}-${String(completed)}`).pipe(
          interruptPlan(`Plan interrompu · ${String(completed)}/${String(approval.actions.length)} actions exécutées. Arrêt sur ${toolName}.`),
        );
        completed += 1;
      }

      yield* tryDiscord(() => approvalMessage.edit({ embeds: [embed.setFooter({ text: "Demande validée" })], components: [] }));
    }),
  }),
], { discard: true });
