import type { RailwaySession } from "#/integrations/railway.helper";
import { RailwayError, tryRailway } from "#/integrations/railway.client";
import { railwayFileSchema } from "#/integrations/railway.helper";
import { effectTool } from "#/utils/ai-tool";
import { Effect, Schema, Struct } from "effect";

const sandboxInput = Schema.Struct(Struct.pick(railwayFileSchema.fields, ["sandboxId"]));
const fileInput = Schema.Struct(Struct.pick(railwayFileSchema.fields, ["sandboxId", "path"]));

export const makeRailwayTools = ({ railway }: { railway: RailwaySession }) => {
  return {
    createRailwaySandbox: effectTool({
      description: "Create an isolated Linux VM. Create it once and pass the returned sandboxId to later tools. It expires after 5 minutes of inactivity.",
      inputSchema: Schema.Struct({}),
      execute: () => Effect.gen(function* () {
        // Create the VM and return its ID for subsequent calls:
        const sandbox = yield* railway.create;
        return { sandboxId: sandbox.id };
      }),
    }),
    runRailwayCommand: effectTool({
      description: "Run a shell command in the Railway VM for up to 60 seconds.",
      inputSchema: Schema.Struct({ ...sandboxInput.fields, command: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(16000)) }),
      execute: ({ sandboxId, command }) => Effect.gen(function* () {
        const sandbox = yield* railway.connect(sandboxId);
        return yield* tryRailway(() => sandbox.execHttp(command, { timeoutSec: 60 }), "75 seconds");
      }),
    }),
    uploadRailwayAttachment: effectTool({
      description: "Copy a file into the Railway VM using the fileId returned by readFile.",
      inputSchema: Schema.Struct({ ...fileInput.fields, fileId: Schema.String.check(Schema.isMinLength(1)) }),
      execute: ({ sandboxId, fileId, path }, { messages }) => Effect.gen(function* () {
        // Recover the original bytes from the readFile result in this conversation:
        const result = messages.flatMap((message) => message.role === "tool" ? message.content : [])
          .find((part) => part.type === "tool-result" && part.toolName === "readFile" && part.toolCallId === fileId);
        const metadata = result?.type === "tool-result" && result.output.type === "content" ? result.output.value[0] : undefined;
        const data = metadata?.providerOptions?.readFile?.data;
        if (typeof data !== "string") return yield* new RailwayError({ cause: new Error("File ID not returned by readFile in this conversation") });

        // Write the file directly to the VM:
        const sandbox = yield* railway.connect(sandboxId);
        yield* tryRailway(() => sandbox.files.write(path, Buffer.from(data, "base64")));
        return { path };
      }),
    }),
    writeRailwayFile: effectTool({
      description: "Write text to an absolute path in the Railway VM.",
      inputSchema: Schema.Struct({ ...fileInput.fields, content: Schema.String.check(Schema.isMaxLength(64000)) }),
      execute: ({ sandboxId, path, content }) => Effect.gen(function* () {
        const sandbox = yield* railway.connect(sandboxId);
        yield* tryRailway(() => sandbox.files.write(path, content));
        return { path };
      }),
    }),
    destroyRailwaySandbox: effectTool({
      description: "Destroy the Railway VM when it is no longer needed. Leave it running if sendReply or sendMessage needs to attach its files.",
      inputSchema: sandboxInput,
      execute: ({ sandboxId }) => Effect.gen(function* () {
        const sandbox = yield* railway.connect(sandboxId);
        yield* tryRailway(() => sandbox.destroy());
        return { status: "destroyed" };
      }),
    }),
  };
};
