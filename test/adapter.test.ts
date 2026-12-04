import "./fixtures/offline-registry.ts";
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveAdapter } from "../src/adapter.ts";
import { builtinTargets, findTarget } from "../src/targets.ts";

const [codex, claude, grok] = builtinTargets;

test("workspace launcher overrides preserve argv and reject invalid shapes", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "taube-adapter-"));
  const path = join(cwd, ".acpxrc.json");
  try {
    const argv = [process.execPath, "fixture with spaces.ts", "$literal", ""];
    await writeFile(
      path,
      JSON.stringify({ agents: { "grok-build": { argv } } }),
    );
    expect(await resolveAdapter(grok, cwd)).toMatchObject({
      command: argv[0],
      args: argv.slice(1),
    });
    for (const argv of ["command --flag", [], [42], ["command", null]]) {
      await writeFile(
        path,
        JSON.stringify({ agents: { "grok-build": { argv } } }),
      );
      await expect(resolveAdapter(grok, cwd)).rejects.toThrow(
        "grok-build.argv",
      );
    }
    for (const agent of [
      { command: "private-agent" },
      { argv, env: {} },
      {},
      null,
    ]) {
      await writeFile(
        path,
        JSON.stringify({ agents: { "grok-build": agent } }),
      );
      await expect(resolveAdapter(grok, cwd)).rejects.toThrow(
        "grok-build.argv",
      );
    }
    for (const config of [null, [], { agents: [] }]) {
      await writeFile(path, JSON.stringify(config));
      await expect(resolveAdapter(grok, cwd)).rejects.toThrow("Expected an");
    }
  } finally {
    await rm(cwd, { force: true, recursive: true });
  }
});

test.skipIf(process.platform === "win32")(
  "legacy aliases keep their exact npx pins",
  async () => {
    const cwd = await mkdtemp(join(tmpdir(), "taube-adapter-"));
    const { PATH, CODEX_PATH } = process.env;
    try {
      process.env.PATH = cwd;
      delete process.env.CODEX_PATH;
      for (const name of ["codex", "npx", "grok"]) {
        await writeFile(join(cwd, name), "", { mode: 0o755 });
      }
      expect(await resolveAdapter(codex, cwd, { legacy: true })).toMatchObject({
        source: "pinned-npx",
        command: join(cwd, "npx"),
        args: [
          "--yes",
          "--package",
          "@agentclientprotocol/codex-acp@1.13.1",
          "--",
          "codex-acp",
        ],
        env: { CODEX_PATH: join(cwd, "codex") },
      });
      expect(await resolveAdapter(claude, cwd, { legacy: true })).toMatchObject(
        {
          source: "pinned-npx",
          command: join(cwd, "npx"),
          args: [
            "--yes",
            "--package",
            "@agentclientprotocol/claude-agent-acp@0.95.0",
            "--",
            "claude-agent-acp",
          ],
        },
      );
      expect(await resolveAdapter(grok, cwd)).toMatchObject({
        command: join(cwd, "grok"),
        args: ["agent", "stdio"],
      });

      const installed = join(cwd, "codex-acp");
      await writeFile(installed, "", { mode: 0o755 });
      process.env.CODEX_PATH = "configured codex";
      expect(await resolveAdapter(codex, cwd)).toMatchObject({
        command: installed,
        args: [],
        env: { CODEX_PATH: "configured codex" },
      });
    } finally {
      if (PATH === undefined) delete process.env.PATH;
      else process.env.PATH = PATH;
      if (CODEX_PATH === undefined) delete process.env.CODEX_PATH;
      else process.env.CODEX_PATH = CODEX_PATH;
      await rm(cwd, { force: true, recursive: true });
    }
  },
);

test.skipIf(process.platform === "win32")(
  "Windows registry npx uses the npm bin map and invokes npm's npx CLI without a shell",
  async () => {
    const cwd = await mkdtemp(join(tmpdir(), "taube-windows-launch-"));
    const platform = process.platform;
    const { PATH, PATHEXT } = process.env;
    try {
      const npmBin = join(cwd, "node_modules", "npm", "bin");
      const npx = join(npmBin, "npx-cli.js");
      await mkdir(npmBin, { recursive: true });
      await writeFile(npx, "");
      await writeFile(join(cwd, "npx.CMD"), "", { mode: 0o755 });
      process.env.PATH = cwd;
      process.env.PATHEXT = ".CMD";
      Object.defineProperty(process, "platform", { value: "win32" });
      const entry = {
        id: "gemini",
        name: "Gemini",
        description: "Fixture",
        version: "0.72.0",
        distribution: {
          npx: {
            package: "@google/gemini-cli@0.72.0",
            args: ["--stdio"],
          },
        },
      };
      expect(
        await resolveAdapter(
          { id: entry.id, launcher: entry.id, manifest: entry },
          cwd,
        ),
      ).toMatchObject({
        source: "npx",
        command: process.execPath,
        args: [
          npx,
          "--yes",
          "--package",
          entry.distribution.npx.package,
          "--",
          "gemini",
          "--stdio",
        ],
      });
    } finally {
      Object.defineProperty(process, "platform", { value: platform });
      if (PATH === undefined) delete process.env.PATH;
      else process.env.PATH = PATH;
      if (PATHEXT === undefined) delete process.env.PATHEXT;
      else process.env.PATHEXT = PATHEXT;
      await rm(cwd, { force: true, recursive: true });
    }
  },
);

test("user registry rejects invalid and reserved IDs while built-ins remain resolvable", async () => {
  const home = await mkdtemp(join(tmpdir(), "taube-registry-"));
  const previous = process.env.LOSOFT_TAUBE_HOME;
  process.env.LOSOFT_TAUBE_HOME = home;
  try {
    for (const id of ["../escape", "codex", "grok-build"]) {
      await writeFile(
        join(home, "config.json"),
        JSON.stringify({ agents: { [id]: { argv: ["tool"] } } }),
      );
      await expect(findTarget("lab")).rejects.toThrow(
        /Invalid target ID|reserved/,
      );
      expect(await findTarget("codex")).toMatchObject(codex);
    }
    await writeFile(
      join(home, "config.json"),
      JSON.stringify({ agents: { lab: { argv: ["./project-tool"] } } }),
    );
    expect((await findTarget("lab"))?.configError).toContain(
      "absolute executable path",
    );
  } finally {
    if (previous === undefined) delete process.env.LOSOFT_TAUBE_HOME;
    else process.env.LOSOFT_TAUBE_HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
});
