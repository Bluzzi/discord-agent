import type { StepResult, ToolSet } from "ai";
import { toolGroup } from "#/tools/tool-loader";
import { Schema } from "effect";

const isToolLoaderOutput = Schema.is(Schema.Struct({ loadedGroup: toolGroup }));

// Name the group a tool belongs to when it is offered only once loaded, keeping the Discord message tools always offered:
const getToolGroup = (toolName: string) => {
  if (toolName === "discord_sendReply" || toolName === "discord_sendMessage") return null;
  if (toolName.startsWith("discord_")) return "discord";
  if (toolName.startsWith("githubPublic_") || toolName.startsWith("githubPrivate_")) return "github";
  if (toolName.startsWith("discordMetric_") || toolName.startsWith("aiMetric_")) return "metric";
  return null;
};

/** List the tools offered for the next step: those outside a group, and those of the groups loaded with tools_load */
export const getActiveToolNames = (tools: Record<string, unknown>, steps: readonly StepResult<ToolSet>[]) => {
  const loadedGroups = new Set(steps.flatMap((step) => step.toolResults.flatMap((toolResult) => {
    const output: unknown = toolResult.output;
    return toolResult.toolName === "tools_load" && isToolLoaderOutput(output) ? [output.loadedGroup] : [];
  })));

  return Object.keys(tools).filter((toolName) => {
    const group = getToolGroup(toolName);
    return group === null || loadedGroups.has(group);
  });
};
