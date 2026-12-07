import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSubject } from "../.github/scripts/conventional";
import { createRelease, previousBase } from "../.github/scripts/github-release";
import { validTitles } from "../.github/scripts/pr-title";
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
  const pr = { head: { sha }, title: "ci: generate release notes" };
  const old = { head: { sha: "b".repeat(40) }, title: "WIP" };
  expect(validTitles([old, pr], sha)).toBe(true);
  pr.title = "WIP again";
  expect(validTitles([pr], sha)).toBe(false);
  expect(validTitles([old], sha)).toBe(false);
  expect(validTitles([pr, { ...pr, title: "ci: corrected" }], sha)).toBe(false);
  pr.title = "ci: corrected";
  expect(
    validTitles([pr, { ...pr, title: "fix: handle another case" }], sha),
  ).toBe(true);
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
