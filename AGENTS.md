# Discord Agent

Discord Agent is a conversational bot. Mention it to get a concise answer that follows the conversation and uses Discord Markdown for links, mentions, and code.

Consult [README.md](README.md) for details about the bot's features and service architecture, including cloud infrastructure and external services.

## Learning more about Effect

This repository uses the Effect Typescript library.

Before writing any Effect code, first read `node_modules/effect/AGENTS.md`
**completely**, and follow the links in the file when required.

If you need to learn more about particular Effect APIs and concepts that the
guide doesn't cover, search through the source code in `node_modules/effect/src`.

## Effect conventions

- **Run everything inside the application runtime.** [src/main.ts](src/main.ts) builds the service layers once and runs with `NodeRuntime.runMain`. Never call `Effect.runPromise` or `Effect.runSync` inside application code. Cross into Effect only at a callback that an SDK invokes, by capturing the caller's context with `Effect.runPromiseWith`, `Effect.runSyncWith` or `Effect.runForkWith` (see `toAiTools` in [src/utils/ai-tool.ts](src/utils/ai-tool.ts)).
- **Write reusable functions with `Effect.fn("name")` and inline code with `Effect.gen`.** Use `Effect.fnUntraced` only for small internal helpers in hot paths.
- **Validate with `Schema` from `effect`.** Convert a tool input schema with `toAiSchema` from [src/utils/schema.ts](src/utils/schema.ts), which aligns the JSON Schema sent to the model. Never import `zod`: it stays installed only as a peer dependency of the AI SDK.
- **Use the Effect modules for configuration, logs, time and schedules.** Read variables with `yield* env.NAME` from [src/utils/env.ts](src/utils/env.ts), log with `Effect.logInfo`, `Effect.logWarning` and `Effect.logError`, read the time with `DateTime.now` or `Clock`, and repeat work with `Schedule`.
- **Bound every external call and retry only idempotent reads.** Each `tryX` wrapper of an integration applies its timeout, except `tryDiscord` because Discord.js already bounds and retries its calls. Pipe `retryTransient` from [src/utils/retry.ts](src/utils/retry.ts) on reads whose error exposes `retryable`. Never retry a mutation such as a ban, a message or a write.

## Feature requirements

- Start an AI response when the message explicitly `@` mentions the bot or replies directly to a message from the bot. A direct reply is sufficient with or without Discord's automatic reply ping. Role mentions and `@everyone` are insufficient on their own.
- Change prompts sent to the model only when the user explicitly requests the change. When adding or updating a tool, keep its model-facing descriptions and schema text as concise and direct as possible. Preserve the bot's behavior unless the user explicitly requests a behavior change.

## Development approach

- Be ultra-pragmatic: never over-engineer, never build anything that was not asked for, always prefer absolute simplicity.
- Read the existing code before implementing: rely on the content of the files and folders mentioned in the request, and search the codebase for similar examples to follow their syntax, structure and logic.
- If something extra genuinely deserves to be added (technical, security, optimization or clarity reasons) but is not part of the request and requires more code than asked: do not implement it, recommend it to the user instead and let them decide.

## Code rules

- **Fail with typed errors and let them propagate.** Define failures with `Schema.TaggedError` and raise them with `return yield* new SomeError(...)`. NEVER `throw` inside an Effect generator: a thrown value becomes a defect that skips `catchTag`, `tapError` and `catch`. Handle failures as high as possible in the existing trigger `onError`, cron logger or tool adapter. Catch locally only when the current operation can recover, clean up partial work, or report a specific outcome, and prefer `Effect.onError`, `Effect.ensuring` or `Effect.acquireRelease` for cleanup.
- **Keep the full workflow in the function that implements it (*locality of behavior*).** Write the steps in execution order. A long function is fine if it reads clearly from top to bottom. Extract a function only when a genuinely generic utility is essential or a technical constraint requires it. Length alone is insufficient reason to extract a block.
- **Use guard clauses (*early return*, *fail fast*).** Handle cases that interrupt the flow as soon as you detect them, using `return`, `return yield* new SomeError(...)`, `continue`, or `break`. Keep the happy path at the outermost indentation level, avoid `else` and `else if`, and end the function with its intended result or action.
- **Name intermediate values when the name adds meaning.** Introduce a `const` when its name clarifies what the result represents or when several steps use the same value. Keep short, obvious expressions inline. A multi-step calculation can stay in the function as a sequence of statements.
- **Prefer duplication to premature abstraction (*AHA*, *Avoid Hasty Abstractions*).** Keep separate implementations for behaviors that can evolve independently. Similar blocks can stay duplicated. Avoid merging them behind a `mode`, `variant`, or `isEdit` parameter.
- **Expose each dependency as an Effect service.** Each `<integration>.client.ts` defines a `Context.Service` whose value is the configured SDK instance, a static `layer` that reads its configuration and manages its lifecycle, its tagged error, and a `tryX` wrapper that maps rejections to that error. Get the instance with `yield* Service` where the feature is implemented and call its API directly inside `tryX`. Shared workflows on top of the services, such as table helpers, are `Effect.fn` functions or services with methods.
- **Import shared values where they are used.** Import shared constants, utilities, and services in the module that uses them, and get services with `yield*` instead of passing them through functions that only forward them. Use props and parameters for inputs supplied by the caller, such as request-specific data.
- **Type the contracts and let TypeScript infer the details.** Annotate signatures when the type expresses a contract the implementation must satisfy. Let TypeScript infer local variable types when their initializers provide enough information. Check explicitly for `null` or `undefined` when that is how the API represents absence.
- **Structure functions around clear intent.** Introduce each logical block with a short English comment that describes its purpose and ends with a colon, such as `// Check whether the item is already archived:`. Use English names that say what each value represents, such as `totalProducts` or `passwordIsValid`.

