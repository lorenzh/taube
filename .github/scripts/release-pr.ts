import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isPluginManifest,
  nextVersion,
  prepareVersionUpdate,
  type ReleaseKind,
  requiredVersionFiles,
} from "../../scripts/version";
import { bootstrap, notes } from "./github-release";
import { publishedNextHead } from "./publish-npm";

import { currentChecklist, releaseBody } from "./release-checklist";

const branch = "release/next";
const changelog = "CHANGELOG.md";
const heading = "# Changelog\n\n";
const entryPattern =
  /^# Changelog\n\n## (\d+\.\d+\.\d+)\n\n<!-- release-pr (patch|minor|major) ([a-f0-9]{40}) ([a-f0-9]{40}) -->\n\n/;
const shaPattern = /^[a-f0-9]{40}$/;
const versionTag = /^v(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/;

function git(...args: string[]) {
  return execFileSync("git", args, {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
}

function read(ref: string, path: string): string {
  return git("show", `${ref}:${path}`);
}

function readChangelog(ref: string) {
  return git("ls-tree", "--name-only", ref, "--", changelog).trim()
    ? read(ref, changelog)
    : heading;
}

function sourceVersion(ref: string): string {
  return JSON.parse(read(ref, "package.json")).version;
}

function metadata(source: string) {
  const match = entryPattern.exec(source);
  return (
    match && {
      version: match[1],
      bump: match[2] as ReleaseKind,
      snapshot: match[3],
      previous: match[4],
    }
  );
}

function isBump(value: string): value is ReleaseKind {
  return value === "patch" || value === "minor" || value === "major";
}

function manifestPaths(ref: string) {
  return git("ls-tree", "-r", "--name-only", "-z", ref)
    .split("\0")
    .filter((path) => path === "package.json" || isPluginManifest(path));
}

function releaseFiles(snapshot: string, previous: string, bump: ReleaseKind) {
  if (
    !shaPattern.test(snapshot) ||
    !shaPattern.test(previous) ||
    !git("rev-list", "--first-parent", snapshot).split("\n").includes(previous)
  ) {
    throw new Error("The release notes baseline is outside main history");
  }
  const version = nextVersion(sourceVersion(snapshot), bump);
  const changes = notes(previous, snapshot).replace(
    /(?:\n\n)?<!-- [^\n]+ -->$/,
    "",
  );
  const old = readChangelog(snapshot);
  if (!old.startsWith(heading))
    throw new Error("Expected the generated changelog");
  const files = new Map(
    manifestPaths(snapshot).map((path) => [
      path,
      prepareVersionUpdate(path, read(snapshot, path), version).updated,
    ]),
  );
  for (const path of requiredVersionFiles) {
    if (!files.has(path)) throw new Error(`Missing release manifest ${path}`);
  }
  files.set(
    changelog,
    `${heading}## ${version}\n\n<!-- release-pr ${bump} ${snapshot} ${previous} -->\n\n${changes || "No changes yet."}\n\n${old.slice(heading.length)}`,
  );
  return { version, changes, files };
}

export function verifyRelease(snapshot: string, head: string) {
  const state = metadata(readChangelog(head));
  if (
    !state ||
    state.snapshot !== snapshot ||
    git("rev-parse", `${head}^`).trim() !== snapshot
  ) {
    throw new Error("The release must be based on the current main commit");
  }
  const { version, changes, files } = releaseFiles(
    snapshot,
    state.previous,
    state.bump,
  );
  const changedPaths = git(
    "diff",
    "--name-only",
    "--no-renames",
    "-z",
    snapshot,
    head,
  )
    .split("\0")
    .filter(Boolean);
  if (
    !changes ||
    version !== state.version ||
    changedPaths.length !== files.size ||
    changedPaths.some(
      (path) =>
        !files.has(path) ||
        read(head, path) !== files.get(path) ||
        !git("ls-tree", head, "--", path).startsWith("100644 blob "),
    )
  ) {
    throw new Error(
      "The release must contain new notes and only the generated release changes",
    );
  }
  return { version, changes, previous: state.previous };
}

function verifyChange(base: string, head: string, release: boolean) {
  if (release) {
    verifyRelease(base, head);
    return;
  }
  // The old workflow prepares the rollout PR before this script exists on main.
  const legacy = !git("ls-tree", base, "--", ".github/scripts/release-pr.ts");
  const current = sourceVersion(base);
  const expected = legacy ? nextVersion(current, "patch") : current;
  if (readChangelog(base) !== readChangelog(head))
    throw new Error("The release workflow owns CHANGELOG.md");
  for (const path of manifestPaths(head)) {
    if (JSON.parse(read(head, path)).version !== expected)
      throw new Error(`${path}: expected version ${expected}`);
  }
}

function gh<T>(...args: string[]): T {
  const data = execFileSync("gh", args, {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  return data.trim() ? JSON.parse(data) : (undefined as T);
}

function api<T>(path: string, method = "GET", data?: object): T {
  const args = ["api", "-X", method, path];
  if (data) {
    for (const [key, value] of Object.entries(data)) {
      args.push(typeof value === "string" ? "-f" : "-F", `${key}=${value}`);
    }
  }
  return gh<T>(...args);
}

interface PullRequest {
  number: number;
  node_id: string;
  title: string;
  body: string | null;
  draft: boolean;
  user: { login: string };
  head: { sha: string; repo: { full_name: string } };
}

interface Publication {
  tag_name: string;
  draft: boolean;
  prerelease: boolean;
}

function parseOverride(requested: string) {
  const override = requested === "" ? undefined : requested;
  if (override !== undefined && !isBump(override))
    throw new Error("Expected patch, minor, or major");
  return override;
}

function requireRepository() {
  const repo = process.env.GITHUB_REPOSITORY;
  if (!repo || !process.env.GH_TOKEN)
    throw new Error("Expected a GitHub repository and token");
  return repo;
}

function listPublications(path: string) {
  return gh<Publication[][]>(
    "api",
    "--paginate",
    "--slurp",
    `${path}/releases?per_page=100`,
  )
    .flat()
    .filter((r) => !r.draft && !r.prerelease && versionTag.test(r.tag_name));
}

function publishedCommits(publications: Publication[]) {
  return new Map(
    publications.map((r) => [
      git("rev-parse", `refs/tags/${r.tag_name}^{commit}`).trim(),
      r.tag_name,
    ]),
  );
}

function previousRelease(snapshot: string, published: Map<string, string>) {
  return (
    git("rev-list", "--first-parent", snapshot)
      .split("\n")
      .find((sha) => published.has(sha)) ?? bootstrap
  );
}

function findReleasePull(path: string, repo: string) {
  const prs = api<PullRequest[]>(
    `${path}/pulls?state=open&head=${repo.split("/")[0]}:${branch}`,
  );
  const pr = prs[0];
  if (
    pr &&
    (pr.user.login !== "github-actions[bot]" || pr.head.repo.full_name !== repo)
  )
    throw new Error(`Expected a bot-owned ${branch} branch`);
  return pr;
}

function releaseLine(pr: PullRequest | undefined) {
  const remoteRef = `refs/remotes/origin/${branch}`;
  const line = git("for-each-ref", "--format=%(objectname)", remoteRef).trim();
  if (pr && pr.head.sha !== line)
    throw new Error("The release head changed during refresh");
  const pending = line && metadata(readChangelog(line));
  if (line && !pending)
    throw new Error(`The reserved branch ${branch} has no release metadata`);
  return { line, pending };
}

function requireNewTag(version: string, publications: Publication[]) {
  if (
    publications.some((r) => r.tag_name === `v${version}`) ||
    git("tag", "--list", `v${version}`).trim()
  ) {
    throw new Error(`Tag v${version} already exists`);
  }
}

function releaseCommitCurrent(
  head: string,
  snapshot: string,
  files: Map<string, string>,
) {
  return (
    Boolean(head) &&
    git("rev-parse", `${head}^`).trim() === snapshot &&
    [...files].every(
      ([file, source]) =>
        Boolean(git("ls-tree", head, "--", file)) &&
        read(head, file) === source,
    )
  );
}

function pushReleaseCommit(
  snapshot: string,
  line: string,
  version: string,
  files: Map<string, string>,
) {
  git("switch", "--detach", snapshot);
  for (const [file, source] of files) writeFileSync(file, source);
  git("add", "--", ...files.keys());
  git(
    "-c",
    "user.name=github-actions[bot]",
    "-c",
    "user.email=41898282+github-actions[bot]@users.noreply.github.com",
    "commit",
    "-m",
    `chore: release v${version}`,
  );
  const head = git("rev-parse", "HEAD").trim();
  git(
    "push",
    `--force-with-lease=refs/heads/${branch}:${line}`,
    "origin",
    `${head}:refs/heads/${branch}`,
  );
  return head;
}

export function releasePullPatch(
  pr: Pick<PullRequest, "title" | "body">,
  title: string,
  body: string,
  head: string,
) {
  if (!currentChecklist(pr.body ?? "", head)) return { title, body };
  if (pr.title !== title) return { title };
  return undefined;
}

function upsertReleasePull(
  path: string,
  pr: PullRequest | undefined,
  version: string,
  bump: string,
  changes: string,
  head: string,
) {
  const title = `chore: release v${version}`;
  const body = releaseBody(bump, changes, head);
  const pull =
    pr ??
    api<PullRequest>(`${path}/pulls`, "POST", {
      head: branch,
      base: "main",
      title,
      body,
      draft: !changes,
    });
  if (pr) {
    const patch = releasePullPatch(pr, title, body, head);
    if (patch) api(`${path}/pulls/${pr.number}`, "PATCH", patch);
  }
  if (pull.draft && changes) {
    gh(
      "api",
      "graphql",
      "-f",
      "query=mutation($id: ID!) { markPullRequestReadyForReview(input: {pullRequestId: $id}) { pullRequest { id } } }",
      "-f",
      `id=${pull.node_id}`,
    );
  }
  return pull;
}

function dispatchReleaseChecks(path: string, pull: PullRequest, head: string) {
  for (const [workflow, inputs] of [
    ["ci.yml", { pull_request: String(pull.number), head_sha: head }],
    ["pr-title-status.yml", { head_sha: head }],
  ] as const) {
    const dir = mkdtempSync(join(tmpdir(), "taube-dispatch-"));
    try {
      const file = join(dir, "inputs.json");
      writeFileSync(file, JSON.stringify({ ref: "main", inputs }));
      gh(
        "api",
        "-X",
        "POST",
        `${path}/actions/workflows/${workflow}/dispatches`,
        "--input",
        file,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

function syncRelease(requested: string) {
  const override = parseOverride(requested);
  const repo = requireRepository();
  const path = `repos/${repo}`;
  git("fetch", "--tags", "origin");
  const snapshot = git("rev-parse", "origin/main").trim();
  const publications = listPublications(path);
  const published = publishedCommits(publications);
  const current = metadata(readChangelog(snapshot));
  if (
    current &&
    !publications.some((r) => r.tag_name === `v${current.version}`)
  ) {
    console.log(`Waiting for v${current.version} to finish publishing`);
    return;
  }
  const previous = previousRelease(snapshot, published);

  const pr = findReleasePull(path, repo);
  const { line, pending } = releaseLine(pr);
  // Once a release merges, the branch may still exist with its old version.
  const bump =
    override ??
    (pending && pending.version !== current?.version ? pending.bump : "patch");
  const { version, changes, files } = releaseFiles(snapshot, previous, bump);
  requireNewTag(version, publications);
  const head = releaseCommitCurrent(line, snapshot, files)
    ? line
    : pushReleaseCommit(snapshot, line, version, files);

  const pull = upsertReleasePull(path, pr, version, bump, changes, head);
  dispatchReleaseChecks(path, pull, head);
}

export function prereleaseVersion(current: string, run: string) {
  if (!/^[1-9]\d*$/.test(run))
    throw new Error("Expected a workflow run number");
  return `${nextVersion(current, "patch")}-next.${run}`;
}

async function classifyNext(head: string) {
  if (!shaPattern.test(head)) throw new Error("Expected a main commit SHA");
  if (readChangelog(head) !== readChangelog(`${head}^`)) return;
  const repo = process.env.GITHUB_REPOSITORY;
  const { sha: main } = api<{ sha: string }>(`repos/${repo}/commits/main`);
  if (main !== head || (await publishedNextHead()) === head) return;
  const version = prereleaseVersion(
    sourceVersion(head),
    process.env.GITHUB_RUN_NUMBER ?? "",
  );
  appendFileSync(
    process.env.GITHUB_OUTPUT as string,
    `prerelease=${version}\n`,
  );
}

function classify(head: string) {
  if (!shaPattern.test(head)) throw new Error("Expected a main commit SHA");
  const parent = git("rev-parse", `${head}^`).trim();
  const mergedChangelog = readChangelog(head);
  if (mergedChangelog === readChangelog(parent)) return;
  const { version } = verifyRelease(parent, head);
  const repo = process.env.GITHUB_REPOSITORY;
  const pulls = api<
    {
      merged_at: string | null;
      merge_commit_sha: string;
      user: { login: string };
      base: { ref: string };
      head: { ref: string; repo: { full_name: string } | null };
    }[]
  >(`repos/${repo}/commits/${head}/pulls`);
  if (
    !pulls.some(
      (pr) =>
        pr.merged_at &&
        pr.merge_commit_sha === head &&
        pr.base.ref === "main" &&
        pr.user.login === "github-actions[bot]" &&
        pr.head.ref === branch &&
        pr.head.repo?.full_name === repo,
    )
  ) {
    throw new Error("Expected a merged release pull request for this commit");
  }
  appendFileSync(process.env.GITHUB_OUTPUT as string, `version=${version}\n`);
}

if (import.meta.main) {
  const [mode, base, head, kind] = process.argv.slice(2);
  if (mode === "sync") syncRelease(base ?? "");
  else if (mode === "verify") verifyChange(base, head, kind === "release");
  else if (mode === "classify") classify(base);
  else if (mode === "classify-next") await classifyNext(base);
  else if (mode === "notes") {
    const result = verifyRelease(git("rev-parse", `${base}^`).trim(), base);
    console.log(
      `${result.changes}\n\n<!-- taube-release ${result.previous}..${base} -->`,
    );
  } else
    throw new Error("Expected sync, verify, classify, classify-next, or notes");
}
