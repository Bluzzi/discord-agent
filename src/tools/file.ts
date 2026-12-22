import type { ToolResultPart } from "ai";
import { AiModel } from "#/integrations/ai-sdk.client";
import { OpenRouterModelInfo } from "#/integrations/openrouter.helper-model-info";
import { effectTool } from "#/utils/ai-tool";
import { conversationFilePart, type ConversationFiles } from "#/utils/conversation-file";
import { isTransientFailure, retryTransient } from "#/utils/retry";
import { Effect, Schema, Stream } from "effect";

const maxFileBytes = 10 * 1024 * 1024;
const maxTextBytes = 32 * 1024;
const imageTypes = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);

export type FileToolAttachment = { id: string; name: string; url: string; mediaType: string | null; size: number };

export class AttachmentError extends Schema.TaggedError<AttachmentError>()("AttachmentError", { cause: Schema.Defect() }) {
  public override get message() {
    return this.cause instanceof Error ? this.cause.message : String(this.cause);
  }

  public get retryable() {
    return isTransientFailure(this.cause);
  }
}

const attachmentError = (message: string, status?: number) => new AttachmentError({ cause: Object.assign(new Error(message), { status }) });

export const makeFileTools = Effect.fn("makeFileTools")(function* ({ attachments, conversationFiles }: { attachments: readonly FileToolAttachment[]; conversationFiles: ConversationFiles }) {
  const modelInfo = yield* OpenRouterModelInfo;
  const model = yield* AiModel;

  return {
    file_read: effectTool({
      description: "Download an attachment by ID from discord_getReplyContext. Returns a fileId for tools that take files, and readable content when supported. Max 10 MiB.",
      inputSchema: Schema.Struct({ attachmentId: Schema.String.check(Schema.isMinLength(1)) }),
      execute: ({ attachmentId }, { toolCallId }) => Effect.gen(function* () {
        // Resolve the attachment ID against the conversation sent to the model:
        const attachment = attachments.find(({ id }) => id === attachmentId);
        if (attachment === undefined) return yield* attachmentError("Attachment is missing from this conversation");

        // Enforce the size limit before and during the download:
        const { url, name, size, mediaType } = attachment;
        if (URL.parse(url)?.protocol !== "https:") return yield* attachmentError("Attachment URL must use HTTPS");
        if (size > maxFileBytes) return yield* attachmentError("Attachment exceeds 10 MiB");
        const download = Effect.gen(function* () {
          const response = yield* Effect.tryPromise({
            try: (signal) => fetch(url, { redirect: "error", signal }),
            catch: (cause) => new AttachmentError({ cause }),
          });
          if (!response.ok || response.body === null) {
            return yield* attachmentError(`Attachment download failed (HTTP ${String(response.status)})`, response.status);
          }

          const chunks: Uint8Array[] = [];
          let totalBytes = 0;
          yield* Stream.fromAsyncIterable(response.body, (cause) => new AttachmentError({ cause })).pipe(Stream.runForEach((chunk) => {
            totalBytes += chunk.byteLength;
            if (totalBytes > maxFileBytes) return Effect.fail(attachmentError("Attachment exceeds 10 MiB"));
            chunks.push(chunk);
            return Effect.void;
          }));
          return Buffer.concat(chunks, totalBytes);
        });
        const bytes = yield* download.pipe(
          Effect.timeoutOrElse({ duration: "20 seconds", orElse: () => Effect.fail(attachmentError("Attachment download timed out")) }),
          retryTransient,
        );

        // Determine whether the model can display the downloaded file:
        const mimeType = mediaType ?? "application/octet-stream";
        const canShowFile = mimeType === "application/pdf" || (imageTypes.has(mimeType) && (yield* modelInfo.acceptsImages(model.modelId)));

        // Keep the file for later tools of this reply under its fileId:
        conversationFiles.set(toolCallId, { data: bytes, filename: name, mediaType: mimeType });
        return { bytes, mediaType: mimeType, filename: name, canShowFile };
      }),
      toModelOutput: ({ toolCallId, output: { bytes, mediaType, filename, canShowFile } }) => {
        // Show the file ID to the model:
        const isText = mediaType.startsWith("text/") || mediaType === "application/json";
        const canShowText = isText && bytes.length <= maxTextBytes;
        const content: Extract<ToolResultPart["output"], { type: "content" }>["value"] = [
          conversationFilePart(toolCallId, { data: bytes, filename, mediaType }, { contentIncluded: canShowFile || canShowText }),
        ];

        // Add any content the model can read:
        if (canShowText) {
          const text = { type: "text" as const, text: bytes.toString("utf8") };
          content.push(text);
        }
        if (canShowFile) {
          const file = { type: "file" as const, data: { type: "data" as const, data: bytes }, mediaType, filename };
          content.push(file);
        }

        return { type: "content", value: content };
      },
    }),
  };
});
