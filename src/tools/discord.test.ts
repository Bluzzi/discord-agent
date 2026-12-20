import type { GuildMember } from "discord.js";
import { assert, describe, it } from "@effect/vitest";
import { DiscordClient } from "#/integrations/discord.client";
import { authorizeDiscordTool } from "#/integrations/discord.helper-permissions";
import { makeDiscordTools } from "#/tools/discord";
import { Client, PermissionFlagsBits, PermissionsBitField } from "discord.js";
import { Effect, Layer } from "effect";

const guildId = "1000";
const ownerId = "1";

// Build the minimum member shape read by the permission rules:
const makeRole = (id: string, position: number, managed = false) => ({
  id,
  position,
  managed,
  comparePositionTo: (other: { position: number }) => position - other.position,
});
const roles = new Map([
  [guildId, makeRole(guildId, 0)],
  ["2001", makeRole("2001", 5)],
  ["2002", makeRole("2002", 15)],
  ["2003", makeRole("2003", 3, true)],
]);
const makeMember = ({ id = "42", highestPosition = 10, permissions = PermissionFlagsBits.ManageRoles, timedOut = false } = {}) => ({
  id,
  guild: { id: guildId, ownerId, roles: { cache: roles } },
  isCommunicationDisabled: () => timedOut,
  permissions: new PermissionsBitField(permissions),
  roles: { highest: makeRole("2000", highestPosition) },
}) as unknown as GuildMember;

// Provide a client without connecting to Discord:
const testLayer = Layer.succeed(DiscordClient, new Client({ intents: [] }));

const validate = (name: "discord_deleteRole" | "discord_editRole", input: Record<string, unknown>, member: GuildMember) => Effect.gen(function* () {
  const tools = yield* makeDiscordTools({ conversationFiles: new Map() });
  yield* authorizeDiscordTool(tools[name], input, member);
});

const failureTag = <A, E extends { _tag: string }, R>(effect: Effect.Effect<A, E, R>) => Effect.flip(effect).pipe(Effect.map((error) => error._tag));

describe("authorizeDiscordTool", () => {
  it.effect("accepts a mutation the requester may perform", () => Effect.gen(function* () {
    yield* validate("discord_deleteRole", { guildId, roleId: "2001" }, makeMember());
  }).pipe(Effect.provide(testLayer)));

  it.effect("refuses invalid identifiers", () => Effect.gen(function* () {
    assert.strictEqual(yield* failureTag(validate("discord_deleteRole", { guildId, roleId: "not-a-snowflake" }, makeMember())), "SchemaError");
  }).pipe(Effect.provide(testLayer)));

  it.effect("refuses roles at or above the requester's highest role", () => Effect.gen(function* () {
    assert.strictEqual(yield* failureTag(validate("discord_deleteRole", { guildId, roleId: "2002" }, makeMember())), "DiscordPermissionDenied");
    assert.strictEqual(yield* failureTag(validate("discord_deleteRole", { guildId, roleId: "2001" }, makeMember({ highestPosition: 5 }))), "DiscordPermissionDenied");
  }).pipe(Effect.provide(testLayer)));

  it.effect("refuses managed roles and the everyone role, even for the owner", () => Effect.gen(function* () {
    const owner = makeMember({ id: ownerId });
    assert.strictEqual(yield* failureTag(validate("discord_deleteRole", { guildId, roleId: "2003" }, owner)), "DiscordPermissionDenied");
    assert.strictEqual(yield* failureTag(validate("discord_deleteRole", { guildId, roleId: guildId }, owner)), "DiscordPermissionDenied");
    yield* validate("discord_deleteRole", { guildId, roleId: "2002" }, owner);
  }).pipe(Effect.provide(testLayer)));

  it.effect("refuses members without the permission, timed out members and other guilds", () => Effect.gen(function* () {
    assert.strictEqual(yield* failureTag(validate("discord_deleteRole", { guildId, roleId: "2001" }, makeMember({ permissions: 0n }))), "DiscordPermissionDenied");
    assert.strictEqual(yield* failureTag(validate("discord_deleteRole", { guildId, roleId: "2001" }, makeMember({ timedOut: true }))), "DiscordPermissionDenied");
    assert.strictEqual(yield* failureTag(validate("discord_deleteRole", { guildId: "9999", roleId: "2001" }, makeMember())), "DiscordPermissionDenied");
  }).pipe(Effect.provide(testLayer)));

  it.effect("refuses granting permissions the requester does not have", () => Effect.gen(function* () {
    const administrator = String(PermissionFlagsBits.Administrator);
    assert.strictEqual(yield* failureTag(validate("discord_editRole", { guildId, roleId: "2001", body: { permissions: administrator } }, makeMember())), "DiscordPermissionDenied");
    yield* validate("discord_editRole", { guildId, roleId: "2001", body: { permissions: String(PermissionFlagsBits.ManageRoles) } }, makeMember());
  }).pipe(Effect.provide(testLayer)));
});
