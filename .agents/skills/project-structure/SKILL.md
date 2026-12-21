---
name: project-structure
description: MUST be loaded before creating any new file under src/ or whenever there is doubt about where to place a file or code in Discord Agent. Covers the repository layout, source file locations, naming conventions, and how new modules connect to the application.
---

# Project structure

Use this skill to choose the existing module or the exact path and filename for new code. Start with the code's responsibility and inspect the nearest reference implementation.

## Source layout

Use lowercase English kebab-case for filename stems. In the patterns below, each placeholder represents a kebab-case name.

| Responsibility | Path and naming |
| --- | --- |
| Application startup and registration of startup modules | `src/main.ts`. Use the existing entry point. |
| Configure an SDK, ORM, or library as an Effect service | `src/integrations/<integration>.client.ts`. Name the file after the integration the module exposes. It holds the `Context.Service` with its `layer`, the tagged error and the `tryX` wrapper. `ai-sdk.client.ts` provides the model used by AI SDK through Vercel AI Gateway when `AI_GATEWAY_API_KEY` is set, otherwise through the OpenRouter provider. `openrouter.client.ts` provides the official OpenRouter SDK. |
| Reusable code specific to one integration | `src/integrations/<integration>.helper.ts` for general helpers, or `src/integrations/<integration>.helper-<purpose>.ts` for a focused helper. Match the prefix of the corresponding client. For example, OpenRouter quota tracking lives in `openrouter.helper-quota.ts`. |
| Model-callable tools and their input schemas | `src/tools/<domain>.ts`, grouped by capability such as `web.ts` or `discord.ts`, each exporting a `make<Domain>Tools` builder. Use `<domain>-<purpose>.ts` for a distinct group such as `discord-metric.ts`. See [agent-tools](../agent-tools/SKILL.md). |
| Reusable code specific to one tool group, used outside its tools | `src/tools/<domain>.helper.ts`, next to the tool module it builds on. Import it directly, never re-export it from the tool module. For example, `tool-loader.helper.ts` lists the tools a trigger offers in `prepareStep` from the groups loaded with `tools_load`. |
| Application feature started by Discord events or a schedule | `src/triggers/<feature>.ts`. One file per feature, never per event: it registers every `trigger.discordEvent` and `trigger.cron` the feature needs, such as `discord-voice-minute.ts` with its voice events and its cron. Name the feature with the name it already has in `src/tools`, `src/tables` or `src/integrations`, such as `triggers/discord-voice-minute.ts` next to `tables/discord-voice-minute.table.ts`. A trigger that copies Discord state into a table is named `<table-name>-sync.ts`, such as `discord-member-sync.ts` for `discord-member.table.ts`. Export the registration as `<fileName>Trigger` in camelCase, such as `aiReplyTrigger`. Write the workflow inside each handler. List the registrations in `Effect.all([...], { discard: true })`, even when there is only one, and wrap that call in `Effect.gen` only when the registrations share state, such as `discord-guild-sync.ts`. |
| Drizzle table definition | `src/tables/<table-name>.table.ts`. Use the singular table name in kebab-case for the file, snake_case for the SQL identifier, and `table<PascalCaseName>` for the exported table. Keep column definitions and table-specific enums with the table. |
| Reusable logic for a table | `src/tables/<table-name>.helper.ts`. Match the corresponding table module's name. For example, `error-reporting.helper.ts` owns the workflow for recording an error occurrence, and `discord-member.helper.ts` saves members with `saveDiscordMembers`. |
| Shared utility | `src/utils/<purpose>.ts`. Use a short name such as `retry.ts` or `web-content.ts`. Shared runtime setup such as configuration, logging, triggers and the AI tool adapter lives in the existing `env.ts`, `logger.ts`, `trigger.ts`, `ai-tool.ts` and `schema.ts` modules. |
| Unit test | `<module>.test.ts` next to the tested module, such as `src/utils/public-web.test.ts`. |

Keep feature-specific workflow code in the function handling the feature. For example, a tool declares its schema, its permissions and its action in the matching tool module, and message handling stays in the message event handler. An integration helper never imports from `src/tools` or `src/triggers`, and a trigger never imports another trigger. See [discord-tools](../discord-tools/SKILL.md) for Discord approval and permission requirements.

Use the `#/` alias for source imports across folders. A trigger is an Effect that registers its listener or schedule in the application scope. Run new triggers from [src/main.ts](../../../src/main.ts), where every trigger registers before the Discord login so that no startup event such as `clientReady` is missed. Add a new service layer to the matching layer group in `src/main.ts`: clients first, then the services built on them.

## Repository layout outside src

| Path | Responsibility |
| --- | --- |
| `drizzle.config.ts` | Drizzle Kit configuration. Reads schema definitions from `src/tables/*.table.ts` and writes migrations to `drizzle/`. |
| `drizzle/` and `drizzle/meta/` | Migration SQL, Drizzle snapshots, and the migration journal. See [database-migrations](../database-migrations/SKILL.md) for the migration workflow. |
| `package.json`, `pnpm-workspace.yaml`, `pnpm-lock.yaml` | Package scripts and declarations, pnpm workspace settings, and resolved dependencies. |
| `tsconfig.json`, `eslint.config.js`, `vitest.config.ts` | TypeScript settings and source aliases, ESLint configuration, and Vitest configuration. |
| `Dockerfile`, `.github/workflows/ci.yml` | Container build and automated CI workflow. |
| `README.md`, `AGENTS.md`, `.agents/skills/` | Project documentation, repository-wide agent instructions, and on-demand skills. Follow the `skill-creator` skill when modifying a skill. |
| `.gitignore`, `.dockerignore` | Version-control and container build exclusions. |

## Constraints

- MUST inspect existing modules with the same responsibility before choosing a destination or creating a file.
- MUST extend the existing owning module when it already covers the responsibility. Keep names consistent with the patterns above.
- MUST ask the user before adding or moving the affected code if there is any doubt about where the file or code belongs. Explain the ambiguity and give the plausible paths when available.
- MUST ask the user before introducing a new source directory or a filename convention that the project has not established.
