import { expect, test } from "bun:test";
import {
  closeSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repo = resolve(import.meta.dir, "..");
const plugin = join(repo, "plugins", "taube");
const skill = "taube-dispatch";
const marketplace = "taube@taube-plugins";
const codexMarketplace = join(repo, ".agents/plugins/marketplace.json");
const claudeMarketplace = join(repo, ".claude-plugin/marketplace.json");
const cursorMarketplace = join(repo, ".cursor-plugin/marketplace.json");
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
  for (const host of ["codex", "claude", "grok", "cursor"]) {
    const manifest = JSON.parse(
      readFileSync(join(plugin, `.${host}-plugin/plugin.json`), "utf8"),
    );
    expect(manifest.name).toBe("taube");
    expect(manifest.version).toBe(version);
    expect(resolve(plugin, manifest.skills ?? "skills")).toBe(
      join(plugin, "skills"),
    );
    expect(manifest.mcpServers).toBeUndefined();
  }

  for (const file of [codexMarketplace, claudeMarketplace, cursorMarketplace]) {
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
    join(plugin, "skills", skill, "SKILL.md"),
    "utf8",
  );
  const metadata = instructions.split("---\n")[1];
  expect(metadata).toContain(`name: ${skill}\n`);
  expect(metadata).toMatch(
    /^description: .*orchestrating-agents.*orchestrate-agents/m,
  );
  expect(instructions).toContain("`taube surfaces`");
  expect(instructions).toContain("`taube dispatch <codex|claude|grok|cursor>");
});

nativeTest(
  "Codex lists the enabled skill after installation",
  () => {
    withHostConfig((home) => {
      const env = { ...process.env, HOME: home, CODEX_HOME: home };
      run(["codex", "plugin", "marketplace", "add", repo], home, env);
      run(["codex", "plugin", "add", marketplace], home, env);
      const probe = join(repo, "fixtures/codex-skill-list.ts");
      const skills = JSON.parse(
        run(["node", "--experimental-strip-types", probe], home, env),
      );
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
  "Claude Code validates and loads the installed skill",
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
      expect(details).toMatch(/Skills \(1\)\s+taube-dispatch/);
    });
  },
  30_000,
);

nativeTest(
  "Grok Build discovers the skill from the installed native plugin",
  () => {
    withHostConfig((home) => {
      const env = { ...process.env, HOME: home, GROK_HOME: home };
      run(["grok", "plugin", "validate", plugin], home, env);
      run(["grok", "plugin", "install", plugin, "--trust"], home, env);
      const inventory = JSON.parse(
        run(["grok", "inspect", "--json"], home, env),
      );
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
