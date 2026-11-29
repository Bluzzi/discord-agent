import type { DiscordClient } from "#/integrations/discord.client";
import type { AnyEffectTool } from "#/utils/ai-tool";
import type { GuildMember, Message } from "discord.js";
import { tryDiscord } from "#/integrations/discord.client";
import { discordApprovalApplyButtonId, discordApprovalCancelButtonId, discordApprovalTitle, validateDiscordApprovalAction } from "#/integrations/discord.helper-approval";
import { getDiscordReplyToolInputSchema, getOfferedDiscordToolNames, resolveDiscordReplyToolInput } from "#/integrations/discord.helper-permissions";
import { Postgres, tryPostgres } from "#/integrations/postgres.client";
import { tableToolWaitingApproval } from "#/tables/tool-waiting-approval.table";
import { makeDiscordTools } from "#/tools/discord";
import { effectTool } from "#/utils/ai-tool";
import dedent from "dedent";
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder } from "discord.js";
import { lt } from "drizzle-orm";
import { DateTime, Effect, Schema } from "effect";

export class DiscordApprovalError extends Schema.TaggedError<DiscordApprovalError>()("DiscordApprovalError", { message: Schema.String, cause: Schema.Defect() }) {}

export const makeDiscordApprovalTools = Effect.fn("makeDiscordApprovalTools")(function* ({ message, requester }: {
  message: Message<true>;
  requester: GuildMember;
}): Effect.fn.Return<Record<string, AnyEffectTool<DiscordClient | Postgres>>, never, DiscordClient> {
  const approvalLifetimeMs = 15 * 60_000;

  // Accept only the mutations available to the requester, without the guild ID supplied by the reply:
  const tools = yield* makeDiscordTools();
  const actionNames = getOfferedDiscordToolNames(tools, requester).filter((name) => tools[name].requiresApproval);
  if (actionNames.length === 0) return {};
  const actions = actionNames.map((name) => Schema.Struct({
    toolName: Schema.Literal(name),
    input: getDiscordReplyToolInputSchema(tools[name]).annotate({ description: tools[name].description }),
  }));

  return {
    discord_proposeActions: effectTool({
      description: "Ask the requesting member to approve Discord actions, including creations, updates and deletions. Submit all intended changes in execution order. Returns immediately with an approval message URL. The actions are still pending.",
      inputSchema: Schema.Struct({
        actions: Schema.Array(Schema.Union(actions)).check(Schema.isMinLength(1), Schema.isMaxLength(10)),
        summary: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000)).annotate({ description: dedent`
          Résume en français, en un seul paragraphe de texte simple, ce que les actions vont changer et sur quelles cibles. Regroupe les actions identiques en citant leurs cibles dans la phrase.
          Identifie les cibles d’après les paramètres de chaque action et le contexte. Avec les identifiants exacts, utilise <@USER_ID> pour un utilisateur ou un membre, <#CHANNEL_ID> pour un salon textuel, vocal ou un fil, et <@&ROLE_ID> pour un rôle. Pour un message, utilise son lien Discord si tu peux le former avec les identifiants exacts du serveur, du salon et du message.
          Quand la cible ne se prête pas à une mention ou à un lien, comme un serveur, une invitation, un webhook, un sticker, un événement ou une règle AutoMod, indique son nom, son code ou son identifiant connu. Précise les paramètres qui changent l’effet de l’action, comme une destination, une durée, une permission, une quantité ou une nouvelle valeur.
          Décris uniquement les actions prévues. Omet le statut de la demande, la procédure d’approbation et les boutons, qui figurent déjà dans l’embed.
          Utilise uniquement des références et des détails connus. Présente les liens utiles sous la forme [libellé](https://example.com).

          Discord also supports native message syntax:
          - User mentions (<@USER_ID>), channel or thread links (<#CHANNEL_ID>), and role mentions (<@&ROLE_ID>).
          - Custom emoji (<:name:EMOJI_ID>) and animated custom emoji (<a:name:EMOJI_ID>).
          - Slash command links (</command:COMMAND_ID>, </command subcommand:COMMAND_ID>, or </command group subcommand:COMMAND_ID>).
          - Localized timestamps (<t:UNIX_SECONDS:f>) and relative timestamps (<t:UNIX_SECONDS:R>).
        ` }),
      }),
      execute: ({ actions: proposedActions, summary }) => Effect.gen(function* () {
        // Validate every action with the guild ID of the reply before presenting them:
        const postgres = yield* Postgres;
        const validatedActions = yield* Effect.forEach(proposedActions, ({ toolName, input }) => Effect.gen(function* () {
          const resolvedInput = resolveDiscordReplyToolInput(tools[toolName], input, message.guildId);
          return { toolName, input: yield* validateDiscordApprovalAction(tools, toolName, resolvedInput, requester) };
        }), { concurrency: "unbounded" });

        // Build the approval message with the exact action parameters:
        const now = DateTime.toDateUtc(yield* DateTime.now);
        const expiresAt = new Date(now.getTime() + approvalLifetimeMs);
        const overview = dedent`
          - 👤 Demande de <@${requester.id}>

          ${summary.trim().replace(/\s*[\r\n]+\s*/gu, " ")}
        `;
        const parameters = JSON.stringify(validatedActions, null, 2);
        const inlineDescription = `${overview}\n\n\`\`\`json\n${parameters.replaceAll("`", "\\u0060")}\n\`\`\``;
        const inline = inlineDescription.length <= 4096;
        // The pending status is a field, which the approval handler removes once the request ends:
        const embed = new EmbedBuilder()
          .setTitle(discordApprovalTitle)
          .setDescription(inline ? inlineDescription : `${overview}\n\nLe détail des actions figure dans le fichier joint, dans l’ordre d’exécution.`)
          .setFields({ name: "En attente d’approbation", value: `⏳ Expire <t:${String(Math.floor(expiresAt.getTime() / 1000))}:R>` });
        const buttons = new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder().setCustomId(discordApprovalCancelButtonId).setLabel("Annuler").setStyle(ButtonStyle.Secondary),
          new ButtonBuilder().setCustomId(discordApprovalApplyButtonId).setLabel("Approuver").setStyle(ButtonStyle.Success),
        );

        // Remove expired requests and send the new approval message:
        yield* tryPostgres(() => postgres.delete(tableToolWaitingApproval).where(lt(tableToolWaitingApproval.expiresAt, now)));
        const approvalMessage = yield* tryDiscord(() => message.channel.send({
          embeds: [embed],
          components: [buttons],
          files: inline ? [] : [{ attachment: Buffer.from(parameters), name: "parametres-des-actions.json" }],
          allowedMentions: { parse: [] },
        }));

        // Save the request or remove the message if it cannot be approved:
        yield* tryPostgres(() => postgres.insert(tableToolWaitingApproval).values({
          requesterMember: requester.id,
          validatingMessageId: approvalMessage.id,
          channelId: message.channelId,
          actions: validatedActions,
          expiresAt,
        })).pipe(
          Effect.tapError(() => tryDiscord(() => approvalMessage.delete()).pipe(
            Effect.catch(() => Effect.logWarning(`Could not delete Discord approval message ${approvalMessage.id}`)),
          )),
          Effect.mapError((cause) => new DiscordApprovalError({ message: "Could not save the Discord approval request", cause })),
        );

        return { status: "waiting_approval" as const, approvalMessageUrl: approvalMessage.url };
      }),
    }),
  };
});
