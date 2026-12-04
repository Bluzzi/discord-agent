import { Postgres, tryPostgres } from "#/integrations/postgres.client";
import { tableScheduledTask } from "#/tables/scheduled-task.table";
import { effectTool } from "#/utils/ai-tool";
import { eq } from "drizzle-orm";
import { Effect, Schema } from "effect";

export const makeScheduledTaskNoteTools = Effect.fn("makeScheduledTaskNoteTools")(function* ({ taskId }: { taskId: string }) {
  const postgres = yield* Postgres;

  return {
    task_updateNote: effectTool({
      description: "Replace the note of the running task, kept for its next runs.",
      inputSchema: Schema.Struct({ note: Schema.String.annotate({ description: "Full new note" }) }),
      execute: ({ note }) => Effect.gen(function* () {
        yield* tryPostgres(() => postgres.update(tableScheduledTask).set({ note }).where(eq(tableScheduledTask.id, taskId)));
        return { status: "saved" };
      }),
    }),
  };
});
