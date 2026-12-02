import { execFileSync } from "node:child_process";
import { parseSubject } from "./conventional.ts";

interface Pull {
  head: { sha: string };
  title: string;
}

export function validTitles(pulls: Pull[], sha: string) {
  const matching = pulls.filter((pr) => pr.head.sha === sha);
  return (
    matching.length > 0 && matching.every((pr) => !!parseSubject(pr.title))
  );
}

if (import.meta.main) {
  const repo = process.env.GITHUB_REPOSITORY;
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
  const valid = validTitles(JSON.parse(pages).flat(), sha);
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
    `description=${valid ? "Valid conventional title" : "Expected type(scope)!: description on each open PR at this head"}`,
    "-f",
    `target_url=${process.env.GITHUB_SERVER_URL}/${repo}/actions/runs/${process.env.GITHUB_RUN_ID}`,
    "--silent",
  ]);
  if (!valid) process.exitCode = 1;
}
