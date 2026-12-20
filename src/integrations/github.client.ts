import { env } from "#/utils/env";
import { isTransientFailure } from "#/utils/retry";
import { Context, Effect, Layer, Redacted, Schema } from "effect";
import { App, Octokit } from "octokit";

export class GithubError extends Schema.TaggedError<GithubError>()("GithubError", { cause: Schema.Defect() }) {
  public override get message() {
    return this.cause instanceof Error ? this.cause.message : String(this.cause);
  }

  public get retryable() {
    return isTransientFailure(this.cause);
  }
}

/** Run a GitHub API call with a timeout and keep its rejection as a typed failure */
export const tryGithub = <A>(call: (signal: AbortSignal) => Promise<A>) => Effect.tryPromise({
  try: call,
  catch: (cause) => new GithubError({ cause }),
}).pipe(Effect.timeoutOrElse({
  duration: "20 seconds",
  orElse: () => Effect.fail(new GithubError({ cause: new Error("GitHub request timed out") })),
}));

export class Github extends Context.Service<Github, Octokit>()("discord-agent/integrations/Github") {
  // Let callers decide which reads are retried:
  public static readonly layer = Layer.effect(Github, Effect.gen(function* () {
    const GITHUB_TOKEN = yield* env.GITHUB_TOKEN;
    return new Octokit({
      auth: GITHUB_TOKEN === undefined ? undefined : Redacted.value(GITHUB_TOKEN),
      userAgent: "discord-ai-bot-github-explorer",
      retry: { enabled: false },
      throttle: { enabled: false },
    });
  }));
}

export class GithubApp extends Context.Service<GithubApp, App | undefined>()("discord-agent/integrations/GithubApp") {
  // Authenticate as the GitHub App when it is configured:
  public static readonly layer = Layer.effect(GithubApp, Effect.gen(function* () {
    const GITHUB_APP_ID = yield* env.GITHUB_APP_ID;
    const GITHUB_APP_PRIVATE_KEY = yield* env.GITHUB_APP_PRIVATE_KEY;
    if (GITHUB_APP_ID === undefined || GITHUB_APP_PRIVATE_KEY === undefined) return undefined;

    return new App({
      appId: GITHUB_APP_ID,
      privateKey: Redacted.value(GITHUB_APP_PRIVATE_KEY),
      Octokit: Octokit.defaults({ userAgent: "discord-ai-bot-github-app", retry: { enabled: false }, throttle: { enabled: false } }),
    });
  }));
}
