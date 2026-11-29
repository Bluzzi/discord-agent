import type { DiscordToolName, DiscordTools } from "#/tools/discord";
import type { Effect } from "effect";
import { getDiscordReplyToolInputSchema, resolveDiscordReplyToolInput } from "#/tools/discord";
import { effectTool } from "#/utils/ai-tool";
import dedent from "dedent";
import { Schema } from "effect";

export type DiscordApprovalAction = { toolName: DiscordToolName; input: Record<string, unknown> };
export type RequestApproval<E, R> = (actions: DiscordApprovalAction[], summary: string) => Effect.Effect<{ status: "waiting_approval"; approvalMessageUrl: string }, E, R>;

export const makeDiscordApprovalTools = <E, R>({ tools, actionNames, guildId, requestApproval }: {
  tools: DiscordTools;
  actionNames: readonly [DiscordToolName, ...DiscordToolName[]];
  guildId: string;
  requestApproval: RequestApproval<E, R>;
}) => {
  // Accept only the mutations available to the requesting member, without the guild ID supplied by the reply:
  const actions = actionNames.map((name) => Schema.Struct({
    toolName: Schema.Literal(name),
    input: getDiscordReplyToolInputSchema(tools, name).annotate({ description: tools[name].description }),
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
      execute: ({ actions: proposedActions, summary }) => {
        // Store the resolved guild ID with each action for approval-time validation:
        const resolvedActions = proposedActions.map(({ toolName, input }) => ({
          toolName,
          input: resolveDiscordReplyToolInput(tools, toolName, input, guildId),
        }));
        return requestApproval(resolvedActions, summary.trim().replace(/\s*[\r\n]+\s*/gu, " "));
      },
    }),
  };
};
