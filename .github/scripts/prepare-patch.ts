import { execFileSync } from "node:child_process";
import {
  isPluginManifest,
  patchVersion,
  prepareVersionUpdate,
  requiredVersionFiles,
} from "../../scripts/version";

const repo = process.env.GITHUB_REPOSITORY;
const number = process.env.PR;

function api(endpoint: string, body?: unknown): string {
  const options = body === undefined ? [] : ["--input", "-"];
  return execFileSync("gh", ["api", endpoint, ...options], {
    input: JSON.stringify(body),
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
}

interface PullRequest {
  state: string;
  base: { ref: string; sha: string };
  head: { ref: string; sha: string; repo: { full_name: string } | null };
}

interface TreeEntry {
  path: string;
  mode: string;
  sha: string;
}

function preparePatch() {
  if (!repo || !number || !/^[1-9]\d*$/.test(number)) {
    throw new Error("Expected repository and pull request number");
  }

  const repository = `repos/${repo}`;
  const pr: PullRequest = JSON.parse(api(`${repository}/pulls/${number}`));
  if (pr.state !== "open" || pr.base.ref !== "main") return;
  if (pr.head.repo?.full_name !== repo) {
    console.log(
      "For a fork, update your branch from main. Run bun scripts/version.ts write <main-package-version>, commit the version files, and push to your fork.",
    );
    return;
  }
  if (pr.head.ref === "main" || pr.head.ref.startsWith("refs/")) {
    throw new Error("Expected a topic branch");
  }

  const base = JSON.parse(
    api(`${repository}/contents/package.json?ref=${pr.base.sha}`),
  );
  const basePackage = JSON.parse(
    Buffer.from(base.content, "base64").toString("utf8"),
  );
  const target = patchVersion(basePackage.version);
  const headline = `chore: prepare version ${target}`;
  const commit = JSON.parse(api(`${repository}/git/commits/${pr.head.sha}`));
  const tree: { tree: TreeEntry[]; truncated: boolean } = JSON.parse(
    api(`${repository}/git/trees/${commit.tree.sha}?recursive=1`),
  );
  if (tree.truncated)
    throw new Error("GitHub returned an incomplete manifest tree");
  const files = tree.tree.filter(
    ({ path }) => path === "package.json" || isPluginManifest(path),
  );
  for (const required of requiredVersionFiles) {
    if (!files.some(({ path }) => path === required)) {
      throw new Error(`Missing required manifest ${required}`);
    }
  }

  const additions: { path: string; contents: string }[] = [];
  for (const { path, mode, sha } of files) {
    if (mode !== "100644" && mode !== "100755") {
      throw new Error(`Expected a regular file at ${JSON.stringify(path)}`);
    }
    const blob = JSON.parse(api(`${repository}/git/blobs/${sha}`));
    const source = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true,
    }).decode(Buffer.from(blob.content, "base64"));
    const { updated } = prepareVersionUpdate(path, source, target);
    if (source !== updated) {
      additions.push({
        path,
        contents: Buffer.from(updated).toString("base64"),
      });
    }
  }

  let head = pr.head.sha;
  if (additions.length > 0) {
    const result = JSON.parse(
      api("graphql", {
        query: `mutation ($input: CreateCommitOnBranchInput!) {
        createCommitOnBranch(input: $input) { commit { oid } }
      }`,
        variables: {
          input: {
            branch: {
              repositoryNameWithOwner: repo,
              branchName: pr.head.ref,
            },
            expectedHeadOid: head,
            message: { headline },
            fileChanges: { additions },
          },
        },
      }),
    );
    head = result.data.createCommitOnBranch.commit.oid;
  } else if (commit.message.split("\n")[0] !== headline) {
    // An ordinary contributor push already triggered pull_request CI.
    console.log(`All release manifests are already at ${target}.`);
    return;
  }

  // A rerun after a successful commit retries this dispatch on the same SHA.
  api(`${repository}/actions/workflows/ci.yml/dispatches`, {
    ref: "main",
    inputs: { pull_request: number, head_sha: head },
  });
  api(`${repository}/actions/workflows/pr-title-status.yml/dispatches`, {
    ref: "main",
    inputs: { head_sha: head },
  });
  console.log(`Dispatched CI for PR #${number} at ${head}.`);
}

preparePatch();
