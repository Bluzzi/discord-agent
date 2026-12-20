import type { TextPart } from "ai";

export type ConversationFile = { data: Buffer; filename: string; mediaType: string };

/** Files returned by the tools of one reply, keyed by fileId (the ID of the tool call that returned the file) */
export type ConversationFiles = Map<string, ConversationFile>;

/** Describe a file to the model by its fileId, without its bytes */
export const conversationFilePart = (fileId: string, file: ConversationFile, details: Record<string, unknown> = {}): TextPart => ({
  type: "text",
  text: JSON.stringify({ fileId, filename: file.filename, mediaType: file.mediaType, size: file.data.length, ...details }),
});
