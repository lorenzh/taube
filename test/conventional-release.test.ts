import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSubject } from "../.github/scripts/conventional";
import { createRelease, previousBase } from "../.github/scripts/github-release";
import { validTitles } from "../.github/scripts/pr-title";
import {
  checklist,
  currentChecklist,
  releaseBody,
} from "../.github/scripts/release-checklist";
import { releasePullPatch } from "../.github/scripts/release-pr";
import { useCliTestTimeout } from "./fixtures/timeouts.ts";

useCliTestTimeout();

test("the title reporter selects the run head independently of display metadata", async () => {
  const workflow = async (name: string) =>
    Bun.YAML.parse(
      await Bun.file(
        new URL(`../.github/workflows/${name}.yml`, import.meta.url),
      ).text(),
    );
  const headSelector = `\${{ inputs.head_sha || github.event.workflow_run.head_sha }}`;

  expect(await workflow("pr-title")).toMatchObject({
    name: "PR title event",
    on: {
      pull_request: {
        branches: ["main"],
        types: [
          "opened",
          "edited",
          "reopened",
          "synchronize",
          "ready_for_review",
        ],
      },
    },
    permissions: {},
  });
  expect(await workflow("pr-title-status")).toMatchObject({
    on: {
      workflow_run: {
        workflows: ["PR title event"],
        types: ["requested", "completed"],
      },
      workflow_dispatch: {
        inputs: { head_sha: { required: true, type: "string" } },
      },
    },
    jobs: {
      report: {
        if: [
          "github.ref == 'refs/heads/main' && (github.event_name == 'workflow_dispatch' ||",
          " (github.event_name == 'workflow_run' &&",
          "  github.event.workflow_run.event == 'pull_request' &&",
          "  github.event.workflow_run.path == '.github/workflows/pr-title.yml'))",
        ].join("\n"),
        concurrency: {
          group: `pr-title-status-${headSelector}`,
          "cancel-in-progress": false,
        },
        env: { HEAD_SHA: headSelector },
      },
    },
  });
});

test("conventional titles accept every supported type and treat punctuation as data", () => {
  for (const type of "feat fix docs style refactor perf test build ci chore revert".split(
    " ",
  )) {
    const parsedType = parseSubject(`${type}: add tests`)?.type;
    expect<string | undefined>(type).toBe(parsedType);
  }
  expect(parseSubject("fix(cli)!: handle $(echo test) and `quotes`")).toEqual({
    type: "fix",
    scope: "cli",
    breaking: true,
    description: "handle $(echo test) and `quotes`",
  });
  expect(parseSubject("feat!: update")).toBeDefined();
  for (const title of [
    "WIP",
    "custom: x",
    "constructor: x",
    "Fix: x",
    "fix(): x",
    "fix( ): x",
    "fix(core: x",
    "feat:x",
    "fix: ",
    "fix:   ",
    "ci: x\n",
    "ci: x\nfix: y",
  ]) {
    expect(parseSubject(title)).toBeUndefined();
  }
});

test("rechecks the live title on an unchanged SHA including shared PR heads", () => {
  const sha = "a".repeat(40);
  const repo = "example/repo";
  const head = { sha, ref: "feature", repo: { full_name: repo } };
  const pr = { head, body: null, title: "ci: generate release notes" };
  const old = { ...pr, head: { ...head, sha: "b".repeat(40) }, title: "WIP" };
  expect(validTitles([old, pr], sha, repo)).toBe(true);
  pr.title = "WIP again";
  expect(validTitles([pr], sha, repo)).toBe(false);
  expect(validTitles([old], sha, repo)).toBe(false);
  expect(validTitles([pr, { ...pr, title: "ci: corrected" }], sha, repo)).toBe(
    false,
  );
  pr.title = "ci: corrected";
  expect(
    validTitles([pr, { ...pr, title: "fix: handle another case" }], sha, repo),
  ).toBe(true);
});

test("body edits re-evaluate the release checklist on the same head", () => {
  const sha = "a".repeat(40);
  const repo = "example/repo";
  const head = { sha, ref: "release/next", repo: { full_name: repo } };
  const unchecked = releaseBody(
    "minor",
    "## Features\n\n- first\n- second",
    sha,
  );
  const pull = { head, title: "chore: release v1.2.0", body: unchecked };
  const valid = () => validTitles([pull], sha, repo);
  expect(valid()).toBe(false);
  expect(unchecked).toContain("| first | | | |\n| second | | | |");
  const checked = unchecked
    .replaceAll("- [ ]", "- [x]")
    .replaceAll("\n", "\r\n");
  pull.body = checked;
  expect(valid()).toBe(true);
  for (const edit of ["- [ ]", "deleted", "- [x] changed"]) {
    pull.body = checked.replace("- [x]", edit);
    expect(valid()).toBe(false);
  }
  pull.body = "";
  expect(valid()).toBe(false);
  pull.body = checked;
  head.sha = "b".repeat(40);
  expect(validTitles([pull], head.sha, repo)).toBe(false);
  expect(currentChecklist(checked, sha)).toBe(true);
  expect(currentChecklist(checked, head.sha)).toBe(false);
  head.repo.full_name = "fork/repo";
  pull.body = unchecked;
  expect(validTitles([pull], head.sha, repo)).toBe(true);
});