## Continuous Integration

Run these commands after changing code and fix any errors they report.

- `pnpm run ts:check`
- `pnpm run lint:fix`
- `pnpm run test`

## Stack

- The project uses TypeScript, Node and pnpm, with Effect (`effect`, `@effect/platform-node`) for services, typed errors, concurrency, resources and scheduling. It uses Discord.js (`discord.js`) to interact with Discord. [Effect documentation](https://effect.website/docs) · [Discord.js documentation](https://discordjs.dev/docs/packages/discord.js/main)
- Vercel AI SDK (`ai`) handles AI generation and tool calling. Model calls go through OpenRouter, or through Vercel AI Gateway (Token Pass) when `AI_GATEWAY_API_KEY` is set. [AI SDK documentation](https://ai-sdk.dev/docs/getting-started/nodejs) · [OpenRouter documentation](https://openrouter.ai/docs/quickstart)
- Use Effect `Schema` to define schemas for AI interactions, such as tool inputs, and wherever else runtime validation is needed. For responses with a reliable contract, such as those from a trusted API SDK, rely on the SDK's types unless there is a specific reason to validate at runtime.
- Tests use Vitest with `@effect/vitest` (`it.effect`, `TestClock`). Place a test next to its module as `<module>.test.ts` and keep it to logic that runs without Discord, the model or external APIs.
- The `webfetch` and `websearch` tools follow OpenCode's implementations. Use OpenCode as the preferred open-source reference when maintaining these tools. [OpenCode tools documentation](https://opencode.ai/docs/tools/#web)
- Environment variables are listed and documented in [src/utils/env.ts](src/utils/env.ts).
- The project uses PostgreSQL with Drizzle ORM (`drizzle-orm`). The database connection is configured in [src/integrations/postgres.client.ts](src/integrations/postgres.client.ts), and [src/tables](src/tables) defines one table per file. [Drizzle PostgreSQL documentation](https://orm.drizzle.team/docs/get-started-postgresql)

## Installation requires user approval

Never install, upgrade or downgrade anything (project dependencies, global tools, system software, extensions, runtimes) without explicit user approval. This covers both the project and the computer.

To ask, give the exact command, package name and version, and source (registry or URL). Once approved, run only that command. Any change, or any later install, needs a new approval. If the user refuses, do not work around it.

## Skills for Claude agents

**This section applies only to Claude agents (Claude Code).** If you are any other agent (Codex, Gemini, Cursor, Copilot, etc.), skip this section and do nothing about it.

If you are a Claude agent, check whether `.agents/skills/` exists at the project root:

- **If `.agents/skills/` does not exist**, do nothing. Create no folder, link or `.gitignore` entry, and say nothing to the user about skills.
- **If `.agents/skills/` exists**, it holds the project skills, but Claude Code only discovers skills in `.claude/skills/`. If `.claude/skills` does not exist yet, link it to `.agents/skills` before starting the task, then tell the user that the skills will load in the next session:
  - macOS and Linux: `mkdir -p .claude && ln -s ../.agents/skills .claude/skills`
  - Windows (PowerShell, a directory junction needs no administrator rights): `New-Item -ItemType Directory -Force .claude; New-Item -ItemType Junction -Path .claude\skills -Target "$PWD\.agents\skills"`

  Then make sure the root `.gitignore` contains `**/.claude/` (add it if missing), so the link stays local. Never commit it, and never copy the skills instead of linking them.
