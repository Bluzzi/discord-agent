import { Github, GithubError, tryGithub } from "#/integrations/github.client";
import { effectTool } from "#/utils/ai-tool";
import { retryTransient } from "#/utils/retry";
import dedent from "dedent";
import { Effect, Schema } from "effect";
import { posix } from "node:path";

const owner = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9-]+$/u)).annotate({ description: "GitHub user or organization that owns the public repository" });
const repo = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_.-]+$/u), Schema.makeFilter((value: string) => value !== "." && value !== "..", { toJsonSchema: () => [{}, true] })).annotate({ description: "Repository name without the owner or URL" });
const gitRef = Schema.String.check(Schema.isMinLength(1), Schema.makeFilter((value: string) => value !== "." && value !== "..", { toJsonSchema: () => [{}, true] }));

export const makeGithubPublicTools = Effect.fn("makeGithubPublicTools")(function* () {
  const octokit = yield* Github;

  return {
    githubPublic_getRepoInfo: effectTool({
      description: "Get public GitHub repository metadata, including its default branch, license and open issue count.",
      inputSchema: Schema.Struct({ owner, repo }),
      execute: ({ owner, repo }) => Effect.gen(function* () {
        // Select the repository metadata and return the license as an SPDX identifier:
        const { data } = yield* tryGithub((signal) => octokit.rest.repos.get({ owner, repo, request: { signal } })).pipe(retryTransient);
        const { full_name, description, default_branch, language, stargazers_count, topics, license, pushed_at, open_issues_count } = data;
        return { full_name, description, default_branch, language, stargazers_count, topics, license: license?.spdx_id, pushed_at, open_issues_count };
      }),
    }),
    githubPublic_getRepoTree: effectTool({
      description: "List file paths and sizes from a recursive GitHub tree. Use a branch, tag or full SHA, and optionally narrow by directory or pattern. A truncated result is incomplete.",
      inputSchema: Schema.Struct({
        owner,
        repo,
        branch: Schema.optionalKey(gitRef.annotate({ description: "Branch, tag or SHA. Defaults to the repository's default branch." })),
        path_prefix: Schema.optionalKey(Schema.String.annotate({ description: "Directory prefix relative to the repository root" })),
        pattern: Schema.optionalKey(Schema.String.annotate({ description: "Path substring or glob, for example **/*.ts" })),
      }),
      execute: ({ owner, repo, branch, path_prefix: pathPrefix, pattern }) => Effect.gen(function* () {
        // Fetch the tree and select files matching the supplied path filters:
        const { data } = yield* tryGithub((signal) => octokit.rest.git.getTree({ owner, repo, tree_sha: branch ?? "HEAD", recursive: "1", request: { signal } })).pipe(retryTransient);
        const prefix = pathPrefix?.replace(/\/+$/u, "") ?? "";
        const files = data.tree.filter(({ path, type }) => type === "blob"
          && (!prefix || path === prefix || path.startsWith(`${prefix}/`))
          && (pattern === undefined || path.includes(pattern) || posix.matchesGlob(path, pattern)))
          .map(({ path, size }) => ({ path, size }));
        return { sha: data.sha, truncated: data.truncated, files };
      }),
    }),
    githubPublic_readFile: effectTool({
      description: "Read a public GitHub text file with numbered lines. Without end_line, returns up to 300 lines from start_line (default 1).",
      inputSchema: Schema.Struct({
        owner,
        repo,
        path: Schema.String.check(Schema.isMinLength(1)).annotate({ description: "File path relative to the repository root" }),
        ref: Schema.optionalKey(gitRef.annotate({ description: "Branch, tag or commit SHA" })),
        start_line: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0)).annotate({ description: "First line to read, inclusive (1-based)" })),
        end_line: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0)).annotate({ description: "Last line to read, inclusive (1-based)" })),
      }),
      execute: ({ owner, repo, path, ref, start_line: startLine = 1, end_line: endLine }) => Effect.gen(function* () {
        // Validate the requested range and require a Base64-encoded file:
        if (endLine !== undefined && endLine < startLine) return yield* new GithubError({ cause: new Error("end_line must be at least start_line.") });
        const { data } = yield* tryGithub((signal) => octokit.rest.repos.getContent({ owner, repo, path, ref, request: { signal } })).pipe(retryTransient);
        if (Array.isArray(data) || data.type !== "file" || data.encoding !== "base64") {
          return yield* new GithubError({ cause: new Error("GitHub did not return readable file content for this path.") });
        }

        // Decode text and number the requested lines:
        const content = yield* Effect.try({
          try: () => new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(data.content, "base64")),
          catch: (cause) => new GithubError({ cause }),
        });
        if (content.includes("\0")) return yield* new GithubError({ cause: new Error("GitHub file is binary.") });
        const lines = content.split(/\r\n|\r|\n/u);
        if (lines.at(-1) === "") lines.pop();
        return {
          path,
          total_lines: lines.length,
          content: lines.slice(startLine - 1, endLine ?? startLine + 299)
            .map((line, index) => `${String(startLine + index)}: ${line}`).join("\n"),
        };
      }),
    }),
    githubPublic_searchCode: effectTool({
      description: "Search code in a public GitHub repository's default branch and return matching excerpts. This GitHub endpoint requires authentication.",
      inputSchema: Schema.Struct({
        owner,
        repo,
        query: Schema.String.check(Schema.isMinLength(1)).annotate({ description: "GitHub code search terms or qualifiers" }),
        limit: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(20)).annotate({ default: 10 }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(10))),
      }),
      execute: ({ owner, repo, query, limit }) => Effect.gen(function* () {
        // Request matching excerpts and keep results from the requested repository:
        const { data } = yield* tryGithub((signal) => octokit.rest.search.code({
          q: `${query} repo:${owner}/${repo}`,
          per_page: limit,
          headers: { accept: "application/vnd.github.text-match+json" },
          request: { signal },
        })).pipe(retryTransient);
        return data.items.filter((item) => item.repository.full_name.toLowerCase() === `${owner}/${repo}`.toLowerCase())
          .map(({ path, html_url, text_matches }) => ({ path, html_url, text_matches }));
      }),
    }),
    githubPublic_searchIssues: effectTool({
      description: "Find issues, pull requests or GitHub Discussions in a public repository. Use type discussion to search GitHub Discussions with authentication.",
      inputSchema: Schema.Struct({
        owner,
        repo,
        query: Schema.optionalKey(Schema.String),
        state: Schema.Literals(["open", "closed", "all"]).annotate({ default: "all" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed("all" as const))),
        type: Schema.Literals(["issue", "pr", "all", "discussion"]).annotate({ description: "Use all for issues and pull requests together", default: "all" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed("all" as const))),
        limit: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(20)).annotate({ default: 10 }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(10))),
      }),
      execute: ({ owner, repo, query, state, type, limit }) => Effect.gen(function* () {
        // Scope the search to the requested repository and state:
        const searchQuery = [query, `repo:${owner}/${repo}`, state === "all" ? undefined : `is:${state}`].filter(Boolean).join(" ");

        // Use GraphQL for discussions and keep matches from the public repository:
        if (type === "discussion") {
          const { search } = yield* tryGithub((signal) => octokit.graphql<{ search: { nodes: ({ repository: { nameWithOwner: string; visibility: string } } | null)[] } }>(dedent`
            query($q: String!, $limit: Int!) {
              search(query: $q, type: DISCUSSION, first: $limit) {
                nodes {
                  ... on Discussion {
                    number title url closed createdAt updatedAt
                    author { login }
                    category { name }
                    comments { totalCount }
                    repository { nameWithOwner visibility }
                  }
                }
              }
            }
          `, { q: searchQuery, limit, request: { signal } })).pipe(retryTransient);
          return search.nodes.filter((item) => item?.repository.visibility === "PUBLIC"
            && item.repository.nameWithOwner.toLowerCase() === `${owner}/${repo}`.toLowerCase());
        }

        // Search issues and pull requests and keep matches from the requested repository:
        const { data } = yield* tryGithub((signal) => octokit.rest.search.issuesAndPullRequests({
          q: type === "all" ? searchQuery : `${searchQuery} is:${type}`,
          per_page: limit,
          request: { signal },
        })).pipe(retryTransient);
        const repositoryUrl = `https://api.github.com/repos/${owner}/${repo}`.toLowerCase();
        return data.items.filter((issue) => issue.repository_url.toLowerCase() === repositoryUrl)
          .map(({ number, title, state, pull_request, labels, user, created_at, updated_at, comments, body, html_url }) => ({
            number,
            title,
            state,
            is_pr: pull_request !== undefined,
            labels: labels.map((label) => typeof label === "string" ? label : label.name),
            author: user?.login,
            created_at,
            updated_at,
            comments_count: comments,
            body_excerpt: body?.slice(0, 400),
            html_url,
          }));
      }),
    }),
    githubPublic_getIssueOrPr: effectTool({
      description: "Read a public GitHub issue or pull request with comments and optional PR file summaries. The authenticated discussion mode includes the first 50 comments and first 10 replies per comment, with pagination indicators.",
      inputSchema: Schema.Struct({
        owner,
        repo,
        number: Schema.Int.check(Schema.isGreaterThan(0)).annotate({ description: "Issue, pull request or discussion number within the repository" }),
        include_pr_files: Schema.Boolean.annotate({ description: "Include changed files and patch excerpts for pull requests", default: false }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
        type: Schema.Literals(["issue_or_pr", "discussion"]).annotate({ description: "Select the GitHub resource to read", default: "issue_or_pr" }).pipe(Schema.withDecodingDefaultKey(Effect.succeed("issue_or_pr" as const))),
      }),
      execute: ({ owner, repo, number, include_pr_files: includeFiles, type }) => Effect.gen(function* () {
        // Read the discussion and check its repository visibility:
        if (type === "discussion") {
          const result = yield* tryGithub((signal) => octokit.graphql<{ repository: { visibility: string; discussion: unknown } | null }>(dedent`
            query($owner: String!, $repo: String!, $number: Int!) {
              repository(owner: $owner, name: $repo) {
                visibility
                discussion(number: $number) {
                  number title body url closed createdAt updatedAt
                  author { login }
                  answer { url }
                  comments(first: 50) {
                    totalCount
                    pageInfo { hasNextPage }
                    nodes {
                      body url createdAt author { login }
                      replies(first: 10) {
                        totalCount
                        pageInfo { hasNextPage }
                        nodes { body url createdAt author { login } }
                      }
                    }
                  }
                }
              }
            }
          `, { owner, repo, number, request: { signal } })).pipe(retryTransient);
          if (result.repository?.visibility !== "PUBLIC" || result.repository.discussion === null) {
            return yield* new GithubError({ cause: new Error("Discussion not found in a public GitHub repository.") });
          }
          return result.repository.discussion;
        }

        // Read the issue or pull request and paginate its comments:
        const issueParams = { owner, repo, issue_number: number };
        const { data: issue } = yield* tryGithub((signal) => octokit.rest.issues.get({ ...issueParams, request: { signal } })).pipe(retryTransient);
        const comments = yield* tryGithub((signal) => octokit.paginate(octokit.rest.issues.listComments, { ...issueParams, request: { signal } }, (page) => page.data.map(({ user, body, created_at, html_url }) => ({ author: user?.login, body, created_at, html_url })))).pipe(retryTransient);

        // Include changed files with bounded patch excerpts when requested:
        const files = issue.pull_request && includeFiles ? yield* tryGithub((signal) => octokit.paginate(octokit.rest.pulls.listFiles, { owner, repo, pull_number: number, request: { signal } }, (page) => page.data.map(({ filename, status, additions, deletions, patch }) => ({
          filename,
          status,
          additions,
          deletions,
          patch_excerpt: patch?.slice(0, 1500),
        })))).pipe(retryTransient) : undefined;
        const { title, state, body, html_url } = issue;
        return { number, title, state, body, html_url, is_pr: issue.pull_request !== undefined, comments, files };
      }),
    }),
    githubPublic_listCommits: effectTool({
      description: "List the latest commits of a public GitHub repository with their titles and tags. Tags are matched from the repository's first 100 tags.",
      inputSchema: Schema.Struct({
        owner,
        repo,
        ref: Schema.optionalKey(gitRef.annotate({ description: "Branch, tag or SHA to start from. Defaults to the repository's default branch." })),
        limit: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100)).annotate({ default: 20 }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(20))),
      }),
      execute: ({ owner, repo, ref, limit }) => Effect.gen(function* () {
        // Fetch the latest commits and the tags in parallel:
        const [{ data: commits }, { data: tags }] = yield* Effect.all([
          tryGithub((signal) => octokit.rest.repos.listCommits({ owner, repo, sha: ref, per_page: limit, request: { signal } })).pipe(retryTransient),
          tryGithub((signal) => octokit.rest.repos.listTags({ owner, repo, per_page: 100, request: { signal } })).pipe(retryTransient),
        ], { concurrency: "unbounded" });

        // Attach the tag names pointing to each commit:
        return commits.map(({ sha, commit, author }) => ({
          sha,
          title: commit.message.split("\n")[0],
          tags: tags.filter((tag) => tag.commit.sha === sha).map((tag) => tag.name),
          author: author?.login ?? commit.author?.name,
          date: commit.author?.date,
        }));
      }),
    }),
    githubPublic_getCommit: effectTool({
      description: "Read a public GitHub commit with its message and changed files with patch excerpts.",
      inputSchema: Schema.Struct({
        owner,
        repo,
        ref: gitRef.annotate({ description: "Commit SHA, branch or tag" }),
      }),
      execute: ({ owner, repo, ref }) => Effect.gen(function* () {
        // Read the commit and bound each file patch:
        const { data } = yield* tryGithub((signal) => octokit.rest.repos.getCommit({ owner, repo, ref, request: { signal } })).pipe(retryTransient);
        const { sha, commit, author, stats, html_url } = data;
        return {
          sha,
          message: commit.message,
          author: author?.login ?? commit.author?.name,
          date: commit.author?.date,
          stats,
          html_url,
          files: data.files?.map(({ filename, status, additions, deletions, patch }) => ({ filename, status, additions, deletions, patch_excerpt: patch?.slice(0, 1500) })),
        };
      }),
    }),
    githubPublic_compareCommits: effectTool({
      description: "Compare two refs of a public GitHub repository and list the commits and changed files with patch excerpts. Returns at most 250 commits and 300 files.",
      inputSchema: Schema.Struct({
        owner,
        repo,
        base: gitRef.annotate({ description: "Starting branch, tag or commit SHA" }),
        head: gitRef.annotate({ description: "Ending branch, tag or commit SHA" }),
      }),
      execute: ({ owner, repo, base, head }) => Effect.gen(function* () {
        // Compare the refs and keep the first line of each commit message:
        const { data } = yield* tryGithub((signal) => octokit.rest.repos.compareCommitsWithBasehead({ owner, repo, basehead: `${base}...${head}`, request: { signal } })).pipe(retryTransient);
        const { status, ahead_by, behind_by, total_commits, html_url } = data;
        return {
          status,
          ahead_by,
          behind_by,
          total_commits,
          html_url,
          commits: data.commits.map(({ sha, commit, author }) => ({ sha, message: commit.message.split("\n")[0], author: author?.login ?? commit.author?.name, date: commit.author?.date })),
          files: data.files?.map(({ filename, status, additions, deletions, patch }) => ({ filename, status, additions, deletions, patch_excerpt: patch?.slice(0, 1500) })),
        };
      }),
    }),
  };
});
