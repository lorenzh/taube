export const checklist = [
  "Read the documentation for every release-note entry. In its coverage row, name the README section, guide section and shipped skill, or enter `n/a` with a reason in each inapplicable cell.",
  "Fix every documentation gap, including missing coverage for earlier features, in a normal PR to `main`. Verify the merged fixes on the refreshed candidate.",
  "If remote code changed, run `bun run test:remote` and confirm it passed.",
  "Pack the candidate and exercise dispatch, wait, follow-up and every new command with real agents. Compare with the last release and confirm no regression.",
  "If a public contract changed, check affected downstream consumers and pass the taube-monitor suite against the packed candidate.",
  "Approve the waiting CI and PR title event runs. Confirm `Build and test` and `CI guard` passed on the release head.",
];

function marker(head: string) {
  return `<!-- release-checklist ${head} -->`;
}

export function releaseBody(bump: string, changes: string, head: string) {
  const rows = changes
    .split("\n")
    .filter((line) => line.startsWith("- "))
    .map((line) => `| ${line.slice(2)} | | | |`);

  return [
    `Release bump: ${bump}`,
    changes || "No changes yet.",
    `${marker(head)}\n## Release checklist`,
    checklist.map((item) => `- [ ] ${item}`).join("\n"),
    "Merge only after every box is checked and `Conventional PR title` passes on this head.",
    "### Documentation coverage",
    [
      "| Release-note entry | README section | Guide section | Shipped skill |",
      "| --- | --- | --- | --- |",
      ...rows,
    ].join("\n"),
  ].join("\n\n");
}

export function currentChecklist(body: string, head: string) {
  return body.split(/\r?\n/).includes(marker(head));
}

export function completedChecklist(body: string, head: string) {
  const lines = body.replaceAll("\r\n", "\n").split("\n");
  const checked = lines
    .filter((line) => /^- \[[xX]\] /.test(line))
    .map((line) => line.slice(6));
  return (
    currentChecklist(body, head) &&
    !lines.some((line) => /^\s*(?:[-*+]|\d+[.)])\s+\[ \](?:\s|$)/.test(line)) &&
    checklist.every((item) => checked.includes(item))
  );
}
