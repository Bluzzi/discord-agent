import type { AnyDiscordTool } from "#/integrations/discord.helper-permissions";
import type { GuildMember } from "discord.js";
import { DiscordPermissionDenied } from "#/integrations/discord.helper";
import { authorizeDiscordTool, getDiscordToolInputSchema } from "#/integrations/discord.helper-permissions";
import { Effect, Schema } from "effect";

export const discordApprovalApplyButtonId = "discord-approval:apply";
export const discordApprovalCancelButtonId = "discord-approval:cancel";
export const discordApprovalTitle = "Actions Discord";

export const validateDiscordApprovalAction = Effect.fn("validateDiscordApprovalAction")(function* (
  tools: Record<string, AnyDiscordTool>,
  name: string,
  input: unknown,
  requester: GuildMember,
) {
  // Accept only the Discord tools that require approval:
  const tool: AnyDiscordTool | undefined = Object.hasOwn(tools, name) ? tools[name] : undefined;
  if (tool === undefined) return yield* new DiscordPermissionDenied({ message: "Unknown Discord action" });
  if (!tool.requiresApproval) return yield* new DiscordPermissionDenied({ message: "This Discord action does not go through approval" });

  // Decode the exact input and check the requester's permissions, Discord tool schemas need no decoding services:
  const inputSchema = getDiscordToolInputSchema(tool) as unknown as Schema.Decoder<Record<string, unknown>>;
  const decodedInput = yield* Schema.decodeUnknownEffect(inputSchema)(input);
  yield* authorizeDiscordTool(tool, decodedInput, requester);
  return decodedInput;
});

export const executeApprovedDiscordAction = Effect.fn("executeApprovedDiscordAction")(function* (
  tools: Record<string, AnyDiscordTool>,
  name: string,
  input: unknown,
  requester: GuildMember,
  toolCallId: string,
) {
  // Revalidate the approved input and execute the tool:
  const validatedInput = yield* validateDiscordApprovalAction(tools, name, input, requester);
  const tool = tools[name];
  if (tool === undefined) return;
  yield* tool.execute(validatedInput, { toolCallId, messages: [], context: undefined, requester });
});
