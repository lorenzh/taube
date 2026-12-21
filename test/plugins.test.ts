import { expect, test } from "bun:test";
import {
  closeSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { scaled, useCliTestTimeout } from "./fixtures/timeouts.ts";

useCliTestTimeout();

const repo = resolve(import.meta.dir, "..");
const plugin = join(repo, "plugins", "taube");
const workflows = ["taube-cross-family-review", "taube-orchestrating"];
const referencesPath = "plugins/taube/skills/taube-docs/references";
const skillNames = [
  "taube-dispatch",
  "taube-docs",
  "taube-workflow",
  ...workflows,
].sort();
const marketplace = "taube@taube-plugins";
const codexMarketplace = join(repo, ".agents/plugins/marketplace.json");
const claudeMarketplace = join(repo, ".claude-plugin/marketplace.json");
const nativeTest = test.skipIf(process.env.TAUBE_TEST_NATIVE_PLUGINS !== "1");

function run(args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  const stdout = join(cwd, "stdout.log");
  const stderr = join(cwd, "stderr.log");
  const out = openSync(stdout, "w");
  const err = openSync(stderr, "w");
  try {
    const result = Bun.spawnSync(args, {
      cwd,
      env,
      stdout: out,
      stderr: err,
      timeout: scaled(10_000),
    });
    const output = readFileSync(stdout, "utf8");
    if (result.exitCode !== 0) {
      throw new Error(
        `${args.join(" ")} failed\n${output}\n${readFileSync(stderr, "utf8")}`,
      );
    }
    return output;
  } finally {
    closeSync(out);
    closeSync(err);
  }
}

function withHostConfig(check: (home: string) => void) {
  const home = mkdtempSync(join(tmpdir(), "taube-plugin-"));
  try {
    check(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test("native manifests and marketplace entries share the Taube skill root", () => {
  const { version } = JSON.parse(
    readFileSync(join(repo, "package.json"), "utf8"),
  );
  for (const host of ["codex", "claude", "grok"]) {
    const manifest = JSON.parse(
      readFileSync(join(plugin, `.${host}-plugin/plugin.json`), "utf8"),
    );
    expect(manifest.name).toBe("taube");
    expect(manifest.version).toBe(version);
    expect(resolve(plugin, manifest.skills ?? "skills")).toBe(
      join(plugin, "skills"),
    );
    for (const name of workflows) {
      const file = resolve(
        plugin,
        manifest.skills ?? "skills",
        name,
        "SKILL.md",
      );
      expect(readFileSync(file, "utf8")).toContain(`name: ${name}\n`);
    }
    expect(manifest.mcpServers).toBeUndefined();
  }

  for (const file of [codexMarketplace, claudeMarketplace]) {
    const catalog = JSON.parse(readFileSync(file, "utf8"));
    const [entry] = catalog.plugins;
    expect(`${entry.name}@${catalog.name}`).toBe(marketplace);
    const source =
      typeof entry.source === "string" ? entry.source : entry.source.path;
    expect(resolve(repo, source)).toBe(plugin);
  }
});

test("the dispatch skill is discoverable by orchestration workflows", () => {
  const instructions = readFileSync(
    join(plugin, "skills", "taube-dispatch", "SKILL.md"),
    "utf8",
  );
  const metadata = instructions.split("---\n")[1];
  expect(metadata).toMatch(
    /^description: .*orchestrating-agents.*orchestrate-agents/m,
  );
  expect(instructions).toContain("`taube surfaces`");
  expect(instructions).toContain("`taube dispatch <target>");
});

test("all shared skills declare discoverable names and descriptions", () => {
  const root = join(plugin, "skills");
  expect(readdirSync(root).sort()).toEqual(skillNames);
  for (const name of skillNames) {
    const instructions = readFileSync(join(root, name, "SKILL.md"), "utf8");
    const metadata = instructions.split("---\n")[1];
    expect(metadata).toContain(`name: ${name}\n`);
    expect(metadata).toMatch(/^description: .+Use when .+/m);
  }
});

const playbooks = [
  ["taube-dispatch", "Investigate one question"],
  ["taube-orchestrating", "Work in parallel"],
  ["taube-orchestrating", "Implement and verify"],
  ["taube-orchestrating", "Compare independent opinions"],
  ["taube-workflow", "Save a reusable workflow"],
] as const;

test.each(["taube-dispatch", "taube-orchestrating"])(
  "%s links all five playbooks to their owning skills",
  (entry) => {
    const skill = (name: string) =>
      readFileSync(join(plugin, "skills", name, "SKILL.md"), "utf8");
    const routes = skill(entry)
      .split("## Find a playbook\n")[1]
      ?.split("\n## ")[0];
    for (const [owner, title] of playbooks) {
      const anchor = title.toLowerCase().replaceAll(" ", "-");
      const destination = owner === entry ? "" : `../${owner}/SKILL.md`;
      expect(routes).toContain(`[${title}](${destination}#${anchor})`);
      expect(skill(owner)).toContain(`## ${title}\n\n> “`);
    }
  },
);

test.each(workflows)(
  "%s coordinates runs exclusively through Taube",
  (name) => {
    const skill = readFileSync(
      join(plugin, "skills", name, "SKILL.md"),
      "utf8",
    );
    for (const command of [
      "taube dispatch",
      "sessions wait",
      "sessions turns",
      "--allow",
      "--exact",
    ]) {
      expect(skill).toContain(command);
    }
    expect(skill).not.toMatch(
      /--deltas|spawn_agent|codex exec|claude -p|grok -p/i,
    );
    for (const [, example] of skill.matchAll(/```sh\n([\s\S]*?)\n```/g)) {
      for (const line of example.split("\n")) expect(line).toMatch(/^taube /);
    }
  },
);

test.each(["taube-dispatch", ...workflows, "taube-workflow"])(
  "%s checks the job's requested and applied mode",
  (name) => {
    const skill = readFileSync(
      join(plugin, "skills", name, "SKILL.md"),
      "utf8",
    );
    expect(skill).toContain(
      "permissions.md#choose-a-session-mode-and-a-permission-mode",
    );
    expect(skill).toContain("sessionMode.requested");
    expect(skill).toContain("sessionMode.applied");
    expect(skill).toMatch(/Claude `(?:--session-mode )?auto`/);
    expect(skill).toMatch(/Codex `(?:--session-mode )?agent`/);
    expect(skill).toContain("Claude `plan`");
    expect(skill).toContain("Codex `read-only`");
  },
);

test("dispatch collects detached follow-ups together", () => {
  const skill = readFileSync(
    join(plugin, "skills/taube-dispatch/SKILL.md"),
    "utf8",
  );
  expect(skill).toContain("dispatch --session ID --detach --request-id NAME");
  expect(skill).toMatch(
    /sessions wait [^\n]+--request-id api-fix --request-id tests-fix/,
  );
  expect(skill).not.toMatch(
    /follow-up dispatch runs in the foreground|Use launch options only when starting a new conversation/i,
  );
});

test.each(workflows)("%s links the live permission answer command", (name) => {
  const skill = readFileSync(join(plugin, "skills", name, "SKILL.md"), "utf8");
  expect(skill).toContain(
    "`taube sessions permission ID REQUEST_ID --option OPTION_ID` or `--cancel`",
  );
  expect(skill).toContain(
    "original Taube home, caller identity, and dispatcher",
  );
  expect(skill).toContain(
    `(https://github.com/lorenzh/taube/blob/main/${referencesPath}/cli.md#answer-a-live-permission-request)`,
  );
  expect(readFileSync(join(repo, referencesPath, "cli.md"), "utf8")).toMatch(
    /^### Answer a live permission request$/m,
  );
});

test("README workflow bullet links the standalone installation section", () => {
  const bullet = readFileSync(join(repo, "README.md"), "utf8")
    .split("\n")
    .find(
      (line) =>
        line.startsWith("- ") && workflows.every((name) => line.includes(name)),
    );
  expect(
    bullet?.endsWith(
      `[Workflow skills](${referencesPath}/installation.md#install-standalone-skills)`,
    ),
  ).toBe(true);
  expect(
    readFileSync(join(repo, referencesPath, "installation.md"), "utf8"),
  ).toMatch(/^## Install standalone skills$/m);
});

test("Parallel jobs guide recommends result files for long answers and follow-ups", () => {
  const cli = readFileSync(
    join(repo, referencesPath, "parallel-jobs.md"),
    "utf8",
  );
  expect(cli).toMatch(/keep long answers[^\n]*dispatch <target> --result-file/);
  expect(cli).toMatch(/sessions send[^\n]*sessions wait ID --result-file/);
});

test("CLI guide lists the permission values and reachable decisions", () => {
  const cli = readFileSync(join(repo, referencesPath, "cli.md"), "utf8");
  expect(cli).toContain(
    "The `outcome` values are `pending`, `selected`, `denied`, `expired` and `cancelled`.",
  );
  expect(cli).toContain(
    "The `decidedBy` values are `caller`, `deny`, `expiry`, `allowance`, `adapter`, `runner`, `interrupt` and null.",
  );
  expect(cli).toContain("unknown values as opaque strings");
  const table = cli
    .split("| outcome | decidedBy | optionId / optionKind | Cause |\n")[1]
    ?.split("\n\n")[0];
  const decisions = table
    ?.split("\n")
    .slice(1)
    .map((row) =>
      row
        .split("|")
        .slice(1, 4)
        .map((cell) => cell.trim().replaceAll("`", ""))
        .join(" "),
    );
  expect(decisions).toEqual([
    "pending null null",
    "selected caller set",
    "selected allowance set",
    "denied deny null",
    "expired expiry null",
    "cancelled caller null",
    "cancelled adapter null",
    "cancelled runner null",
    "cancelled interrupt null",
  ]);
});

test("CLI guide documents tool IDs, admission limits and omission counts", () => {
  const cli = readFileSync(join(repo, referencesPath, "cli.md"), "utf8");
  for (const rule of [
    "Tool events always carry `toolCallId`.",
    "Permission events omit `toolCallId` when it is longer than 256 UTF-16 code units.",
    "Each turn, and the events buffered before a prompt starts, admit up to 1000 distinct tool IDs.",
    "`omittedEvents` counts omitted initial tool observations; repeated invalid IDs, and overflow IDs beyond the deduplication limit, can count more than once.",
    "A run that ends before its first prompt keeps at most 1000 tools in `runEvents`; run-level omissions have no counter.",
  ])
    expect(cli).toContain(rule);
});

test.each(workflows)(
  "%s appears in the README and installation guide",
  (name) => {
    for (const file of [
      join(repo, "README.md"),
      join(plugin, "skills/taube-docs/references/installation.md"),
    ]) {
      expect(readFileSync(file, "utf8")).toContain(name);
    }
  },
);

test("collection lists the dispatcher’s jobs and waits for results from the selected IDs", () => {
  const skill = readFileSync(
    join(plugin, "skills/taube-dispatch/SKILL.md"),
    "utf8",
  );
  expect(skill).toContain("`taube sessions --mine`");
  const example = skill
    .split("## Collect existing jobs")[1]
    ?.split("```sh\n")[1]
    ?.split("\n```")[0];
  expect(example).toMatch(/^taube sessions wait /);
  expect(example?.split(" ")).toEqual(
    expect.arrayContaining([
      "--mine",
      "--any",
      "--include-result",
      '"$first_id"',
      '"$second_id"',
    ]),
  );
});

test("standalone docs contain the repository guides and resolve links offline", () => {
  const root = join(plugin, "skills", "taube-docs");
  const index = join(root, "SKILL.md");
  const references = join(root, "references");
  const cli = join(repo, "docs/cli.md");
  expect(lstatSync(cli).isSymbolicLink()).toBe(true);
  expect(realpathSync(cli)).toBe(join(references, "cli.md"));
  const guides = [
    "cli.md",
    "installation.md",
    "discovery-notes.md",
    "resume.md",
    "getting-started.md",
    "concepts.md",
    "permissions.md",
    "parallel-jobs.md",
    "follow-ups.md",
    "configuration.md",
    "remote-hosts.md",
    "test-adapter.md",
    "workflow.md",
    "troubleshooting.md",
  ];
  const workflowGuide = join(references, "workflow.md");
  expect(lstatSync(join(repo, "docs/workflow.md")).isSymbolicLink()).toBe(true);
  const author = join(plugin, "skills/taube-workflow");
  const link = readFileSync(join(author, "SKILL.md"), "utf8").match(
    /\[workflow reference\]\(([^)]+)\)/,
  );
  expect(realpathSync(resolve(author, link?.[1] ?? ""))).toBe(workflowGuide);
  const files = [index];
  for (const guide of guides) {
    const file = join(references, guide);
    expect(readFileSync(index, "utf8")).toContain(`(references/${guide})`);
    expect(readFileSync(file, "utf8")).toBe(
      readFileSync(join(repo, "docs", guide), "utf8"),
    );
    files.push(file);
  }
  for (const file of files) {
    const contents = readFileSync(file, "utf8");
    for (const [, path] of contents.matchAll(/\]\(([^)#]+)(?:#[^)]*)?\)/g)) {
      if (/^https?:/.test(path)) continue;
      const target = realpathSync(resolve(dirname(file), path));
      expect(relative(root, target).startsWith("..")).toBe(false);
    }
  }
});

nativeTest(
  "Codex lists the enabled skills after installation",
  () => {
    withHostConfig((home) => {
      const env = { ...process.env, HOME: home, CODEX_HOME: home };
      run(["codex", "plugin", "marketplace", "add", repo], home, env);
      run(["codex", "plugin", "add", marketplace], home, env);
      const probe = join(repo, "fixtures/codex-skill-list.ts");
      const skills = JSON.parse(
        run(["node", "--experimental-strip-types", probe], home, env),
      );
      for (const skill of skillNames)
        expect(skills).toContainEqual(
          expect.objectContaining({
            name: `taube:${skill}`,
            enabled: true,
            pluginId: marketplace,
          }),
        );
    });
  },
  30_000,
);

nativeTest(
  "Claude Code validates and loads the installed skills",
  () => {
    withHostConfig((home) => {
      const env = {
        ...process.env,
        HOME: home,
        CLAUDE_CONFIG_DIR: home,
        DISABLE_AUTOUPDATER: "1",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      };
      run(["claude", "plugin", "validate", "--strict", plugin], home, env);
      run(["claude", "plugin", "test", plugin], home, env);
      run(
        ["claude", "plugin", "validate", "--strict", claudeMarketplace],
        home,
        env,
      );
      run(["claude", "plugin", "marketplace", "add", repo], home, env);
      run(["claude", "plugin", "install", marketplace], home, env);
      const details = run(
        ["claude", "plugin", "details", marketplace],
        home,
        env,
      );
      expect(details).toContain(`Skills (${skillNames.length})`);
      for (const skill of skillNames) expect(details).toContain(skill);
    });
  },
  30_000,
);

nativeTest(
  "Grok Build discovers the skills from the installed native plugin",
  () => {
    withHostConfig((home) => {
      const env = { ...process.env, HOME: home, GROK_HOME: home };
      run(["grok", "plugin", "validate", plugin], home, env);
      run(["grok", "plugin", "install", plugin, "--trust"], home, env);
      const inventory = JSON.parse(
        run(["grok", "inspect", "--json"], home, env),
      );
      for (const skill of skillNames)
        expect(inventory.skills).toContainEqual(
          expect.objectContaining({
            name: skill,
            source: expect.objectContaining({
              type: "plugin",
              plugin_name: "taube",
            }),
          }),
        );
    });
  },
  30_000,
);

test("Follow-up guide takes the interrupting actor from the environment only", () => {
  const cli = readFileSync(join(repo, referencesPath, "follow-ups.md"), "utf8");
  const force = cli
    .split("\n")
    .find((line) => line.startsWith("| `--force` |"));
  expect(force).toContain("from the environment");
  expect(force).not.toContain("that you supply");
  expect(cli).toContain(
    "Caller options such as `--caller-harness` only select the session.",
  );
});

test("remote discovery and execution require separate decisions", () => {
  for (const name of ["taube-dispatch", ...workflows]) {
    const skill = readFileSync(
      join(plugin, "skills", name, "SKILL.md"),
      "utf8",
    );
    for (const rule of [
      "hosts[]",
      'probeStatus: "skipped"',
      "fix",
      "Only on explicit request",
      "Never start a connection",
      "Obtain consent",
      "--permission-mode deny",
      "--repo URL --ref REF",
      "receipt’s `host`",
      "Experimental",
    ])
      expect(skill).toContain(rule);
  }
});
