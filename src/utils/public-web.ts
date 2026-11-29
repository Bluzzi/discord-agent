import type { IncomingMessage, OutgoingHttpHeaders } from "node:http";
import { Effect, Schema } from "effect";
import { lookup } from "node:dns";
import { get as httpGet } from "node:http";
import { get as httpsGet } from "node:https";
import { BlockList, isIP } from "node:net";
import { pipeline } from "node:stream/promises";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

const nonPublic = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const) nonPublic.addSubnet(network, prefix);
nonPublic.addSubnet("2001::", 23, "ipv6");
nonPublic.addSubnet("2001:db8::", 32, "ipv6");
nonPublic.addSubnet("2002::", 16, "ipv6");
nonPublic.addSubnet("3fff::", 20, "ipv6");
const globalIpv6 = new BlockList();
globalIpv6.addSubnet("2000::", 3, "ipv6");

export const isPublicAddress = (address: string) => {
  const family = isIP(address);
  if (family === 4) return !nonPublic.check(address);
  return family === 6 && globalIpv6.check(address, "ipv6") && !nonPublic.check(address, "ipv6");
};

/** A request the public web policy refuses, reported to the model with its code */
export class PublicWebError extends Schema.TaggedError<PublicWebError>()("PublicWebError", {
  code: Schema.Literals(["invalid_url", "non_public_url", "body_too_large", "unsupported_encoding", "invalid_redirect", "redirect_limit", "http_error"]),
}) {
  public override get message() {
    return this.code;
  }
}

/** A network failure while reading a public page */
export class WebRequestError extends Schema.TaggedError<WebRequestError>()("WebRequestError", { cause: Schema.Defect() }) {
  public override get message() {
    return this.cause instanceof Error ? this.cause.message : String(this.cause);
  }
}

const toWebError = (cause: unknown) => cause instanceof PublicWebError ? cause : new WebRequestError({ cause });

export const parseWebUrl = (value: string, base?: URL) => {
  const url = URL.parse(value, base);
  if (url === null || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.href.length > 4096) return null;
  url.hash = "";
  return url;
};

export const getPublicPage = Effect.fn("getPublicPage")(function* (url: URL, headers: OutgoingHttpHeaders) {
  // Reject non-public IP literals and explicit ports:
  const hostname = url.hostname.replace(/^\[|\]$/gu, "");
  if (isIP(hostname) !== 0 && !isPublicAddress(hostname)) return yield* new PublicWebError({ code: "non_public_url" });
  if (url.port) return yield* new PublicWebError({ code: "invalid_url" });

  const get = url.protocol === "https:" ? httpsGet : httpGet;
  return yield* Effect.callback<IncomingMessage, PublicWebError | WebRequestError>((resume) => {
    const request = get(url, {
      headers,
      agent: false,
      // Validate the addresses that the socket can connect to:
      lookup: (host, options, callback) => {
        lookup(host, { ...options, all: true }, (error, addresses) => {
          if (error) return callback(error, "", 0);
          const candidates = addresses.filter(({ address }) => isPublicAddress(address));
          const first = candidates[0];
          if (first === undefined) return callback(new PublicWebError({ code: "non_public_url" }), "", 0);
          if (options.all === true) return callback(null, candidates);
          return callback(null, first.address, first.family);
        });
      },
    }, (response) => resume(Effect.succeed(response)));
    request.on("error", (error) => resume(Effect.fail(toWebError(error))));

    // Abort the request when the caller is interrupted, such as on timeout:
    return Effect.sync(() => request.destroy());
  });
});

const pageMaxBytes = 1024 * 1024;
const decompressors = {
  gzip: createGunzip,
  deflate: createInflate,
  br: createBrotliDecompress,
};

// Collect a Node.js stream within the size limit (pipeline expects an async function):
const collect = (maxBytes: number) => async (source: AsyncIterable<Buffer>) => {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of source) {
    total += chunk.length;
    if (total > maxBytes) throw new PublicWebError({ code: "body_too_large" });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
};

export const readPageBody = Effect.fn("readPageBody")(function* (response: IncomingMessage, maxBytes: number = pageMaxBytes) {
  // Reject oversized responses before reading their bodies:
  const encoding = response.headers["content-encoding"]?.toLowerCase() ?? "identity";
  if (Number(response.headers["content-length"]) > maxBytes) {
    response.destroy();
    return yield* new PublicWebError({ code: "body_too_large" });
  }

  // Apply the same size limit to plain and decompressed bytes:
  if (encoding === "identity") {
    return yield* Effect.tryPromise({ try: () => collect(maxBytes)(response as AsyncIterable<Buffer>), catch: toWebError }).pipe(Effect.onInterrupt(() => Effect.sync(() => response.destroy())));
  }
  if (!Object.hasOwn(decompressors, encoding)) {
    response.destroy();
    return yield* new PublicWebError({ code: "unsupported_encoding" });
  }
  const decompress = decompressors[encoding as keyof typeof decompressors];
  return yield* Effect.tryPromise({ try: (signal) => pipeline(response, decompress(), collect(maxBytes), { signal }), catch: toWebError });
});

/** Download a public HTTP(S) file within a size limit, following up to 5 redirects */
export const downloadPublicFile = Effect.fn("downloadPublicFile")(function* (value: string, maxBytes: number) {
  const initialUrl = parseWebUrl(value);
  if (initialUrl === null) return yield* new PublicWebError({ code: "invalid_url" });
  let url = initialUrl;

  for (let redirects = 0; redirects <= 5; redirects += 1) {
    const response = yield* getPublicPage(url, {});
    const status = response.statusCode ?? 0;

    // Close a redirect response before following its location:
    if ([301, 302, 303, 307, 308].includes(status)) {
      response.destroy();
      const location = response.headers.location;
      const next = location === undefined || location === "" ? null : parseWebUrl(location, url);
      if (next === null) return yield* new PublicWebError({ code: "invalid_redirect" });
      url = next;
      continue;
    }

    // Read a successful response within the size limit:
    if (status < 200 || status >= 300) {
      response.destroy();
      return yield* new PublicWebError({ code: "http_error" });
    }
    return { data: yield* readPageBody(response, maxBytes), contentType: response.headers["content-type"] };
  }
  return yield* new PublicWebError({ code: "redirect_limit" });
}, Effect.timeoutOrElse({ duration: "20 seconds", orElse: () => Effect.fail(new WebRequestError({ cause: new Error("Download timed out") })) }));
