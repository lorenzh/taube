import "./fixtures/offline-registry.ts";
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveAdapter } from "../src/adapter.ts";
import { inspectAdapter } from "../src/installed-target.ts";
import { findTarget } from "../src/targets.ts";

test("workspace launcher overrides preserve argv and reject invalid shapes", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "taube-adapter-"));
  const path = join(cwd, ".acpxrc.json");
  const grok = await findTarget("grok", { required: true });
  if (!grok) throw new Error("Missing Grok registry entry");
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
    const managed = {
      ...grok,
      projectLauncher: "ignore" as const,
      detected: {
        name: "host",
        command: process.execPath,
        args: ["host"],
        env: {},
        verified: true,
        onPath: true,
      },
    };
    expect(await resolveAdapter(managed, cwd)).toMatchObject({
      source: "path",
      args: ["host"],
    });
    await writeFile(path, "not JSON");
    expect(
      await resolveAdapter(managed, cwd, { localOnly: true }),
    ).toMatchObject({ source: "path", args: ["host"] });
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
  "Windows registry npx uses the npm bin map and invokes npm's npx CLI without a shell",
  async () => {
    const cwd = await mkdtemp(join(tmpdir(), "taube-windows-launch-"));
    const platform = process.platform;
    const { PATH, PATHEXT } = process.env;
    try {
      const npmBin = join(cwd, "node_modules", "npm", "bin");
      const npx = join(npmBin, "npx-cli.js");
      await mkdir(npmBin, { recursive: true });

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
      const target = { id: entry.id, launcher: entry.id, manifest: entry };
      expect(await inspectAdapter(target, cwd)).toMatchObject({
        source: "unavailable",
        launchError: expect.stringContaining("npx-cli.js"),
      });
      await expect(resolveAdapter(target, cwd)).rejects.toThrow("npx-cli.js");
      await writeFile(npx, "");
      for (const name of ["@google/gemini-cli", "missing-basename"]) {
        const unknown = {
          ...target,
          manifest: {
            ...entry,
            version: "9.9.9",
            distribution: { npx: { package: `${name}@9.9.9` } },
          },
        };
        expect(await inspectAdapter(unknown, cwd)).toMatchObject({
          source: "unavailable",
          launchError: expect.stringContaining("exact npx executable"),
        });
        await expect(resolveAdapter(unknown, cwd)).rejects.toThrow(
          "exact npx executable",
        );
      }
      expect(await inspectAdapter(target, cwd)).toMatchObject({
        source: "npx",
        installedOnlyEligible: false,
      });
      expect(await resolveAdapter(target, cwd)).toMatchObject({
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

test("user registry rejects invalid and reserved IDs without blocking reserved registry aliases", async () => {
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
      expect(await findTarget("codex")).toMatchObject({
        id: "codex",
        registryId: "codex-acp",
      });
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
