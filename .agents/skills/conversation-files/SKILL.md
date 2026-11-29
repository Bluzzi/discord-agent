---
name: conversation-files
description: MUST be loaded before adding, changing, or reviewing a tool that reads, produces, or sends a file, such as Discord attachments, readFile, Railway sandbox files, or sendReply and sendMessage attachments. Covers fileIds, what the model sees, image and PDF support, and size limits.
---

# Conversation files

Files move between tools through the model: a tool that produces a file returns a `fileId`, and a later tool that consumes a file takes that `fileId` as input. The `fileId` is the ID of the tool call that produced the file. The bytes stay attached to that tool result in the conversation, so tool groups stay independent of each other and of where a file comes from.

## Flow

1. The reply context lists each Discord attachment's metadata (`id`, `name`, `mediaType`, `size`) without its content, in [message-create.djs-event.ts](../../../src/triggers/message-create.djs-event.ts).
2. A producing tool returns the file. `readFile` in [src/tools/file.ts](../../../src/tools/file.ts) downloads a Discord attachment by its ID, and `readRailwayFile` in [src/tools/railway.ts](../../../src/tools/railway.ts) reads a sandbox file.
3. The producing tool's `toModelOutput` puts `conversationFilePart(toolCallId, file)` first in a `content` output. The model receives `{ fileId, filename, mediaType, size }` as text. The bytes go in the part's `providerOptions`, which the OpenRouter provider does not send to the model.
4. A consuming tool, such as `sendReply`, `sendMessage` or `uploadRailwayAttachment`, takes `fileId`s and recovers each file with `findConversationFile(options.messages, fileId)` from [src/utils/conversation-file.ts](../../../src/utils/conversation-file.ts).

```ts
readExample: effectTool({
  description: "Read an example file. Returns a fileId to attach it with sendReply or sendMessage.",
  inputSchema: Schema.Struct({ name: Schema.String }),
  execute: ({ name }) => Effect.succeed({ data: Buffer.from("example"), filename: name, mediaType: "text/plain" }),
  toModelOutput: ({ toolCallId, output }) => ({ type: "content", value: [conversationFilePart(toolCallId, output)] }),
}),
```

## Letting the model read a file

The `fileId` alone gives the model no content. To let the model read a file, add parts after the `conversationFilePart` in the same output, as `readFile` does:

- Text (`text/*` or `application/json`) up to 32 KiB, as a `text` part.
- PDFs, as a `file` part. OpenRouter parses PDFs, so `readFile` includes them for every model.
- Images (`image/jpeg`, `image/png`, `image/gif`, `image/webp`), as a `file` part, only when `OpenRouterPricing.acceptsImages(OPENROUTER_MODEL)` is true, because the configured model may not accept image input.

Report whether the content was included, such as `contentIncluded` in `readFile`, so the model knows when it only has the metadata.

## Constraints

- MUST pass files between tools by `fileId`. NEVER add a dependency from one tool group to another to share files, and NEVER return file bytes as JSON or text that the model would receive.
- MUST put `conversationFilePart` first in the output content, because `findConversationFile` reads the first part.
- MUST bound every file a tool produces or downloads, such as the 10 MiB limit of `readFile` and `readRailwayFile` and the 25 MiB attachment budget of `sendReply` and `sendMessage`, and check the limit while reading, not only from the declared size.
- MUST only send attachments in the channel that triggered the reply. See [discord-tools](../discord-tools/SKILL.md).
- MUST keep file inputs out of tool logs. `onToolExecutionStart` in `message-create.djs-event.ts` logs only the path for `writeRailwayFile` and `uploadRailwayAttachment`.
