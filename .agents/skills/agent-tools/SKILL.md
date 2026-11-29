---
name: agent-tools
description: MUST be loaded before adding or changing AI SDK tools in src/tools or wiring them into streamText. Covers tool builders, Effect executors, explicit inputs and outputs, run-scoped state, and the conversion to AI SDK tools.
---

# Agent tools

Each tool group in `src/tools` exports a builder that returns a record of `effectTool({ description, inputSchema, execute })` definitions for one reply. Executors are Effects: [`toAiTools`](../../../src/utils/ai-tool.ts) converts the record into AI SDK tools that run in the reply's fiber context, so services, log annotations, spans and interruption follow the tool, and a tool failure reaches the model as its error message.

## Patterns

- Export one `make<Domain>Tools` builder per module, even when it takes no parameter yet. Use `Effect.fn("make<Domain>Tools")` when the builder needs services, and a plain function otherwise.
- Pass request-specific data, such as the guild ID or the conversation attachments, as builder parameters. Keep state that only one group's tools share during a reply, such as created sandbox IDs, inside its builder, and release what the group created with `Effect.addFinalizer`: the builder runs in the reply's scope.
- Keep tool groups independent. Pass data from one tool to another through the model, with IDs returned in tool results, such as `{ sandboxId }` when creating a sandbox.
- Pass files between tools by `fileId`, as described in [conversation-files](../conversation-files/SKILL.md).
- Define each input with `Schema` and keep descriptions on the field schemas.
- Fail with a tagged error whose message tells the model what went wrong, such as `return yield* new DiscordToolError({ message: "Channel not found" })`.
- Build the tools of a reply in [message-create.djs-event.ts](../../../src/triggers/message-create.djs-event.ts) and convert them once with `toAiTools`. Apply [Discord tool permission rules](../discord-tools/SKILL.md) independently of the model's choices.

```ts
export const makeExampleTools = Effect.fn("makeExampleTools")(function* ({ guildId }: { guildId: string }) {
  const postgres = yield* Postgres;

  return {
    getExample: effectTool({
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
