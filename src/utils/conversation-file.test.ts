import { assert, describe, it } from "@effect/vitest";
import { conversationFilePart } from "#/utils/conversation-file";

const file = { data: Buffer.from("hello"), filename: "hello.txt", mediaType: "text/plain" };

describe("conversation files", () => {
  it("shows only the metadata to the model", () => {
    const part = conversationFilePart("call-1", file, { contentIncluded: false });
    assert.deepStrictEqual(part, { type: "text", text: JSON.stringify({ fileId: "call-1", filename: "hello.txt", mediaType: "text/plain", size: 5, contentIncluded: false }) });
  });
});
