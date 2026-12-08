import { execFileSync } from "node:child_process";
import { parseSubject } from "./conventional.ts";

import { completedChecklist } from "./release-checklist.ts";

interface Pull {
  head: { sha: string; ref: string; repo: { full_name: string } | null };
  body: string | null;
  title: string;
}

export function validTitles(pulls: Pull[], sha: string, repo: string) {
  const matching = pulls.filter((pr) => pr.head.sha === sha);
  return (
    matching.length > 0 &&
    matching.every((pr) => {
      const release =
        pr.head.ref === "release/next" && pr.head.repo?.full_name === repo;
      return (
        !!parseSubject(pr.title) &&
        (!release || completedChecklist(pr.body ?? "", sha))
      );
    })
  );
}

if (import.meta.main) {
  const repo = process.env.GITHUB_REPOSITORY;
  if (!repo) throw new Error("Expected a GitHub repository");
  const sha = process.env.HEAD_SHA ?? "";
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error("Expected a commit SHA");
  const pages = execFileSync(
    "gh",
    [
      "api",
      "--paginate",
      "--slurp",
      `repos/${repo}/pulls?base=main&state=open&per_page=100`,
    ],
    { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
  );
  const valid = validTitles(JSON.parse(pages).flat(), sha, repo);
  execFileSync("gh", [
    "api",
    "-X",
    "POST",
    `repos/${repo}/statuses/${sha}`,
    "-f",
    "context=Conventional PR title",
    "-f",
    `state=${valid ? "success" : "failure"}`,
    "-f",
    `description=${valid ? "PR title checks passed" : "Check the conventional PR title and any required release checklist"}`,
    "-f",
    `target_url=${process.env.GITHUB_SERVER_URL}/${repo}/actions/runs/${process.env.GITHUB_RUN_ID}`,
    "--silent",
  ]);
  if (!valid) process.exitCode = 1;
}
