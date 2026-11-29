import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";
import { env } from "#/utils/env";
import { drizzle } from "drizzle-orm/node-postgres";
import { Context, Effect, Layer, Redacted, Schema } from "effect";

export class PostgresError extends Schema.TaggedError<PostgresError>()("PostgresError", { cause: Schema.Defect() }) {
  public override get message() {
    return this.cause instanceof Error ? this.cause.message : String(this.cause);
  }
}

/** Run a Drizzle query or transaction and keep its rejection as a typed failure */
export const tryPostgres = <Query extends () => PromiseLike<unknown>>(query: Query): Effect.Effect<Awaited<ReturnType<Query>>, PostgresError> => Effect.tryPromise({
  try: async (): Promise<Awaited<ReturnType<Query>>> => await query() as Awaited<ReturnType<Query>>,
  catch: (cause) => new PostgresError({ cause }),
}).pipe(Effect.timeoutOrElse({
  duration: "30 seconds",
  orElse: () => Effect.fail(new PostgresError({ cause: new Error("PostgreSQL query timed out") })),
}));

export class Postgres extends Context.Service<Postgres, NodePgDatabase & { $client: Pool }>()("discord-agent/integrations/Postgres") {
  // Open the connection pool and close it when the application stops:
  public static readonly layer = Layer.effect(Postgres, Effect.gen(function* () {
    const POSTGRESQL_URL = yield* env.POSTGRESQL_URL;
    return yield* Effect.acquireRelease(
      Effect.sync(() => drizzle(Redacted.value(POSTGRESQL_URL))),
      (database) => Effect.promise(() => database.$client.end()),
    );
  }));
}
