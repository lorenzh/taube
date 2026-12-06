import { expect, test } from "bun:test";
import {
  closeSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { useCliTestTimeout } from "./fixtures/timeouts.ts";

useCliTestTimeout();

const repo = resolve(import.meta.dir, "..");
const plugin = join(repo, "plugins", "taube");
const workflows = ["taube-cross-family-review", "taube-orchestrating"];
const skillNames = [
  "taube-collect",
  "taube-dispatch",
  "taube-docs",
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
      timeout: 10_000,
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
    join(plugin, "skills/taube-collect/SKILL.md"),
    "utf8",
  );
  expect(skill).toContain("`taube sessions --mine`");
  const example = skill.split("```sh\n")[1]?.split("\n```")[0];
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
  const guides = [
    "cli.md",
    "installation.md",
    "discovery-notes.md",
    "resume.md",
  ];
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
