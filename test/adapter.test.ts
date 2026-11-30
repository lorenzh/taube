import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveAdapter } from "../src/adapter.ts";
import { targets } from "../src/targets.ts";

const [codex, claude, grok, cursor] = targets;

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
  "local adapter launches and exact npm fallbacks preserve argv",
  async () => {
    const cwd = await mkdtemp(join(tmpdir(), "taube-adapter-"));
    const { PATH, CODEX_PATH } = process.env;
    try {
      process.env.PATH = cwd;
      delete process.env.CODEX_PATH;
      for (const name of ["codex", "npx", "grok", "cursor-agent"]) {
        await writeFile(join(cwd, name), "", { mode: 0o755 });
      }
      expect(await resolveAdapter(codex, cwd)).toMatchObject({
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
      expect(await resolveAdapter(claude, cwd)).toMatchObject({
        command: join(cwd, "npx"),
        args: [
          "--yes",
          "--package",
          "@agentclientprotocol/claude-agent-acp@0.95.0",
          "--",
          "claude-agent-acp",
        ],
      });
      expect(await resolveAdapter(grok, cwd)).toMatchObject({
        command: join(cwd, "grok"),
        args: ["agent", "stdio"],
      });
      expect(await resolveAdapter(cursor, cwd)).toMatchObject({
        command: join(cwd, "cursor-agent"),
        args: ["acp"],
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
