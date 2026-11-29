import { assert, describe, it } from "@effect/vitest";
import { extractWebContent } from "#/utils/web-content";

const pageUrl = new URL("https://example.com/articles/effect");

describe("extractWebContent", () => {
  it("keeps the main content as Markdown without page chrome", () => {
    const html = `
      <html><head><title>Effect guide</title><script>alert("x")</script></head>
      <body>
        <nav><a href="/docs">Docs</a></nav>
        <main><h1>Typed errors</h1><p>Use <code>Schema.TaggedError</code> for failures.</p></main>
        <footer>Footer text</footer>
      </body></html>
    `;
    const { title, markdown } = extractWebContent(Buffer.from(html), "text/html; charset=utf-8", pageUrl);

    assert.strictEqual(title, "Effect guide");
    assert.include(markdown, "# Typed errors");
    assert.include(markdown, "`Schema.TaggedError`");
    assert.notInclude(markdown, "alert");
    assert.notInclude(markdown, "Footer text");
  });

  it("collects labeled links without tracking parameters, social or sign-in pages", () => {
    const html = `
      <html><body>
        <nav><a href="/docs">Docs</a><a href="https://other.example/docs">External nav</a></nav>
        <main>
          <a href="/guide?utm_source=newsletter&page=2">Guide</a>
          <a href="https://twitter.com/effect">Twitter</a>
          <a href="/login">Log in</a>
          <a href="#top">Top</a>
          <a href="/empty"></a>
        </main>
      </body></html>
    `;
    const { links } = extractWebContent(Buffer.from(html), "text/html", pageUrl);

    assert.deepStrictEqual(links, [
      { text: "Guide", url: "https://example.com/guide?page=2" },
      { text: "Docs", url: "https://example.com/docs" },
    ]);
  });

  it("decodes plain text with its declared charset", () => {
    const { title, markdown, links } = extractWebContent(Buffer.from("Café crème", "latin1"), "text/plain; charset=iso-8859-1", pageUrl);

    assert.strictEqual(title, "example.com");
    assert.strictEqual(markdown, "Café crème");
    assert.deepStrictEqual(links, []);
  });

  it("falls back to UTF-8 for an unknown charset", () => {
    const { markdown } = extractWebContent(Buffer.from("Résumé"), "text/plain; charset=unknown-charset", pageUrl);
    assert.strictEqual(markdown, "Résumé");
  });
});
