---
name: conversation-files
description: MUST be loaded before adding, changing, or reviewing a tool that reads, produces, or sends a file, such as Discord attachments, file_read, sandbox files, or discord_sendReply and discord_sendMessage attachments. Covers fileIds, what the model sees, image and PDF support, and size limits.
---

# Conversation files

Files move between tools through the model: a tool that produces a file returns a `fileId`, and a later tool that consumes a file takes that `fileId` as input. The `fileId` is the ID of the tool call that produced the file. The bytes stay in a `ConversationFiles` map created for each reply or scheduled task run, never in the messages, so tool groups stay independent of each other and of where a file comes from.

## Flow

1. The reply context lists each Discord attachment's metadata (`id`, `name`, `mediaType`, `size`) without its content, in [ai-reply.ts](../../../src/triggers/ai-reply.ts).
2. The trigger creates one `ConversationFiles` map (from [src/utils/conversation-file.ts](../../../src/utils/conversation-file.ts)) per reply or task run, and passes it to the builders of the tool groups that produce or consume files.
3. A producing tool stores the file with `conversationFiles.set(toolCallId, file)` in its `execute`, using the `toolCallId` from the execution options. `file_read` in [src/tools/file.ts](../../../src/tools/file.ts) downloads a Discord attachment by its ID, and `sandbox_readFile` in [src/tools/sandbox.ts](../../../src/tools/sandbox.ts) reads a sandbox file.
4. Its `toModelOutput` puts `conversationFilePart(toolCallId, file)` in a `content` output, so the model receives `{ fileId, filename, mediaType, size }` as text.
5. A consuming tool, such as `discord_sendReply`, `discord_sendMessage` or `sandbox_uploadAttachment`, takes `fileId`s and recovers each file with `conversationFiles.get(fileId)`.

```ts
readExample: effectTool({
  description: "Read an example file. Returns a fileId to attach it with discord_sendReply or discord_sendMessage.",
  inputSchema: Schema.Struct({ name: Schema.String }),
  execute: ({ name }, { toolCallId }) => Effect.sync(() => {
    const file = { data: Buffer.from("example"), filename: name, mediaType: "text/plain" };
    conversationFiles.set(toolCallId, file);
    return file;
  }),
  toModelOutput: ({ toolCallId, output }) => ({ type: "content", value: [conversationFilePart(toolCallId, output)] }),
}),
```

## Letting the model read a file

The `fileId` alone gives the model no content. To let the model read a file, add parts after the `conversationFilePart` in the same output, as `file_read` does:

- Text (`text/*` or `application/json`) up to 32 KiB, as a `text` part.
- PDFs, as a `file` part. OpenRouter parses PDFs, so `file_read` includes them for every model.
- Images (`image/jpeg`, `image/png`, `image/gif`, `image/webp`), as a `file` part, only when `OpenRouterModelInfo.acceptsImages(model.modelId)` is true, because the configured model may not accept image input.

Report whether the content was included, such as `contentIncluded` in `file_read`, so the model knows when it only has the metadata.

## Constraints

- MUST pass files between tools by `fileId`. NEVER add a dependency from one tool group to another to share files, and NEVER return file bytes as JSON or text that the model would receive.
- MUST create the `ConversationFiles` map in the trigger, once per reply or task run. NEVER keep it in module state.
- MUST bound every file a tool produces or downloads, such as the 10 MiB limit of `file_read` and `sandbox_readFile` and the 25 MiB attachment budget of `discord_sendReply` and `discord_sendMessage`, and check the limit while reading, not only from the declared size.
- MUST only send attachments in the channel that triggered the reply. See [discord-tools](../discord-tools/SKILL.md).
- MUST keep file inputs out of tool logs. `onToolExecutionStart` in `ai-reply.ts` logs only the path for `sandbox_writeFile` and `sandbox_uploadAttachment`.
