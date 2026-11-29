---
name: discord-tools
description: MUST be loaded before adding, changing, or reviewing a Discord tool, its permission checks, or its approval flow. Covers the discordTool definition, requester permissions, message exceptions, and approval-time rechecks.
---

# Discord tools

Each Discord tool declares, next to its schema and executor, the permissions the requesting member needs to use it. The same declaration selects the tools offered to the model and checks the actual targets on the requester's behalf. Changes to Discord resources other than messages require the requester's approval before execution.

## Tool permissions

Define each tool in `makeDiscordTools` in [src/tools/discord.ts](../../../src/tools/discord.ts) with `discordTool`. The tool file holds only its maker. `discordTool`, the permission helpers and the adaptation of the tools to a message live in [discord.helper-permissions.ts](../../../src/integrations/discord.helper-permissions.ts), and take the tool definitions as parameters instead of importing them.

- `requiresApproval`: `true` for every mutation except `discord_sendMessage` and `discord_sendReply`. These tools are offered only inside `discord_proposeActions`.
- `permission`:
  - `{ guild: Flags.X }`: a guild permission, checked automatically before `authorize`. Use `0n` when every member may use the tool.
  - `{ channel: Flags.X }`: a permission held in at least one visible channel, with an optional `thread` permission for threads. It only selects the offered tools, so TypeScript requires an `authorize` that checks the actual target.
- `authorize`: receives the decoded input and the requester. Check the relevant server, channel or thread, and role or member hierarchy with the helpers of `discord.helper-permissions.ts`, such as `requireChannelPermission`, `requireMemberBelowRequester`, `requireRoleBelowRequester` and `requireHeldPermissions`. Fail a refused check with `return yield* denied()`, a `DiscordPermissionDenied` tagged error.
- `execute`: receives the requester in its second argument. Filter results that list channels, such as webhooks, invites or threads, down to the channels the requester sees with `canSeeChannel`.

```ts
discord_editRole: discordTool({
  description: "Edit a guild role.",
  inputSchema: Schema.Struct({ guildId: snowflake, roleId: snowflake, body: Schema.Struct({ permissions: Schema.optionalKey(Schema.String) }) }),
  requiresApproval: true,
  permission: { guild: Flags.ManageRoles },
  authorize: ({ roleId, body }, requester) => Effect.gen(function* () {
    yield* requireRoleBelowRequester(requester, roleId);
    yield* requireHeldPermissions(requester, body.permissions);
  }),
  execute: ({ guildId, roleId, body }) => rest((api) => api.patch(`/guilds/${guildId}/roles/${roleId}`, { body })),
}),
```

`authorizeDiscordTool` runs the shared checks (identifiers, guild, guild permission) and then `authorize`. Cover sensitive rules in [discord.test.ts](../../../src/tools/discord.test.ts).

## Message operations

Only `discord_sendReply` and `discord_sendMessage` may bypass requester permission checks when responding in the channel that triggered the current run, including when attaching files. `toDiscordMessageTools` enforces this. `discord_sendReply` must target the triggering message. `discord_sendMessage` to another channel requires the requester's effective permissions there. Attachments, given as `fileId`s returned by earlier tools of the run, may only be sent in the originating channel.

Message operations are exempt from mandatory approval and still follow the applicable Discord permission and conversation checks.

## Approval flow

1. [`discord_proposeActions`](../../../src/tools/discord-approval.ts) offers the tools with `requiresApproval` available to the requester. Its `execute` validates the exact inputs and the requester's permissions with `validateDiscordApprovalAction` before presenting the plan with its buttons.
2. Wait for the original requester to click **Approve** on the pending request.
3. The [interaction handler](../../../src/triggers/interaction-create.djs-event.ts) fetches the requester's current membership, and `executeApprovedDiscordAction` rechecks permissions for each action before executing it. Reject any action that fails the check.

The button IDs, `validateDiscordApprovalAction` and `executeApprovedDiscordAction` live in [discord.helper-approval.ts](../../../src/integrations/discord.helper-approval.ts), shared by the tool and the interaction handler.

## Constraints

- MUST enforce the original requester's effective permissions except for the message exceptions above. NEVER use the bot's permissions to authorize an action on the requester's behalf.
- MUST obtain the original requester's approval and recheck permissions before executing each action that requires approval.
- NEVER declare a tool with `{ channel }` and an `authorize` that skips the target channel: the channel permission alone only decides whether the tool is offered.