const releaseHead = "a".repeat(40);
const releaseTitle = "chore: release v1.2.0";
const refreshedBody = releaseBody("minor", "- feature", releaseHead);

test("a same-head refresh keeps edited checklist boxes", () => {
  const body = refreshedBody.replace("- [ ]", "- [x]");
  const pr = { title: "Previous title", body };

  expect(
    releasePullPatch(pr, releaseTitle, refreshedBody, releaseHead),
  ).toStrictEqual({
    title: releaseTitle,
  });
  expect(
    releasePullPatch(
      { ...pr, title: releaseTitle },
      releaseTitle,
      refreshedBody,
      releaseHead,
    ),
  ).toBeUndefined();
});

test.each([
  ["new head", releaseBody("minor", "- feature", "b".repeat(40))],
  ["missing marker", "Old body"],
  ["stale marker", `<!-- release-checklist ${"c".repeat(40)} -->`],
])("a refresh with %s sends the title and body", (_scenario, body) => {
  const pr = { title: releaseTitle, body };

  expect(
    releasePullPatch(pr, releaseTitle, refreshedBody, releaseHead),
  ).toStrictEqual({
    title: releaseTitle,
    body: refreshedBody,
  });
});

test("the release guide lists the generated checklist in order", async () => {
  const guide = await Bun.file(
    new URL("../docs/development/releasing.md", import.meta.url),
  ).text();
  expect(guide.split("\n").filter((line) => line.startsWith("- [ ] "))).toEqual(
    checklist.map((item) => `- [ ] ${item}`),
  );
});

test("release ranges, recovery and conflicts use the exact squash history", async () => {
  const cwd = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), "taube-release-test-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  const commit = (subject: string) => {
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--allow-empty",
      "-qm",
      subject,
    );
    return git("rev-parse", "HEAD");
  };
  try {
    git("init", "-q");
    writeFileSync(join(dir, "package.json"), '{"version":"1.0.4"}');
    git("add", "package.json");
    const start = commit("unrelated old history");
    const prior = commit("feat: old feature");
    git("tag", "v1.0.1");
    commit("docs(cli): explain flags");
    git("tag", "v1.0.2"); // Tag without a published GitHub Release.
    commit("Legacy maintenance");
    const sha = commit("fix(api)!: escape [input]");
    process.chdir(dir);

    const earlier = {
      name: "v1.0.1",
      tag_name: "v1.0.1",
      body: "",
      prerelease: false,
      draft: false,
    };
    const releases = [earlier, { ...earlier, tag_name: "v1.0.2", draft: true }];
    expect(previousBase(sha, [], start)).toBe(start);
    expect(previousBase(sha, releases, start)).toBe(prior);
    expect(() => previousBase(sha, [], "0".repeat(40))).toThrow("bootstrap");

    const tag = "v1.0.4";
    let target: string | undefined;
    let interrupt = true;
    const writes: string[] = [];
    const endpoints = new Map<string, (payload?: unknown) => unknown>([
      ["releases?per_page=100&page=1", () => releases],
      [
        `git/ref/tags/${tag}`,
        () => target && { object: { type: "tag", sha: "annotated" } },
      ],
      [
        "git/tags/annotated",
        () => ({ object: { type: "commit", sha: target } }),
      ],
      [
        "git/refs",
        (payload) => {
          expect(payload).toEqual({ ref: `refs/tags/${tag}`, sha });
          target = sha;
        },
      ],
      [
        "releases",
        (payload) => {
          if (interrupt) throw new Error("interrupted");
          expect(payload).toMatchObject({
            name: tag,
            tag_name: tag,
            target_commitish: sha,
          });
          releases.push({ ...earlier, ...(payload as typeof earlier) });
        },
      ],
    ]);
    const api = async (path: string, payload?: unknown) => {
      if (payload) writes.push(path);
      const endpoint = endpoints.get(path);
      if (!endpoint) throw new Error(`Unexpected endpoint ${path}`);
      return endpoint(payload);
    };
    const run = () => createRelease("1.0.4", sha, api, start);
    await expect(run()).rejects.toThrow("interrupted");
    interrupt = false;
    await run();
    expect(writes).toEqual(["git/refs", "releases", "releases"]);
    const created = releases[2];
    expect(created.body).toContain(
      "## Documentation\n\n- **cli**: explain flags",
    );
    expect(created.body).toContain("## Other changes\n\n- Legacy maintenance");
    expect(created.body).toContain(
      "## Fixes\n\n- **Breaking** **api**: escape \\[input\\]",
    );
    expect(created.body).not.toContain("old feature");
    releases[1].draft = false; // Backfilled after this release.
    await run();
    target = start;
    await expect(run()).rejects.toThrow("points elsewhere");
    target = sha;
    created.body += "changed";
    await expect(run()).rejects.toThrow("differs");
    await expect(createRelease("1.0.3", sha, api, start)).rejects.toThrow(
      "verified version",
    );
    expect(writes).toHaveLength(3);
  } finally {
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  }
});
