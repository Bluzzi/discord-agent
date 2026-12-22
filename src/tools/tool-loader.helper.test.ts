import type { StepResult, ToolSet } from "ai";
import { assert, describe, it } from "@effect/vitest";
import { getActiveToolNames } from "#/tools/tool-loader.helper";

const tools = {
  discord_sendReply: {},
  discord_sendMessage: {},
  discord_banMember: {},
  githubPublic_readFile: {},
  githubPrivate_cloneRepo: {},
  discordMetric_countMessages: {},
  aiMetric_getModelUsage: {},
  web_fetch: {},
  tools_load: {},
};

const loadStep = (output: unknown) => ({ toolResults: [{ toolName: "tools_load", output }] }) as unknown as StepResult<ToolSet>;

describe("tool loader", () => {
  it("offers only the tools outside a group before any load", () => {
    assert.deepStrictEqual(getActiveToolNames(tools, []), ["discord_sendReply", "discord_sendMessage", "web_fetch", "tools_load"]);
  });

  it("offers the tools of each loaded group", () => {
    assert.deepStrictEqual(getActiveToolNames(tools, [loadStep({ loadedGroup: "github" })]), ["discord_sendReply", "discord_sendMessage", "githubPublic_readFile", "githubPrivate_cloneRepo", "web_fetch", "tools_load"]);
    assert.deepStrictEqual(getActiveToolNames(tools, [loadStep({ loadedGroup: "metric" })]), ["discord_sendReply", "discord_sendMessage", "discordMetric_countMessages", "aiMetric_getModelUsage", "web_fetch", "tools_load"]);
    assert.deepStrictEqual(getActiveToolNames(tools, [loadStep({ loadedGroup: "github" }), loadStep({ loadedGroup: "discord" }), loadStep({ loadedGroup: "metric" })]), Object.keys(tools));
  });

  it("ignores an unexpected output", () => {
    assert.deepStrictEqual(getActiveToolNames(tools, [loadStep({ loadedGroup: "unknown" })]), getActiveToolNames(tools, []));
  });
});
