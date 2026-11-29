import type { ModelMessage } from "ai";
import { assert, describe, it } from "@effect/vitest";
import { conversationFilePart, findConversationFile } from "#/utils/conversation-file";

const file = { data: Buffer.from("hello"), filename: "hello.txt", mediaType: "text/plain" };

// Build the tool result shape that the AI SDK passes to later tool calls:
const toolResult = (toolCallId: string, value: Extract<Extract<ModelMessage, { role: "tool" }>["content"][number], { type: "tool-result" }>["output"]): ModelMessage => ({
  role: "tool",
  content: [{ type: "tool-result", toolCallId, toolName: "file_read", output: value }],
});

describe("conversation files", () => {
  it("shows only the metadata to the model and recovers the bytes by fileId", () => {
    const part = conversationFilePart("call-1", file, { contentIncluded: false });
    assert.deepStrictEqual(JSON.parse(part.text), { fileId: "call-1", filename: "hello.txt", mediaType: "text/plain", size: 5, contentIncluded: false });

    const found = findConversationFile([toolResult("call-1", { type: "content", value: [part] })], "call-1");
    assert.strictEqual(found?.data.toString(), "hello");
    assert.strictEqual(found?.filename, "hello.txt");
  });

  it("rejects unknown IDs and tool results without a file", () => {
    const messages = [toolResult("call-2", { type: "json", value: { ok: true } })];
    assert.isUndefined(findConversationFile(messages, "call-1"));
    assert.isUndefined(findConversationFile(messages, "call-2"));
  });
});
