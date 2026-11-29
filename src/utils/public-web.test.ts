import { assert, describe, it } from "@effect/vitest";
import { downloadPublicFile, getPublicPage, isPublicAddress, parseWebUrl } from "#/utils/public-web";
import { Effect } from "effect";

describe("parseWebUrl", () => {
  it("keeps HTTP(S) URLs and drops the fragment", () => {
    assert.strictEqual(parseWebUrl("https://example.com/page#section")?.href, "https://example.com/page");
    assert.strictEqual(parseWebUrl("/docs", new URL("https://example.com/a/b"))?.href, "https://example.com/docs");
  });

  it("rejects other protocols, credentials and oversized URLs", () => {
    assert.isNull(parseWebUrl("ftp://example.com/file"));
    assert.isNull(parseWebUrl("data:text/plain,hello"));
    assert.isNull(parseWebUrl("https://user:secret@example.com/"));
    assert.isNull(parseWebUrl(`https://example.com/${"a".repeat(4096)}`));
    assert.isNull(parseWebUrl("not a url"));
  });
});

describe("isPublicAddress", () => {
  it.each(["10.0.0.1", "127.0.0.1", "169.254.169.254", "172.16.5.4", "192.168.1.1", "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "fe80::1", "fc00::1", "2001:db8::1", "::ffff:127.0.0.1"])("refuses the non-public address %s", (address) => {
    assert.isFalse(isPublicAddress(address));
  });

  it.each(["1.1.1.1", "8.8.8.8", "2606:4700:4700::1111"])("accepts the public address %s", (address) => {
    assert.isTrue(isPublicAddress(address));
  });

  it("refuses values that are not IP addresses", () => {
    assert.isFalse(isPublicAddress("example.com"));
  });
});

describe("getPublicPage", () => {
  it.effect("refuses private IP literals before any request", () => Effect.gen(function* () {
    for (const url of ["http://127.0.0.1/", "http://[::1]/", "http://169.254.169.254/latest/meta-data"]) {
      const error = yield* Effect.flip(getPublicPage(new URL(url), {}));
      assert.strictEqual(error._tag, "PublicWebError");
      assert.strictEqual(error._tag === "PublicWebError" ? error.code : undefined, "non_public_url");
    }
  }));

  it.effect("refuses explicit ports", () => Effect.gen(function* () {
    const error = yield* Effect.flip(getPublicPage(new URL("https://example.com:8443/"), {}));
    assert.strictEqual(error._tag === "PublicWebError" ? error.code : undefined, "invalid_url");
  }));
});

describe("downloadPublicFile", () => {
  it.effect("refuses URLs that are not public HTTP(S) before any request", () => Effect.gen(function* () {
    for (const [url, code] of [["file:///app/.env", "invalid_url"], ["http://169.254.169.254/latest/meta-data", "non_public_url"], ["http://[::1]/", "non_public_url"]] as const) {
      const error = yield* Effect.flip(downloadPublicFile(url, 1024));
      assert.strictEqual(error._tag === "PublicWebError" ? error.code : undefined, code);
    }
  }));
});
