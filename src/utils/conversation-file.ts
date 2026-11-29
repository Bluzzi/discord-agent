import type { ModelMessage, TextPart } from "ai";

export type ConversationFile = { data: Buffer; filename: string; mediaType: string };

/** Describe a file to the model by its fileId, the tool call ID, and keep its bytes with the tool result for later tools */
export const conversationFilePart = (fileId: string, file: ConversationFile, details: Record<string, unknown> = {}): TextPart => ({
  type: "text",
  text: JSON.stringify({ fileId, filename: file.filename, mediaType: file.mediaType, size: file.data.length, ...details }),
  // The provider only sends the text, so the bytes never reach the model:
  providerOptions: { conversationFile: { data: file.data.toString("base64"), filename: file.filename, mediaType: file.mediaType } },
});

/** Find a file returned by an earlier tool result of this reply */
export const findConversationFile = (messages: readonly ModelMessage[], fileId: string): ConversationFile | undefined => {
  for (const message of messages) {
    if (message.role !== "tool") continue;
    for (const part of message.content) {
      if (part.type !== "tool-result" || part.toolCallId !== fileId || part.output.type !== "content") continue;
      const file = part.output.value[0]?.providerOptions?.conversationFile;
      if (typeof file?.data !== "string" || typeof file.filename !== "string" || typeof file.mediaType !== "string") return undefined;
      return { data: Buffer.from(file.data, "base64"), filename: file.filename, mediaType: file.mediaType };
    }
  }
  return undefined;
};
