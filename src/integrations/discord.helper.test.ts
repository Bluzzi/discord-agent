import { assert, describe, it } from "@effect/vitest";
import { DISCORD_MAX_MESSAGE_LENGTH, splitDiscordMessage } from "#/integrations/discord.helper";

const assertWithinLimit = (chunks: readonly string[]) => {
  for (const chunk of chunks) assert.isAtMost(chunk.length, DISCORD_MAX_MESSAGE_LENGTH);
};

describe("splitDiscordMessage", () => {
  it("keeps a message that fits", () => {
    assert.deepStrictEqual(splitDiscordMessage("Hello **world**"), ["Hello **world**"]);
  });

  it("cuts at whitespace without losing text", () => {
    const text = Array.from({ length: 600 }, (_, index) => `word${String(index)}`).join(" ");
    const chunks = splitDiscordMessage(text);
    assert.isAbove(chunks.length, 1);
    assertWithinLimit(chunks);
    assert.strictEqual(chunks.join(""), text);
    for (const chunk of chunks.slice(0, -1)) assert.isTrue(chunk.endsWith(" "));
  });

  it("prefers a paragraph break that fills at least half the message", () => {
    const first = `${"a ".repeat(750)}\n\n`;
    const second = "b ".repeat(500);
    assert.deepStrictEqual(splitDiscordMessage(first + second), [first, second]);
  });

  it("never cuts inside a Markdown link", () => {
    const link = "[the documentation](https://example.com/a/very/long/path)";
    const text = `${"x ".repeat(990)}${link} end`;
    const chunks = splitDiscordMessage(text);
    assertWithinLimit(chunks);
    assert.isTrue(chunks.some((chunk) => chunk.includes(link)));
  });

  it("reopens an oversized code block in each message", () => {
    const code = Array.from({ length: 400 }, (_, index) => `const value${String(index)} = ${String(index)};`).join("\n");
    const chunks = splitDiscordMessage(`\`\`\`ts\n${code}\n\`\`\``);
    assert.isAbove(chunks.length, 1);
    assertWithinLimit(chunks);
    for (const chunk of chunks) {
      assert.isTrue(chunk.startsWith("```ts\n"));
      assert.isTrue(chunk.endsWith("```"));
    }
  });

  it("prefixes continuations after a line break when requested", () => {
    const text = `${"a ".repeat(750)}\n${"b ".repeat(500)}`;
    const [first, second] = splitDiscordMessage(text, { prefixContinuations: true });
    assert.isTrue(first?.endsWith("\n"));
    assert.isTrue(second?.startsWith(".\nb"));
  });

  it("does not split a surrogate pair", () => {
    const text = `${"a".repeat(DISCORD_MAX_MESSAGE_LENGTH - 1)}😀${"b".repeat(10)}`;
    const [first, second] = splitDiscordMessage(text);
    assert.strictEqual(first, "a".repeat(DISCORD_MAX_MESSAGE_LENGTH - 1));
    assert.isTrue(second?.startsWith("😀"));
  });
});
