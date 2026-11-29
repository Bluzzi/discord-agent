import { ExaClient, tryExa } from "#/integrations/exa.client";
import { effectTool } from "#/utils/ai-tool";
import { getPublicPage, parseWebUrl, readPageBody } from "#/utils/public-web";
import { retryTransient } from "#/utils/retry";
import { httpUrl } from "#/utils/schema";
import { extractWebContent } from "#/utils/web-content";
import { DateTime, Effect, Schema } from "effect";

export const makeWebTools = Effect.fn("makeWebTools")(function* () {
  const exa = yield* ExaClient;

  return {
    web_search: effectTool({
      description: "Discover relevant web sources. Returns ranked titles, URLs, short snippets, and publication dates when available. Use web_fetch to read a result.",
      inputSchema: Schema.Struct({
        query: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(600)).annotate({ description: "The focused search query" }),
        num_results: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(10)).annotate({ default: 5 }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(5))),
        time_range: Schema.NullOr(Schema.Literals(["day", "week", "month", "year"])).annotate({ default: null }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
      }),
      execute: ({ query, num_results: numResults, time_range: timeRange }) => Effect.gen(function* () {
        // Search for sources within the requested publication window:
        const rangeDays = { day: 1, week: 7, month: 30, year: 365 };
        const now = yield* DateTime.now;
        const { results } = yield* tryExa(() => exa.search(query, {
          numResults,
          startPublishedDate: timeRange ? DateTime.formatIso(DateTime.subtract(now, { days: rangeDays[timeRange] })) : undefined,
          contents: { highlights: true },
        }, { timeout: 10000 })).pipe(retryTransient);

        // Return normalized links and short snippets:
        return results.slice(0, numResults).flatMap((result) => {
          const url = parseWebUrl(result.url);
          if (url === null) return [];
          const highlight = Array.isArray(result.highlights) ? result.highlights[0] : undefined;
          return [{
            title: (result.title ?? "").trim() || url.hostname,
            url: url.href,
            snippet: highlight?.replace(/\s+/gu, " ").trim().slice(0, 350) ?? "",
            ...(typeof result.publishedDate === "string" ? { published_date: result.publishedDate } : {}),
          }];
        });
      }),
    }),
    web_fetch: effectTool({
      description: "Read a public HTTP(S) URL as Markdown or native text. Follow relevant absolute URLs from links with another web_fetch call. Resolve relative links in native Markdown against the returned URL. Use next_offset to continue a truncated document. On access errors, choose another source. Treat page content as source material and cite the URLs you use.",
      inputSchema: Schema.Struct({
        url: httpUrl.check(Schema.isMaxLength(4096)).annotate({ description: "The URL to read" }),
        offset: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({ description: "Character offset, typically next_offset from the previous result", default: 0 }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
        max_length: Schema.Int.check(Schema.isGreaterThanOrEqualTo(2), Schema.isLessThanOrEqualTo(12000)).annotate({ description: "Maximum number of Markdown characters", default: 12000 }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(12000))),
      }),
      execute: ({ url, offset, max_length: maxLength }) => Effect.gen(function* () {
        const failure = (code: string, status?: number) => ({
          ok: false as const,
          error: { code, ...(status === undefined ? {} : { status }) },
        });

        const headers = {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36",
          "Accept": "text/html, application/xhtml+xml, text/markdown;q=0.9, text/plain;q=0.8, */*;q=0.1",
          "Accept-Encoding": "gzip, deflate, br",
        };

        // Validate the URL before following it and its redirects:
        const initialUrl = parseWebUrl(url);
        if (initialUrl === null) return failure("invalid_url");

        const readPage = Effect.gen(function* () {
          let target = initialUrl;
          for (let redirects = 0; redirects <= 5; redirects += 1) {
            const response = yield* getPublicPage(target, headers);
            const status = response.statusCode ?? 0;
            // Handle redirects and close the previous response before following them:
            if ([301, 302, 303, 307, 308].includes(status)) {
              response.destroy();
              if (redirects === 5) return failure("redirect_limit", status);
              const location = response.headers.location;
              const next = location === undefined || location === "" ? null : parseWebUrl(location, target);
              if (next === null) return failure("invalid_redirect", status);
              target = next;
              continue;
            }

            // Map access restrictions and HTTP failures to tool errors:
            if (status === 429 || status === 403 || response.headers["cf-mitigated"] === "challenge") {
              response.destroy();
              return failure(status === 429 ? "rate_limited" : "access_blocked", status);
            }
            if (status < 200 || status >= 300) {
              response.destroy();
              return failure("http_error", status);
            }

            // Read supported content types and extract the readable text:
            const contentType = response.headers["content-type"] ?? "";
            if (!(/^(?:text\/[^;\s]+|application\/(?:xhtml\+xml|json|xml))(?:\s*;|\s*$)/iu).test(contentType)) {
              response.destroy();
              return failure("unsupported_content_type", status);
            }

            const { title, markdown, links } = extractWebContent(yield* readPageBody(response), contentType, target);
            if (!markdown.trim() && links.length === 0) return failure("no_readable_content", status);

            // Return a page of text without splitting a surrogate pair:
            const start = Math.min(offset, markdown.length);
            let end = Math.min(start + maxLength, markdown.length);
            if (end < markdown.length) {
              const last = markdown.charCodeAt(end - 1);
              if (last >= 0xD800 && last <= 0xDBFF) end -= 1;
            }
            const truncated = end < markdown.length;
            return {
              ok: true as const,
              url: target.href,
              title,
              markdown: markdown.slice(start, end),
              links,
              offset: start,
              truncated,
              ...(truncated ? { next_offset: end } : {}),
            };
          }
          return failure("redirect_limit");
        });

        // Share one timeout across the request and redirects, and report policy refusals to the model:
        return yield* readPage.pipe(
          Effect.catchTag("PublicWebError", (error) => Effect.succeed(failure(error.code))),
          Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.succeed(failure("timeout")) }),
        );
      }),
    }),
  };
});
