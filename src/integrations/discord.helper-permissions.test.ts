import type { GuildMember } from "discord.js";
import { assert, describe, it } from "@effect/vitest";
import { DiscordClient } from "#/integrations/discord.client";
import { validateDiscordApprovalAction } from "#/integrations/discord.helper-permissions";
import { Railway } from "#/integrations/railway.client";
import { makeRailwaySession } from "#/integrations/railway.helper";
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

// Provide a client without connecting to Discord and a Railway service that is never reached:
const testLayer = Layer.mergeAll(
  Layer.succeed(DiscordClient, new Client({ intents: [] })),
  Layer.succeed(Railway, Railway.of({ isConfigured: false, create: Effect.die("unused"), connect: () => Effect.die("unused") })),
);

const validate = (name: string, input: unknown, member: GuildMember) => Effect.gen(function* () {
  const tools = yield* makeDiscordTools({ railway: yield* makeRailwaySession() });
  return yield* validateDiscordApprovalAction(tools, name, input, member);
});

const failureTag = <A, E extends { _tag: string }, R>(effect: Effect.Effect<A, E, R>) => Effect.flip(effect).pipe(Effect.map((error) => error._tag));

describe("validateDiscordApprovalAction", () => {
  it.effect("accepts a mutation the requester may perform", () => Effect.gen(function* () {
    const args = yield* validate("deleteRole", { guildId, roleId: "2001" }, makeMember());
    assert.deepStrictEqual(args, { guildId, roleId: "2001" });
  }).pipe(Effect.provide(testLayer)));

  it.effect("refuses read tools, unknown tools and invalid identifiers", () => Effect.gen(function* () {
    assert.strictEqual(yield* failureTag(validate("getRoles", { guildId }, makeMember())), "DiscordPermissionDenied");
    assert.strictEqual(yield* failureTag(validate("unknownTool", {}, makeMember())), "DiscordPermissionDenied");
    assert.strictEqual(yield* failureTag(validate("deleteRole", { guildId, roleId: "not-a-snowflake" }, makeMember())), "SchemaError");
  }).pipe(Effect.provide(testLayer)));

  it.effect("refuses roles at or above the requester's highest role", () => Effect.gen(function* () {
    assert.strictEqual(yield* failureTag(validate("deleteRole", { guildId, roleId: "2002" }, makeMember())), "DiscordPermissionDenied");
    assert.strictEqual(yield* failureTag(validate("deleteRole", { guildId, roleId: "2001" }, makeMember({ highestPosition: 5 }))), "DiscordPermissionDenied");
  }).pipe(Effect.provide(testLayer)));

  it.effect("refuses managed roles and the everyone role, even for the owner", () => Effect.gen(function* () {
    const owner = makeMember({ id: ownerId });
    assert.strictEqual(yield* failureTag(validate("deleteRole", { guildId, roleId: "2003" }, owner)), "DiscordPermissionDenied");
    assert.strictEqual(yield* failureTag(validate("deleteRole", { guildId, roleId: guildId }, owner)), "DiscordPermissionDenied");
    yield* validate("deleteRole", { guildId, roleId: "2002" }, owner);
  }).pipe(Effect.provide(testLayer)));

  it.effect("refuses members without the permission, timed out members and other guilds", () => Effect.gen(function* () {
    assert.strictEqual(yield* failureTag(validate("deleteRole", { guildId, roleId: "2001" }, makeMember({ permissions: 0n }))), "DiscordPermissionDenied");
    assert.strictEqual(yield* failureTag(validate("deleteRole", { guildId, roleId: "2001" }, makeMember({ timedOut: true }))), "DiscordPermissionDenied");
    assert.strictEqual(yield* failureTag(validate("deleteRole", { guildId: "9999", roleId: "2001" }, makeMember())), "DiscordPermissionDenied");
  }).pipe(Effect.provide(testLayer)));

  it.effect("refuses granting permissions the requester does not have", () => Effect.gen(function* () {
    const administrator = String(PermissionFlagsBits.Administrator);
    assert.strictEqual(yield* failureTag(validate("editRole", { guildId, roleId: "2001", body: { permissions: administrator } }, makeMember())), "DiscordPermissionDenied");
    yield* validate("editRole", { guildId, roleId: "2001", body: { permissions: String(PermissionFlagsBits.ManageRoles) } }, makeMember());
  }).pipe(Effect.provide(testLayer)));
});
