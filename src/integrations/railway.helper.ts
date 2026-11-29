import { Railway, RailwayError, tryRailway } from "#/integrations/railway.client";
import { Effect, Schema } from "effect";

export const railwayFileSchema = Schema.Struct({
  sandboxId: Schema.String.check(Schema.isMinLength(1)),
  path: Schema.String.check(Schema.isStartingWith("/"), Schema.isMaxLength(1024)),
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128), Schema.isPattern(/^[\p{L}\p{N}][\p{L}\p{N} ._-]*$/u)),
});

/** Track the sandboxes created during one reply so later tools only reach those, and destroy them when the reply ends */
export const makeRailwaySession = Effect.fnUntraced(function* () {
  const railway = yield* Railway;
  const createdSandboxIds = new Set<string>();

  const create = railway.create.pipe(Effect.tap((sandbox) => Effect.sync(() => createdSandboxIds.add(sandbox.id))));

  const connect = Effect.fn("RailwaySession.connect")(function* (sandboxId: string) {
    // Accept only a running sandbox ID returned by a successful tool call in this run:
    if (!createdSandboxIds.has(sandboxId)) return yield* new RailwayError({ cause: new Error("Sandbox ID not created in this conversation or already destroyed") });
    return yield* railway.connect(sandboxId);
  });

  const destroy = Effect.fn("RailwaySession.destroy")(function* (sandboxId: string) {
    const sandbox = yield* connect(sandboxId);
    yield* tryRailway(() => sandbox.destroy());
    createdSandboxIds.delete(sandboxId);
  });

  // Destroy the sandboxes still running once the reply is sent, has failed or was interrupted:
  yield* Effect.addFinalizer(() => Effect.forEach([...createdSandboxIds], (sandboxId) => destroy(sandboxId).pipe(
    Effect.catch((error) => Effect.logWarning(`Railway sandbox ${sandboxId} not destroyed:`, error)),
  ), { concurrency: "unbounded", discard: true }));

  const readReplyFiles = Effect.fn("RailwaySession.readReplyFiles")(function* (files: readonly (typeof railwayFileSchema.Type)[]) {
    // Read the requested files within the Discord attachment budget:
    const attachments: { attachment: Buffer; name: string }[] = [];
    let remainingBytes = 25 * 1024 * 1024;
    for (const { sandboxId, path, name } of files) {
      const sandbox = yield* connect(sandboxId);
      const limit = Math.min(10 * 1024 * 1024, remainingBytes);
      const bytes = yield* tryRailway(() => sandbox.files.read(path, { format: "bytes", length: limit + 1 }));
      if (bytes.length > limit) return yield* new RailwayError({ cause: new Error("Sandbox output exceeds the file or reply size limit") });
      remainingBytes -= bytes.length;
      attachments.push({ attachment: Buffer.from(bytes), name });
    }
    return attachments;
  });

  return { create, connect, destroy, readReplyFiles };
});

export type RailwaySession = Effect.Success<ReturnType<typeof makeRailwaySession>>;
