---
name: release-notes
description: MUST be loaded before writing release notes or a changelog for Discord Agent. Covers collecting every pull request and direct commit on main since the last release, the exact Markdown format with its length limits and emojis, and the rule to deliver Markdown only, without creating a GitHub release or tag.
---

# Release notes

Release notes first tell Discord members what changed in the bot, then list every change that landed on `main` since the last release, pull requests and direct commits alike. The agent only writes them as Markdown in its reply, and the user publishes them on GitHub.

## Steps

1. Find the last release and its tag. Tags have no `v` prefix (`0.0.4`), release titles do (`v0.0.4`).

   ```sh
   gh release list --limit 1
   ```

2. List what landed on `main` since that tag. A `Merge pull request #N` line is a pull request, a commit whose title ends with `(#N)` is a squashed pull request, and any other commit is a direct commit.

   ```sh
   git log --first-parent --reverse --format='%h %ad %s' --date=short <tag>..main
   ```

3. For each `Merge branch 'main' of ...` line, list what it brought in and sort it the same way:

   ```sh
   git log --first-parent --reverse --format='%h %s' <merge>^1..<merge>^2
   ```

4. Read each pull request with `gh pr view <N> --json title,body,author` and each direct commit with `git show --stat <sha>`. A commit body often lists several changes.
5. When a later change replaces or reverts an earlier one, check the current code so the notes describe what `main` does now.
6. Collect the upgrade notes from the new migrations and the environment variables:

   ```sh
   git diff --name-status <tag>..main -- drizzle
   git diff <tag>..main -- src/utils/env.ts
   ```

7. Find new contributors: pull request authors who appear in no commit before the tag (`git log <tag> --format='%an <%ae>'`). Cite them by GitHub login, taken from the pull request `author`.
8. Pick the next version by bumping the patch of the last tag (`0.0.4` becomes `0.0.5`), unless the user gives one.
9. Write the title and the body, then check them against the Constraints.

## Format

The title is `v<version>`, without any emoji. The body follows this template, with the sections in this order:

```markdown
## 🫧 Highlights

- **<Title>**\
  <One or two plain sentences>.

## ☁️ What's changed

### <Feature area>
- <Change> (<references>)

### Upgrade notes
- <Note> (<references>)

## 💙 New contributor
- @<login> made their first contribution in #<N>

**Full Changelog**: https://github.com/Bluzzi/discord-agent/compare/<previous tag>...<next tag>
```

Write `## 💙 New contributors` when there are several, and omit the section when there is none.

## Highlights

- Write 2 to 8 bullets, ordered by impact: new abilities, then behavior changes, then look.
- Write for Discord members: what they can now do or will notice. NEVER mention tool names, code, files, environment variables, pull request or commit references, or technical words such as API, schema, cron, migration, model, token, prompt, sandbox or Effect.
- Write each bullet on two lines. The first line holds a bold title of 2 to 6 words without punctuation, followed by a backslash `\` that forces the line break on GitHub. The second line, indented by two spaces, holds one or two plain sentences in a warm, simple voice, ending with a period. NEVER use trailing spaces for the break, since editors strip them, and NEVER use italics.
- Keep the sentence line at most 175 characters.
- Only highlight what exists on `main` now.

```markdown
<!-- Bad: technical, cites code and references -->
- **Scheduled tasks**\
  Adds `task_create` with cron and `run_at` support (#37).

<!-- Bad: title and sentence on the same line -->
- **Plan things for later.** Ask for a reminder on a given date or a summary every Monday, and the bot runs it on time.

<!-- Good -->
- **Plan things for later**\
  Ask for a reminder on a given date or a summary every Monday, and the bot takes care of it on time.
- **Reads embeds**\
  Link previews and bot cards are no longer invisible to the bot. It reads them like any other message.
```

## Change list

- Start with the feature areas, ordered by importance, each titled with 1 to 4 words in sentence case, such as `Scheduled tasks`, `GitHub`, `Discord actions and approvals`, `Conversations and personality` or `Look`. Then add these fixed categories in this order: `Models`, `Data and logs`, `Under the hood`, `Repository and CI`, `Upgrade notes`. Omit any category without a bullet.
- Write one change per bullet, as one sentence that starts with an imperative verb (`Add`, `Let`, `Record`, `Remove`, `Fix`, `Rename`) and has no trailing period.
- Keep each bullet at most 175 characters, references included. Split a pull request or commit that holds several changes into several bullets, in different categories if needed, each citing it.
- End each bullet with its references in parentheses, separated by `, `: `#N` for a pull request, the 7-character SHA for a direct commit. GitHub turns both into links, so NEVER write their URLs. NEVER cite a merge commit.
- When a change replaces an earlier one from the same release, write a single bullet that ends on the final state and cites both. Each reference then follows the step it belongs to.
- Wrap tool names, environment variables, files, commands and code in backticks.
- NEVER use vague wording such as `various`, `misc`, `improvements` or `minor fixes`.
- In `Upgrade notes`, list only what whoever deploys the bot must know: new migrations, added, removed or renamed environment variables, and manual steps.

```markdown
<!-- Bad: vague, then too long and mixes several changes -->
- Various improvements to Discord tools (4978047).
- Consolidate Discord tools: remove overlapping ones (DMs, bot presence, application emojis), add `discord_updateMemberRoles`, ping only mentionable roles, require rich message permissions only for what is sent (4978047)

<!-- Good -->
- Remove overlapping Discord tools (DMs, bot presence, application emojis) (4978047)
- Ping only mentionable roles in messages sent by tools (4978047)
- Let the model end its turn without a forced message (#50), then add `reply_end` to end each turn explicitly (#52)
```

## Emojis

Emojis match the bot's avatar (a white round face on a blue background) and its cloud status. Each H2 heading starts with its emoji, followed by a space and the heading text:

- `## 🫧 Highlights`
- `## ☁️ What's changed`
- `## 💙 New contributor`

NEVER put an emoji anywhere else: not in the release title, an H3 heading, a bullet or the `Full Changelog` line. When quoting text from the bot that contains an emoji, such as its status `☁️ l'Agent du Royaume`, drop the emoji and write `l'Agent du Royaume`.

## Constraints

- NEVER create, edit or publish anything on GitHub: no release, no draft release, no tag. NEVER run `gh release create`, `gh release edit`, `git tag` or `git push`. The user publishes the release.
- MUST deliver the title on its own line and the whole body in a single ` ```markdown ` block in the reply, so the raw Markdown can be copied. NEVER write it to a file in the repository.
- MUST cite every pull request merged and every direct commit pushed on `main` since the last release at least once. NEVER cite a pull request closed without merging.
- MUST write the release in English, whatever the language of the request.
- MUST keep every highlight sentence line and every change bullet at most 175 characters.
- MUST use emojis only at the start of H2 headings.
