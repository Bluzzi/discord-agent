import { Railway, RailwayError, tryRailway } from "#/integrations/railway.client";
import { effectTool } from "#/utils/ai-tool";
import { conversationFilePart, type ConversationFiles } from "#/utils/conversation-file";
import { Effect, Schema } from "effect";

const maxFileBytes = 10 * 1024 * 1024;
const sandboxId = Schema.String.check(Schema.isMinLength(1));
const path = Schema.String.check(Schema.isStartingWith("/"), Schema.isMaxLength(1024));

export const makeSandboxTools = Effect.fn("makeSandboxTools")(function* ({ conversationFiles }: { conversationFiles: ConversationFiles }) {
  const railway = yield* Railway;
  const createdSandboxIds = new Set<string>();

  // Accept only a sandbox ID returned by a successful tool call in this reply:
  const connect = (id: string) => createdSandboxIds.has(id) ? railway.connect(id) : Effect.fail(new RailwayError({ cause: new Error("Sandbox ID not created in this conversation") }));

  // Destroy the sandboxes once the reply is sent, has failed or was interrupted:
  yield* Effect.addFinalizer(() => Effect.forEach(createdSandboxIds, (id) => connect(id).pipe(
    Effect.flatMap((sandbox) => tryRailway(() => sandbox.destroy())),
    Effect.catch((error) => Effect.logWarning(`Railway sandbox ${id} not destroyed:`, error)),
  ), { concurrency: "unbounded", discard: true }));

  return {
    sandbox_create: effectTool({
      description: "Create an isolated, general-purpose Linux VM for this reply. Be creative: run shell commands or write scripts, and install open-source utilities, libraries, or lightweight models that fit the VM's resources. Use them to synthesize music, render images, process audio or video, convert documents, or analyze data. If one approach fails, try another. Create the VM once and reuse its sandboxId with later tools. To attach a file to your Discord reply, get its fileId with sandbox_readFile and pass it to discord_sendReply. It is destroyed after the reply.",
      inputSchema: Schema.Struct({}),
      execute: () => Effect.gen(function* () {
        // Create the VM and return its ID for subsequent calls:
        const sandbox = yield* railway.create;
        createdSandboxIds.add(sandbox.id);
        return { sandboxId: sandbox.id };
      }),
    }),
    sandbox_runCommand: effectTool({
      description: "Run a shell command in the sandbox VM for up to 120 seconds.",
      inputSchema: Schema.Struct({ sandboxId, command: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(16000)) }),
      execute: ({ sandboxId, command }) => Effect.gen(function* () {
        const sandbox = yield* connect(sandboxId);
        return yield* tryRailway(() => sandbox.execHttp(command, { timeoutSec: 120 }), "135 seconds");
      }),
    }),
    sandbox_uploadAttachment: effectTool({
      description: "Copy a file into the sandbox VM using a fileId returned by another tool, such as file_read.",
      inputSchema: Schema.Struct({ sandboxId, path, fileId: Schema.String.check(Schema.isMinLength(1)) }),
      execute: ({ sandboxId, fileId, path }) => Effect.gen(function* () {
        // Recover a file returned by an earlier tool of this reply:
        const file = conversationFiles.get(fileId);
        if (file === undefined) return yield* new RailwayError({ cause: new Error("File ID not returned by a tool in this conversation") });

        // Write the file directly to the VM:
        const sandbox = yield* connect(sandboxId);
        yield* tryRailway(() => sandbox.files.write(path, file.data));
        return { path };
      }),
    }),
    sandbox_writeFile: effectTool({
      description: "Write text to an absolute path in the sandbox VM.",
      inputSchema: Schema.Struct({ sandboxId, path, content: Schema.String.check(Schema.isMaxLength(64000)) }),
      execute: ({ sandboxId, path, content }) => Effect.gen(function* () {
        const sandbox = yield* connect(sandboxId);
        yield* tryRailway(() => sandbox.files.write(path, content));
        return { path };
      }),
    }),
    sandbox_readFile: effectTool({
      description: "Read a file from the sandbox VM. Returns a fileId to attach it with discord_sendReply or discord_sendMessage. Max 10 MiB.",
      inputSchema: Schema.Struct({
        sandboxId,
        path,
        name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128), Schema.makeFilter((value: string) => (/^[\p{L}\p{N}][\p{L}\p{N} ._-]*$/u).test(value), { toJsonSchema: () => [{}, true] })).annotate({ description: "Attachment filename" }),
      }),
      execute: ({ sandboxId, path, name }, { toolCallId }) => Effect.gen(function* () {
        // Read one byte past the limit to detect oversized files:
        const sandbox = yield* connect(sandboxId);
        const bytes = yield* tryRailway(() => sandbox.files.read(path, { format: "bytes", length: maxFileBytes + 1 }));
        if (bytes.length > maxFileBytes) return yield* new RailwayError({ cause: new Error("File exceeds 10 MiB") });

        // Keep the file for later tools of this reply under its fileId:
        const file = { data: Buffer.from(bytes), filename: name, mediaType: "application/octet-stream" };
        conversationFiles.set(toolCallId, file);
        return file;
      }),
      toModelOutput: ({ toolCallId, output }) => ({ type: "content", value: [conversationFilePart(toolCallId, output)] }),
    }),
  };
});
