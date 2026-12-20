import { Github, GithubApp, GithubError, tryGithub } from "#/integrations/github.client";
import { Railway, tryRailway } from "#/integrations/railway.client";
import { effectTool } from "#/utils/ai-tool";
import { retryTransient } from "#/utils/retry";
import dedent from "dedent";
import { Effect, Schema } from "effect";
import { Octokit, RequestError } from "octokit";

const owner = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9-]+$/u)).annotate({ description: "GitHub user or organization that owns the repository" });
const repo = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_.-]+$/u), Schema.makeFilter((value: string) => value !== "." && value !== "..", { toJsonSchema: () => [{}, true] })).annotate({ description: "Repository name without the owner or URL" });

export const makeGithubPrivateTools = Effect.fn("makeGithubPrivateTools")(function* () {
  const octokit = yield* Github;
  const app = yield* GithubApp;
  const railway = yield* Railway;
  const installationTokens = new Set<string>();

  // Require the GitHub App configuration:
  if (app === undefined) return yield* new GithubError({ cause: new Error("GitHub App is not configured") });

  // Revoke the repository tokens given to sandboxes once the reply ends:
  yield* Effect.addFinalizer(() => Effect.forEach(installationTokens, (token) => tryGithub((signal) => new Octokit({ auth: token, retry: { enabled: false }, throttle: { enabled: false } })
    .rest.apps.revokeInstallationAccessToken({ request: { signal } })).pipe(
    Effect.catch((error) => Effect.logWarning("GitHub installation token not revoked:", error)),
  ), { concurrency: "unbounded", discard: true }));

  return {
    githubPrivate_checkAccess: effectTool({
      description: "Check whether the bot's GitHub App can work on a repository, public or private. Also returns the link to install the app or add repositories to it.",
      inputSchema: Schema.Struct({ owner, repo }),
      execute: ({ owner, repo }) => Effect.gen(function* () {
        // Read the app link and find its installation on the repository, if any:
        const { data: githubApp } = yield* tryGithub((signal) => app.octokit.rest.apps.getAuthenticated({ request: { signal } })).pipe(retryTransient);
        const installation = yield* tryGithub((signal) => app.octokit.rest.apps.getRepoInstallation({ owner, repo, request: { signal } })).pipe(
          retryTransient,
          Effect.catchIf((error) => error.cause instanceof RequestError && error.cause.status === 404, () => Effect.succeed(undefined)),
        );
        return { hasAccess: installation !== undefined, permissions: installation?.data.permissions, installUrl: `${githubApp?.html_url ?? ""}/installations/new` };
      }),
    }),
    githubPrivate_cloneRepo: effectTool({
      description: "Clone a repository where the bot's GitHub App is installed into a sandbox VM. Authenticates git and the gh CLI as the bot in the VM, so you can commit, push, and use gh for pull requests, issues and reviews. Returns the clone path. The credentials expire when the reply ends.",
      inputSchema: Schema.Struct({ sandboxId: Schema.String.check(Schema.isMinLength(1)), owner, repo }),
      execute: ({ sandboxId, owner, repo }) => Effect.gen(function* () {
        // Create a token limited to this repository and revoked at the end of the reply:
        const { data: installation } = yield* tryGithub((signal) => app.octokit.rest.apps.getRepoInstallation({ owner, repo, request: { signal } })).pipe(retryTransient);
        const { data: { token } } = yield* tryGithub((signal) => app.octokit.rest.apps.createInstallationAccessToken({ installation_id: installation.id, repositories: [repo], request: { signal } }));
        installationTokens.add(token);

        // Read the bot identity used to author commits:
        const { data: githubApp } = yield* tryGithub((signal) => app.octokit.rest.apps.getAuthenticated({ request: { signal } })).pipe(retryTransient);
        if (githubApp?.slug === undefined) return yield* new GithubError({ cause: new Error("GitHub App identity not found.") });
        const botLogin = `${githubApp.slug}[bot]`;
        const { data: botUser } = yield* tryGithub((signal) => octokit.rest.users.getByUsername({ username: botLogin, request: { signal } })).pipe(retryTransient);

        // Authenticate git and gh in the VM, then clone the repository:
        const path = `/root/repos/${owner}/${repo}`;
        const sandbox = yield* railway.connect(sandboxId);
        const result = yield* tryRailway(() => sandbox.execHttp(dedent`
          set -e
          printf '%s' '${token}' | gh auth login --with-token
          gh auth setup-git
          git config --global user.name '${botLogin}'
          git config --global user.email '${String(botUser.id)}+${botLogin}@users.noreply.github.com'
          gh repo clone '${owner}/${repo}' '${path}'
        `, { timeoutSec: 60 }), "75 seconds");
        if (result.exitCode !== 0) return yield* new GithubError({ cause: new Error(`Clone failed: ${result.stderr}`) });
        return { path };
      }),
    }),
  };
});
