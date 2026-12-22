# Discord Agent

Discord Agent is a conversational bot. Mention it or reply to it to get a concise answer that follows the conversation and uses Discord Markdown for links, mentions, and code.

## Features

- 🛠️ Manage channels, threads, roles, events, and more, with permission checks and approval for server changes.
- ⏰ Schedule tasks that the bot runs on its own, once or on a recurring basis.
- 🔎 Search the web, read source pages, and get answers with citations.
- 🐙 Read any public GitHub repository, and work on the repositories where [its GitHub App](https://github.com/apps/bloop-agent) is installed: commits, pull requests, issues, and reviews.
- 🔍 Get code reviews with concrete findings and suggested fixes.
- 💻 Run code in a virtual machine.
- 🖼️ Read and analyze images shared in Discord.
- 📊 Get server statistics: messages, voice time, AI conversations, and model usage, by period, member, or channel.

## Architecture

Discord events trigger replies and handle approval buttons. The OpenRouter model reads recent conversation context and calls tools for Discord, server statistics, files, the sandbox, web search, and GitHub. The bot checks permissions and waits for the requester’s approval before applying server changes.

Other Discord events keep a copy of the servers in PostgreSQL: guilds, categories, channels, threads, members, and messages with their edits. A scheduled job records each minute members spend in voice channels, and another refreshes the OpenRouter quota. PostgreSQL also stores pending approvals, model usage, and reported errors.

The tool loop can read conversation context, perform Discord actions, propose Discord changes for approval, read server statistics, read attachments, run commands in a sandbox, search the web and read pages, read public GitHub repositories, and clone the repositories where its GitHub App is installed into a sandbox to commit, open pull requests and issues, and review code. The model uses each result to decide what to do next. It replies when the request is handled or the step limit is reached, then the bot records usage, including when the reply fails.

### Message flow

```mermaid
---
config:
    sequence:
        mirrorActors: false
        noteAlign: left
---
sequenceDiagram
    actor User
    participant Bot as Discord Agent
    participant Tools as Toolset
    participant DB as PostgreSQL

    User->>Bot: Mention or reply to the bot
    Bot->>Tools: Read recent conversation
    Tools-->>Bot: Conversation context
    Note over Tools: - Conversation context<br/>- Discord actions and approval plans<br/>- Web search and pages<br/>- GitHub repositories and sandbox work
    loop While more tools are needed
        Bot->>Tools: Run the next tool
        Tools-->>Bot: Return the result
    end
    Bot-->>User: Send Discord reply
    Bot->>DB: Save usage metrics
```

### Service architecture

Railway hosts the Discord Agent application and its PostgreSQL database. The application connects to the Discord and GitHub APIs, Exa for web search, and OpenRouter for LLM inference.

The bot creates [Railway Sandboxes](https://railway.com/sandboxes) on demand to run shell commands in isolated Linux VMs. It can copy Discord attachments into a sandbox, process them, and attach generated files to Discord messages. Each reply destroys the sandboxes it created when it ends, and an idle sandbox expires after five minutes. To work on a repository where [its GitHub App](https://github.com/apps/bloop-agent) is installed, the bot clones it into a sandbox with `git` and the `gh` CLI, authenticated by a token limited to that repository and revoked when the reply ends. See the [Railway Sandboxes documentation](https://docs.railway.com/sandboxes) and [the bot's sandbox tools](src/tools/sandbox.ts).

```mermaid
architecture-beta
    group railway(cloud)[Railway]
    service db(database)[PostgreSQL] in railway
    service bot(server)[Discord Agent] in railway
    service sandbox(server)[Railway Sandboxes] in railway

    service discord(internet)[Discord API]
    service github(internet)[GitHub API]
    service search(internet)[Exa Web Search]
    service model(cloud)[OpenRouter LLM]

    junction top
    junction middle
    junction lower
    junction bottom

    db:R -- L:bot
    bot:B -- T:sandbox
    bot:R -- L:middle
    top:B -- T:middle
    middle:B -- T:lower
    lower:B -- T:bottom
    top:R -- L:discord
    middle:R -- L:github
    lower:R -- L:search
    bottom:R -- L:model
```

## Development

Use Node.js and pnpm. Follow [AGENTS.md](AGENTS.md) when working with coding agents.

Enable the Message Content and Server Members intents for your Discord bot. Set the database URL and service credentials in your environment or a local `.env` file. The bot applies database migrations at startup. See [src/utils/env.ts](src/utils/env.ts) for variable descriptions and defaults.

| Command | Purpose |
| --- | --- |
| `pnpm install --frozen-lockfile` | Install dependencies from the lockfile. |
| `pnpm run dev` | Start the bot and restart it when source files change. |
| `pnpm run start` | Start the bot. |
| `pnpm run ts:check` | Check TypeScript types. |
| `pnpm run lint:fix` | Run ESLint and apply available fixes. |
| `pnpm run test` | Run the unit tests. |
| `pnpm run db:migration:create` | Generate a migration after changing the database schema. |
