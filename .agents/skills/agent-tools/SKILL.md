---
name: agent-tools
description: MUST be loaded before adding, renaming or changing AI SDK tools in src/tools or wiring them into streamText. Covers tool naming, tool builders, Effect executors, explicit inputs and outputs, run-scoped state, and the conversion to AI SDK tools.
---

# Agent tools

Each tool group in `src/tools` exports a builder that returns a record of `effectTool({ description, inputSchema, execute })` definitions for one reply. Executors are Effects: [`toAiTools`](../../../src/utils/ai-tool.ts) converts the record into AI SDK tools that run in the reply's fiber context, so services, log annotations, spans and interruption follow the tool, and a tool failure reaches the model as its error message.

## Naming

The AI SDK and the model APIs accept only a flat list of tools, with no group or group description. The name prefix tells the model which group a tool belongs to.

- Name each tool `<group>_<action>`: a group prefix in camelCase starting with a lowercase letter, an underscore, then the action in camelCase, such as `discord_sendReply`, `sandbox_runCommand`, `githubPublic_readFile` or `web_fetch`.
- Use one prefix per integration or domain: `discord`, `discordMetric`, `aiMetric`, `file`, `sandbox`, `githubPublic`, `githubPrivate` and `web`. `githubPublic` tools only read public repositories through the API, and `githubPrivate` tools give access to the repositories where the GitHub App is installed. `discordMetric` tools (`discord-metric.ts`) read guild statistics, and `aiMetric` tools (`ai-metric.ts`) read the bot's AI conversations and model usage across guilds. Keep a prefix when a group spans several modules, such as `scheduled-task.ts` and `scheduled-task-note.ts` with `task`. Add a new prefix only for a new domain.
- Name the group each prefix belongs to in `getToolGroup` of [tool-loader.helper.ts](../../../src/tools/tool-loader.helper.ts) and describe it in `tools_load` of [tool-loader.ts](../../../src/tools/tool-loader.ts) when its tools are offered only once loaded, such as `github` for `githubPublic` and `githubPrivate`, or `metric` for `discordMetric` and `aiMetric`.
- Do not repeat the group in the action: `sandbox_readFile`, not `sandbox_readSandboxFile`.
- Update every reference when renaming a tool: prompts, other tools' descriptions, permission rules, tests, skills and synthetic tool calls such as `discord_getReplyContext`.

## Patterns

- Export one `make<Domain>Tools` builder per module, even when it takes no parameter yet. Use `Effect.fn("make<Domain>Tools")` when the builder needs services, and a plain function otherwise.
- Pass request-specific data, such as the guild ID or the conversation attachments, as builder parameters. Keep state that only one group's tools share during a reply, such as created sandbox IDs, inside its builder, and release what the group created with `Effect.addFinalizer`: the builder runs in the reply's scope.
- Keep tool groups independent. Pass data from one tool to another through the model, with IDs returned in tool results, such as `{ sandboxId }` when creating a sandbox.
- Pass files between tools by `fileId`, as described in [conversation-files](../conversation-files/SKILL.md).
- Define each input with `Schema` and keep descriptions on the field schemas.
- Fail with a tagged error whose message tells the model what went wrong, such as `return yield* new DiscordToolError({ message: "Channel not found" })`.
- Build the tools of a reply in [ai-reply.ts](../../../src/triggers/ai-reply.ts) and convert them once with `toAiTools`. Apply [Discord tool permission rules](../discord-tools/SKILL.md) independently of the model's choices.

```ts
export const makeExampleTools = Effect.fn("makeExampleTools")(function* ({ guildId }: { guildId: string }) {
  const postgres = yield* Postgres;

  return {
    example_getByName: effectTool({
      description: "Get the example of the current guild.",
      inputSchema: Schema.Struct({ name: Schema.String.annotate({ description: "Example name" }) }),
      execute: ({ name }) => tryPostgres(() => postgres.select().from(tableExample).where(and(eq(tableExample.guildId, guildId), eq(tableExample.name, name)))),
    }),
  };
});
```

## Constraints

- MUST keep each tool's input and output explicit. Chain operations through tool results and subsequent model calls.
- MUST create builder state per reply. NEVER keep run-scoped data in module state or in a global registry.
- NEVER convert a tool to the AI SDK format outside `toAiTools`, and NEVER call `Effect.runPromise` inside an executor.
