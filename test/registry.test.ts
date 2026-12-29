import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { PathInitializationError, resolveAdapter } from "../src/adapter.ts";
import {
  checkAdapter,
  lastCheck,
  receiveUpdateHint,
  reportWorkerFailure,
  showUpdateHint,
} from "../src/adapter-update.ts";
import { install, registration } from "../src/install.ts";
import { inspectAdapter } from "../src/installed-target.ts";
import npmBins from "../src/npm-bins.json" with { type: "json" };
import {
  catalog,
  type Manifest,
  pinnedPackage,
  platformKey,
  withSnapshot,
} from "../src/registry.ts";
import overlay from "../src/registry-overlay.json" with { type: "json" };
import { canonical, registryIndex } from "../src/registry-overlay.ts";
import snapshot from "../src/registry-snapshot.json" with { type: "json" };
import {
  listSessions,
  sessionRecordPath,
  startSession,
} from "../src/sessions.ts";
import { findTarget, surfaces } from "../src/targets.ts";
import { detectedCallerEnv } from "./fixtures/caller-env.ts";
import { unpackCli } from "./fixtures/packed-cli.ts";
import {
  loopbackListenDenied,
  scaled,
  useCliTestTimeout,
} from "./fixtures/timeouts.ts";

useCliTestTimeout();

// These tests serve packages and archives from a loopback server.
const loopbackDenied = loopbackListenDenied();
if (loopbackDenied) {
  console.warn(`Skipping loopback server tests: ${loopbackDenied}`);
}
const needsLoopback = test.skipIf(
  process.platform === "win32" || loopbackDenied !== undefined,
);

let dir: string, file: string;
const previous = { ...process.env };
const fixture = {
  id: "example-acp",
  name: "Example",
  description: "Fixture",
  license_url: "https://example.com/license",
  version: "1.2.3",
  distribution: {
    npx: { package: "example-acp@1.2.3", args: ["catalog", "$literal"] },
  },
} satisfies Manifest & { license_url: string };
const peer = resolve(import.meta.dir, "../fixtures/resume-agent.ts");
const nextRelease = {
  ...fixture,
  version: "2.0.0",
  distribution: {
    npx: { package: "example-acp@2.0.0", args: ["new-launch-mode"] },
  },
};
const node = Bun.which("node") ?? "node";
const cli = resolve(import.meta.dir, "../src/cli.ts");
async function registerLegacy(manifest: Manifest) {
  const root = join(dir, "adapters", manifest.id);
  await mkdir(root, { recursive: true });
  await writeFile(join(root, "active.json"), JSON.stringify({ manifest }));
}
async function index(...agents: Manifest[]) {
  await writeFile(file, JSON.stringify({ version: "1.0.0", agents }));
}
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "taube-catalog-"));
  file = join(dir, "official-registry.json");
  process.env.TAUBE_OFFLINE = "1";
  process.env.TAUBE_REGISTRY_FILE = file;
  process.env.LOSOFT_TAUBE_HOME = dir;
  process.env.HOME = dir;
  process.env.USERPROFILE = dir;
  await index(fixture);
});
afterEach(async () => {
  for (const key of [
    "TAUBE_REGISTRY_FILE",
    "TAUBE_OFFLINE",
    "LOSOFT_TAUBE_HOME",
    "HOME",
    "USERPROFILE",
    "PATH",
    "npm_config_registry",
    "npm_config_cache",
    "npm_config_fetch_retries",
  ]) {
    if (previous[key] === undefined) delete process.env[key];
    else process.env[key] = previous[key];
  }
  await rm(dir, { recursive: true, force: true });
});

test("packed Node bin lists bundled surfaces offline", async () => {
  delete process.env.TAUBE_REGISTRY_FILE;
  const bin = await unpackCli(dir);
  const result = Bun.spawnSync([node, bin, "surfaces"], {
    cwd: dir,
    env: { ...process.env },
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(JSON.parse(result.stdout.toString()).targets).toContainEqual(
    expect.objectContaining({ id: "codex", registryId: "codex-acp" }),
  );
});

test.skipIf(process.platform === "win32")(
  "packed Node bin installs an npm distribution by its bundled alias offline",
  async () => {
    delete process.env.TAUBE_REGISTRY_FILE;
    const bin = await unpackCli(dir);
    const calls = await stubNpm();
    const result = Bun.spawnSync([node, bin, "install", "codex", "npx"], {
      cwd: dir,
      env: { ...process.env },
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    const codex = snapshot.agents.find((entry) => entry.id === "codex-acp");
    if (!codex) throw new Error("Missing Codex snapshot");
    expect(JSON.parse(result.stdout.toString())).toEqual({
      id: codex.id,
      version: codex.version,
      distribution: "npx",
    });
    expect(await calls()).toEqual([pinnedPackage(codex, "npx").spec]);
  },
);

test("missing and malformed registry preserve manual resolution; stale offline cache remains available", async () => {
  for (const text of [
    "{",
    JSON.stringify({ version: "2", agents: [] }),
    JSON.stringify({
      version: "1.0.0",
      agents: [{ ...fixture, id: "../escape" }],
    }),
  ]) {
    await writeFile(file, text);
    expect((await catalog()).warning).toContain("unavailable");
  }
  await rm(file);
  expect((await catalog()).agents).toEqual([]);
  await writeFile(
    join(dir, "config.json"),
    JSON.stringify({ agents: { lab: { argv: [process.execPath] } } }),
  );
  expect((await findTarget("lab"))?.argv).toEqual([process.execPath]);
  delete process.env.TAUBE_REGISTRY_FILE;
  file = join(dir, "registry-v1.json");
  await index(fixture);
  await utimes(file, 1, 1);
  expect(await catalog()).toMatchObject({
    agents: [fixture],
    warning: expect.stringContaining("stale"),
  });
});

test("existing private installation receipts remain local targets offline", async () => {
  const directory = join(dir, "adapters", fixture.id);
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, "active.json"),
    JSON.stringify({
      command: process.execPath,
      args: [peer],
      version: "1.2.2",
      env: {},
    }),
  );
  await rm(file);
  const target = await findTarget(fixture.id);
  if (!target) throw new Error("Missing installed target");
  expect(await resolveAdapter(target, dir)).toMatchObject({
    source: "registry-install",
    installedVersion: "1.2.2",
    args: [peer],
  });
  expect(
    (await surfaces()).targets.find((t) => t.id === fixture.id)?.launcher
      .source,
  ).toBe("registry-install");
});

test.skipIf(process.platform === "win32")(
  "dispatch and session resume use the bundled snapshot without a cache or network",
  async () => {
    delete process.env.TAUBE_REGISTRY_FILE;
    process.env.PATH = dir;
    await writeFile(
      join(dir, "opencode"),
      `#!${process.execPath}\nimport ${JSON.stringify(peer)};\n`,
      { mode: 0o755 },
    );
    const result = await invoke(
      "dispatch",
      "opencode",
      "--prompt",
      "snapshot dispatch",
      "--output",
      "json",
    );
    expect(result).toMatchObject({
      target: "opencode",
      text: "snapshot dispatch",
      status: "completed",
    });
    const resumed = await invoke(
      "sessions",
      "resume",
      result.sessionId,
      "--prompt",
      "snapshot resume",
      "--output",
      "json",
    );
    expect(resumed).toMatchObject({
      acpSessionId: result.acpSessionId,
      text: "snapshot resume",
    });
    expect(await readFile(join(dir, "trace"), "utf8")).toContain(
      '"argv":["acp"]',
    );
    expect(await readdir(dir)).not.toContain("registry-v1.json");
  },
  scaled(20000),
);

test("dispatch target lookup uses an expired cache without fetching", async () => {
  delete process.env.TAUBE_REGISTRY_FILE;
  delete process.env.TAUBE_OFFLINE;
  file = join(dir, "registry-v1.json");
  const cached = { ...fixture, id: "codex-acp" };
  await index(cached);
  await utimes(file, 1, 1);
  const fetch = spyOn(globalThis, "fetch").mockRejectedValue(
    new Error("dispatch should skip registry fetch"),
  );
  try {
    expect((await findTarget("codex"))?.manifest).toMatchObject(cached);
    expect((await findTarget("copilot"))?.manifest?.id).toBe(
      "github-copilot-cli",
    );
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    fetch.mockRestore();
  }
});

test("registry access reuses a fresh cache and replaces an hour-old index only after a valid fetch", async () => {
  delete process.env.TAUBE_REGISTRY_FILE;
  delete process.env.TAUBE_OFFLINE;
  const newer = nextRelease;
  const cache = join(dir, "registry-v1.json");
  const now = Math.floor(Date.now() / 1000) * 1000;
  const clock = spyOn(Date, "now").mockReturnValue(now);
  const fetch = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(
      Response.json({ version: "1.0.0", agents: [fixture] }),
    )
    .mockResolvedValueOnce(
      Response.json({
        name: fixture.id,
        version: fixture.version,
        bin: "entry",
      }),
    )
    .mockResolvedValueOnce(Response.json({ version: "1.0.0", agents: [newer] }))
    .mockResolvedValueOnce(
      Response.json({
        name: newer.id,
        version: newer.version,
        bin: "new-entry",
      }),
    )
    .mockResolvedValueOnce(new Response("invalid"))
    .mockRejectedValue(new Error("network unavailable"));
  try {
    expect(await catalog()).toEqual({ agents: [fixture] });
    const lastFetch = now / 1000 - 3599;
    await utimes(cache, lastFetch, lastFetch);
    expect(await catalog()).toEqual({ agents: [fixture] });
    expect(fetch).toHaveBeenCalledTimes(2);

    clock.mockReturnValue(now + 2000);
    expect(await catalog()).toEqual({ agents: [newer] });
    expect(await catalog()).toEqual({ agents: [newer] });
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(
      JSON.parse(await readFile(join(dir, "cache", "npm-bins.json"), "utf8")),
    ).toEqual({
      "example-acp@1.2.3": { "example-acp": "entry" },
      "example-acp@2.0.0": { "example-acp": "new-entry" },
    });
    const validText = await readFile(cache, "utf8");
    expect(JSON.parse(validText).agents).toEqual([newer]);
    await utimes(cache, now / 1000 - 3601, now / 1000 - 3601);
    const validTime = (await stat(cache)).mtimeMs;
    clock.mockReturnValue(now);
    const failed = await catalog();
    expect(failed.warning).toBe(
      "Using stale registry. Malformed ACP registry JSON.",
    );
    const failureTime = (await stat(`${cache}.error`)).mtimeMs;
    clock.mockReturnValue(failureTime + 299_999);
    expect(await catalog()).toEqual(failed);
    expect(fetch).toHaveBeenCalledTimes(5);

    clock.mockReturnValue(failureTime + 300_000);
    for (const warning of ["Fetch failed.", "Offline mode."]) {
      if (warning === "Offline mode.") process.env.TAUBE_OFFLINE = "1";
      const result = await catalog();
      expect(result.agents).toEqual([newer]);
      expect(result.warning).toBe(`Using stale registry. ${warning}`);
      expect(await readFile(cache, "utf8")).toBe(validText);
      expect((await stat(cache)).mtimeMs).toBe(validTime);
    }
    expect(fetch).toHaveBeenCalledTimes(6);
  } finally {
    fetch.mockRestore();
    clock.mockRestore();
  }
});

test.each([
  {
    runtime: "Node",
    error: (detail: string) =>
      new TypeError("fetch failed", {
        cause: Object.assign(new Error(detail), { code: "ENOTFOUND" }),
      }),
    message: "Fetch failed (ENOTFOUND).",
  },
  {
    runtime: "Bun",
    error: (detail: string) =>
      Object.assign(new Error(detail), { code: "ECONNREFUSED" }),
    message: "Fetch failed (ECONNREFUSED).",
  },
  {
    runtime: "timeout",
    error: (detail: string) => new DOMException(detail, "TimeoutError"),
    message: "Fetch timed out after 3 seconds.",
  },
  {
    runtime: "invalid code",
    error: (detail: string) =>
      Object.assign(new TypeError(detail), { code: detail }),
    message: "Fetch failed.",
  },
])(
  "registry fetch failures use safe text for $runtime",
  async ({ error, message }) => {
    delete process.env.TAUBE_REGISTRY_FILE;
    delete process.env.TAUBE_OFFLINE;
    const host = "registry.example.invalid";
    const fetch = spyOn(globalThis, "fetch").mockRejectedValue(
      error(`Cannot reach ${host} from ${dir}`),
    );
    try {
      const warning = (await catalog()).warning;
      const cachedError = await readFile(
        join(dir, "registry-v1.json.error"),
        "utf8",
      );
      for (const text of [warning, cachedError]) {
        expect(text).not.toContain(host);
        expect(text).not.toContain(dir);
      }
      expect(warning).toBe(`Registry unavailable. ${message}`);
      expect(cachedError).toBe(message);

      file = join(dir, "registry-v1.json");
      await index(fixture);
      await utimes(file, 1, 1);
      expect(await catalog()).toEqual({
        agents: [fixture],
        warning: `Using stale registry. ${message}`,
      });
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      fetch.mockRestore();
    }
  },
);

test("registry refreshes a legacy error cache that could contain private data", async () => {
  delete process.env.TAUBE_REGISTRY_FILE;
  delete process.env.TAUBE_OFFLINE;
  const host = "registry.example.invalid";
  const cache = join(dir, "registry-v1.json.error");
  await writeFile(cache, `Could not reach ${host} from ${dir}`);
  const fetch = spyOn(globalThis, "fetch").mockRejectedValue(
    new TypeError("fetch failed"),
  );
  try {
    expect((await catalog()).warning).toBe(
      "Registry unavailable. Fetch failed.",
    );
    expect(await readFile(cache, "utf8")).toBe("Fetch failed.");
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    fetch.mockRestore();
  }
});

test("an expired catalog refresh leaves registered and installed adapters pinned", async () => {
  delete process.env.TAUBE_REGISTRY_FILE;
  delete process.env.TAUBE_OFFLINE;
  const binary = {
    ...fixture,
    id: "private-fixture",
    distribution: {
      binary: {
        [platformKey()]: {
          cmd: "./fixture.exe",
          archive: "http://127.0.0.1/fixture.exe",
        },
      },
    },
  };
  const fetch = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(new Response("original executable"))
    .mockResolvedValueOnce(
      Response.json({
        version: "1.0.0",
        agents: [
          nextRelease,
          {
            ...binary,
            version: "2.0.0",
            distribution: {
              binary: {
                [platformKey()]: {
                  cmd: "./fixture.exe",
                  archive: "http://127.0.0.1/v2/fixture.exe",
                },
              },
            },
          },
        ],
      }),
    )
    .mockRejectedValue(new Error("unexpected request"));
  try {
    await registerLegacy(fixture);
    await install(binary, "binary");
    const installed = await registration(binary.id);
    if (!installed?.installation)
      throw new Error("Missing fixture installation.");
    const cache = join(dir, "registry-v1.json");
    await writeFile(
      cache,
      JSON.stringify({ version: "1.0.0", agents: [fixture, binary] }),
    );
    await utimes(cache, 1, 1);
    const local = await surfaces({ full: true });
    expect((await catalog()).agents.map((e) => e.version)).toEqual([
      "2.0.0",
      "2.0.0",
    ]);
    for (const selected of [fixture, binary])
      expect(local.targets.find((t) => t.id === selected.id)?.registry).toEqual(
        selected,
      );
    expect(await registration(fixture.id)).toEqual({
      id: fixture.id,
      manifest: fixture,
      installation: undefined,
    });
    expect(await registration(binary.id)).toEqual(installed);
    expect(await readFile(installed.installation.command, "utf8")).toBe(
      "original executable",
    );
    expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
      "http://127.0.0.1/fixture.exe",
      "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json",
      "https://registry.npmjs.org/example-acp/2.0.0",
    ]);
  } finally {
    fetch.mockRestore();
  }
});

test.skipIf(process.platform === "win32")(
  "bulk model discovery never launches extra registry targets on PATH",
  async () => {
    await writeFile(
      join(dir, fixture.id),
      "#!/bin/sh\necho invoked > unexpected\n",
      { mode: 0o755 },
    );
    process.env.PATH = dir;
    const result = await surfaces({
      probe: { cwd: dir, signal: new AbortController().signal },
    });
    expect(result.targets).toEqual([]);
    expect(await readdir(dir)).not.toContain("unexpected");
  },
);
test("catalog keeps official metadata and stable aliases; package pins must match", async () => {
  await index({ ...fixture, id: "codex-acp" }, fixture);
  expect((await findTarget("codex-acp"))?.id).toBe("codex");
  expect((await invoke("surfaces", "--registry")).agents).toEqual([
    { ...fixture, id: "codex-acp" },
    fixture,
  ]);
  expect((await findTarget(fixture.id))?.id).toBe(fixture.id);
  await invoke("adapters", "add", fixture.id);
  const list = await surfaces({ full: true });
  expect(
    list.targets.find((t) => t.id === "example-acp")?.registry,
  ).toMatchObject({ name: "Example", version: "1.2.3" });
  for (const pkg of [
    "example-acp",
    "example-acp@latest",
    "example-acp@1.0.0",
    "--flag@1.2.3",
    "file:./example@1.2.3",
  ])
    expect(() =>
      pinnedPackage(
        { ...fixture, distribution: { npx: { package: pkg } } },
        "npx",
      ),
    ).toThrow("exact");
  await expect(
    install(
      { ...fixture, distribution: { uvx: { package: "example==1.2.3" } } },
      "uvx",
    ),
  ).rejects.toThrow("manually");
});

test.skipIf(process.platform === "win32")(
  "registry PATH and manual precedence use literal arguments",
  async () => {
    const entry = {
      ...fixture,
      distribution: {
        binary: {
          [platformKey()]: {
            cmd: "./tool-acp",
            args: ["acp", "a b"],
            archive: "https://example.com/tool-acp",
          },
        },
      },
    };
    await index(entry);
    await invoke("adapters", "add", entry.id);
    await symlink(process.execPath, join(dir, "tool-acp"));
    process.env.PATH = dir;
    const target = await findTarget(entry.id);
    if (!target) throw new Error("Missing registry target");
    expect(await resolveAdapter(target, dir)).toMatchObject({
      command: join(dir, "tool-acp"),
      args: ["acp", "a b"],
    });
    const argv = [process.execPath, "literal $", ""];
    await writeFile(
      join(dir, ".acpxrc.json"),
      JSON.stringify({ agents: { [entry.id]: { argv } } }),
    );
    expect(await resolveAdapter(target, dir)).toMatchObject({
      source: "worktree-override",
      args: argv.slice(1),
    });
    await writeFile(
      join(dir, "config.json"),
      JSON.stringify({
        agents: { [entry.id]: { argv: [process.execPath, "manual"] } },
      }),
    );
    const manual = await findTarget(entry.id);
    if (!manual) throw new Error("Missing manual target");
    expect(await resolveAdapter(manual, dir)).toMatchObject({
      source: "user-config",
      args: ["manual"],
    });
  },
);

test.skipIf(process.platform === "win32")(
  "a shared executable resolves only for the matching registry ID",
  async () => {
    const entry = {
      ...fixture,
      id: "tool",
      distribution: {
        binary: { [platformKey()]: { cmd: "./tool", args: ["acp"] } },
      },
    };
    const alias = {
      ...entry,
      id: "tool-legacy",
      distribution: {
        binary: { [platformKey()]: { cmd: "./tool", args: ["--other"] } },
      },
    };
    const npm = {
      ...fixture,
      id: "tool-from-npm",
      distribution: { npx: { package: "fixture-tool@1.2.3" } },
    };
    await index(alias, npm, entry);
    await mkdir(join(dir, "cache"));
    await writeFile(
      join(dir, "cache", "npm-bins.json"),
      JSON.stringify({
        "fixture-tool@1.2.3": { tool: "entry" },
      }),
    );
    await symlink(process.execPath, join(dir, "tool"));
    process.env.PATH = dir;

    const local = (await surfaces()).targets.filter((t) =>
      t.id.startsWith("tool"),
    );
    expect(local.map((t) => t.id)).toEqual(["tool"]);
    expect((await findTarget(entry.id))?.detected?.args).toEqual(["acp"]);
    expect((await findTarget(alias.id))?.detected).toBeUndefined();
    expect((await findTarget(npm.id))?.detected).toBeUndefined();

    await registerLegacy(alias);
    const explicit = (await surfaces()).targets.filter((t) =>
      t.id.startsWith("tool"),
    );
    expect(explicit.map((t) => [t.id, t.availability])).toEqual([
      [alias.id, "install-required"],
      [entry.id, "installed"],
    ]);
  },
);

async function runCli(...args: string[]) {
  const output = await mkdtemp(join(dir, "cli-"));
  const stdout = Bun.file(join(output, "stdout"));
  const stderr = Bun.file(join(output, "stderr"));
  const proc = Bun.spawn([node, cli, ...args], {
    cwd: dir,
    env: { ...process.env, ...detectedCallerEnv, TAUBE_DISPATCHER: "fixture" },
    timeout: scaled(45_000),
    killSignal: "SIGKILL",
    stdout,
    stderr,
  });
  const status = await proc.exited;
  const [out, err] = await Promise.all([stdout.text(), stderr.text()]);
  return { status, out, err };
}
async function invoke(...args: string[]) {
  const { status, out, err } = await runCli(...args);
  expect(status, err).toBe(0);
  return JSON.parse(out);
}

test("adapters add prints the pinned adapter receipt", async () => {
  await index(fixture);
  expect(await runCli("adapters", "add", fixture.id)).toEqual({
    status: 0,
    out: `${JSON.stringify({ id: fixture.id, version: fixture.version })}\n`,
    err: "",
  });
});

test("registry add pins the official entry by alias and remove reveals the catalog", async () => {
  const copilot = { ...fixture, id: "github-copilot-cli" };
  await index(copilot);
  expect(await invoke("registry", "add", "copilot")).toEqual({
    id: copilot.id,
    version: copilot.version,
  });
  const path = join(dir, "registry.json");
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual([
    { ...copilot, "x-taube": { aliases: ["copilot"] } },
  ]);
  if (process.platform !== "win32")
    expect((await stat(path)).mode & 0o777).toBe(0o600);

  const updated = {
    ...copilot,
    version: "2.0.0",
    distribution: { npx: { package: "example-acp@2.0.0", env: { NEW: "1" } } },
  };
  await index(updated);
  expect((await findTarget("copilot"))?.manifest).toMatchObject({
    version: copilot.version,
  });
  expect((await findTarget("copilot"))?.manifest?.distribution).toEqual(
    copilot.distribution,
  );
  expect(await invoke("registry", "remove", "copilot")).toEqual({
    id: copilot.id,
  });
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual([]);
  expect((await findTarget("copilot"))?.manifest).toMatchObject(updated);
});

test("pinning and refreshing keep the configured launcher and alias", async () => {
  const argv: [string, ...string[]] = [
    process.execPath,
    peer,
    "literal argument",
  ];
  const fields = { aliases: ["local-example"], argv };
  await userOverlay({ id: fixture.id, "x-taube": fields });

  expect(await invoke("registry", "add", "local-example")).toEqual({
    id: fixture.id,
    version: fixture.version,
  });
  const pinned = await findTarget("local-example", { required: true });
  expect(pinned?.manifest?.["x-taube"]).toEqual(fields);
  if (!pinned) throw new Error("Missing pinned target");
  expect(await resolveAdapter(pinned, dir)).toMatchObject({
    source: "user-config",
    command: process.execPath,
    args: argv.slice(1),
  });

  await index(nextRelease);
  expect(await invoke("adapters", "add", "local-example")).toEqual({
    id: fixture.id,
    version: nextRelease.version,
  });
  expect((await findTarget("local-example"))?.manifest).toMatchObject({
    distribution: nextRelease.distribution,
    "x-taube": fields,
  });
});

test.skipIf(process.platform === "win32")(
  "pinning and refreshing keep UVX overrides and update catalog defaults",
  async () => {
    const runner = join(dir, "uvx");
    await symlink(process.execPath, runner);
    process.env.PATH = dir;

    const first = {
      ...fixture,
      distribution: {
        uvx: {
          package: "example-acp==1.2.3",
          args: ["--catalog"],
          env: { CATALOG: "old", OVERRIDE: "catalog" },
        },
      },
    };
    await index(first);
    await userOverlay({
      id: first.id,
      distribution: {
        uvx: { args: ["--configured", ""], env: { OVERRIDE: "custom" } },
      },
    });

    async function expectLaunch(version: string, catalogEnv: string) {
      const target = await findTarget(first.id, { required: true });
      if (!target) throw new Error("Missing pinned target");
      const { source, command, args, launcher } = await resolveAdapter(
        target,
        dir,
      );
      expect({ source, command, args, defaults: launcher.defaults }).toEqual({
        source: "uvx",
        command: runner,
        args: [
          "--from",
          `example-acp==${version}`,
          "example-acp",
          "--configured",
          "",
        ],
        defaults: { CATALOG: catalogEnv, OVERRIDE: "custom" },
      });
    }

    await expectLaunch("1.2.3", "old");
    await invoke("registry", "add", first.id);
    await expectLaunch("1.2.3", "old");

    await index({
      ...first,
      version: "2.0.0",
      distribution: {
        uvx: {
          package: "example-acp==2.0.0",
          args: ["--updated"],
          env: { CATALOG: "new", OVERRIDE: "updated" },
        },
      },
    });
    await expectLaunch("1.2.3", "old");
    expect(await invoke("adapters", "add", first.id)).toEqual({
      id: first.id,
      version: "2.0.0",
    });
    await expectLaunch("2.0.0", "new");
  },
);

test("refresh skips a retired distribution and restores its saved overrides if it returns", async () => {
  const distribution = { uvx: { args: ["--configured"] } };
  await index({
    ...fixture,
    distribution: { uvx: { package: "example-acp==1.2.3" } },
  });
  await userOverlay({ id: fixture.id, distribution });
  await invoke("registry", "add", fixture.id);

  await index(nextRelease);
  expect(await invoke("registry", "add", fixture.id)).toEqual({
    id: fixture.id,
    version: "2.0.0",
  });
  const target = await findTarget(fixture.id);
  expect(target?.manifest?.distribution).toEqual(nextRelease.distribution);
  expect(target?.manifest).toMatchObject({
    "x-taube": { pinOverrides: { distribution } },
  });

  await index({
    ...fixture,
    version: "3.0.0",
    distribution: { uvx: { package: "example-acp==3.0.0" } },
  });
  await invoke("registry", "add", fixture.id);
  expect((await findTarget(fixture.id))?.manifest?.distribution).toEqual({
    uvx: { package: "example-acp==3.0.0", args: ["--configured"] },
  });
});

test("refresh uses the catalog version when all saved distribution overrides are inactive", async () => {
  const distribution = { uvx: { args: ["--configured"] } };
  await index({
    ...fixture,
    distribution: { uvx: { package: "example-acp==1.2.3" } },
  });
  await userOverlay({ id: fixture.id, version: fixture.version, distribution });
  await invoke("registry", "add", fixture.id);

  await index(nextRelease);
  expect(await invoke("registry", "add", fixture.id)).toEqual({
    id: fixture.id,
    version: nextRelease.version,
  });
  const target = await findTarget(fixture.id, { required: true });
  if (!target?.manifest) throw new Error("Missing pinned target");
  expect(pinnedPackage(target.manifest, "npx").version).toBe(
    nextRelease.version,
  );
  expect(target.manifest).toMatchObject({
    "x-taube": { pinOverrides: { distribution, version: fixture.version } },
  });
});

test("refresh skips a retired binary platform but keeps a complete custom target", async () => {
  const linux = { archive: "https://example.com/linux.tar.gz", cmd: "./agent" };
  const mac = { archive: "https://example.com/mac.tar.gz", cmd: "./agent" };
  const windows = {
    archive: "https://example.com/windows.zip",
    cmd: "agent.exe",
  };
  const distribution = {
    binary: {
      "linux-x86_64": { args: ["--linux"] },
      "windows-x86_64": windows,
    },
  };
  await index({
    ...fixture,
    distribution: { binary: { "linux-x86_64": linux, "darwin-aarch64": mac } },
  });
  await userOverlay({ id: fixture.id, distribution });
  await invoke("registry", "add", fixture.id);

  await index({
    ...nextRelease,
    distribution: { binary: { "darwin-aarch64": mac } },
  });
  await invoke("registry", "add", fixture.id);
  const target = await findTarget(fixture.id);
  expect(target?.manifest?.distribution).toEqual({
    binary: { "darwin-aarch64": mac, "windows-x86_64": windows },
  });
  expect(target?.manifest).toMatchObject({
    "x-taube": { pinOverrides: { distribution } },
  });
});

test("refreshing keeps an explicitly overridden package version", async () => {
  const distribution = { npx: { package: "example-acp@1.2.2" } };
  await userOverlay({ id: fixture.id, version: "1.2.2", distribution });

  for (const agent of [fixture, nextRelease]) {
    await index(agent);
    expect(await invoke("registry", "add", fixture.id)).toEqual({
      id: fixture.id,
      version: "1.2.2",
    });
    const target = await findTarget(fixture.id);
    expect(target?.manifest?.distribution.npx).toMatchObject(distribution.npx);
  }
});

test.each(["manifest only", "installed", "add then remove"])(
  "registry remove clears a v0.2.0 receipt pin (%s)",
  async (kind) => {
    const manifest = { ...fixture, id: "github-copilot-cli" };
    const catalogEntry = { ...nextRelease, id: manifest.id };
    await index(catalogEntry);
    const installation = {
      command: process.execPath,
      args: [peer],
      env: {},
      version: manifest.version,
    };
    const installed = kind !== "manifest only";
    await registerLegacy(manifest);
    const path = join(dir, "adapters", manifest.id, "active.json");
    if (installed)
      await writeFile(path, JSON.stringify({ manifest, installation }));
    expect((await findTarget("copilot"))?.manifest?.version).toBe(
      manifest.version,
    );

    if (kind === "add then remove") {
      await invoke("registry", "add", "copilot");
      expect((await findTarget("copilot"))?.manifest?.version).toBe(
        catalogEntry.version,
      );
    }
    expect(await invoke("registry", "remove", "copilot")).toEqual({
      id: manifest.id,
    });
    const target = await findTarget("copilot");
    expect(target?.manifest?.version).toBe(catalogEntry.version);
    if (installed && target) {
      // v0.2.0 reads the installation fields at the top level.
      expect(JSON.parse(await readFile(path, "utf8"))).toEqual(installation);
      expect(await resolveAdapter(target, dir)).toMatchObject({
        source: "registry-install",
        installedVersion: manifest.version,
        command: installation.command,
        args: installation.args,
      });
    } else {
      await expect(stat(path)).rejects.toHaveProperty("code", "ENOENT");
    }
  },
  scaled(15_000),
);

test("registry writes copy legacy argv once and adapters add uses the same syntax", async () => {
  const path = join(dir, "config.json");
  const legacyArgv: [string, ...string[]] = [
    process.execPath,
    "old $literal",
    "",
  ];
  const config = JSON.stringify(
    { agents: { "1_legacy": { argv: legacyArgv } } },
    null,
    2,
  );
  await writeFile(path, config);
  await userOverlay({ id: fixture.id, version: fixture.version });
  const argv: [string, ...string[]] = [
    process.execPath,
    "--flag",
    "two words",
    "$literal",
    "",
  ];
  expect(
    await invoke("adapters", "add", "local_acp", "--argv", ...argv),
  ).toEqual({
    id: "local_acp",
    version: "0.0.0",
  });
  const entries = async () =>
    JSON.parse(await readFile(join(dir, "registry.json"), "utf8"));
  expect(await entries()).toEqual([
    { id: fixture.id, version: fixture.version },
    {
      id: "local_acp",
      name: "local_acp",
      version: "0.0.0",
      description: "Local ACP adapter",
      distribution: {},
      "x-taube": { argv },
    },
    expect.objectContaining({
      id: "1_legacy",
      "x-taube": { argv: legacyArgv },
    }),
  ]);
  expect((await findTarget("local_acp"))?.argv).toEqual(argv);
  expect((await findTarget("1_legacy"))?.manifest?.["x-taube"]?.argv).toEqual(
    legacyArgv,
  );
  await invoke("registry", "remove", "1_legacy");
  await invoke("registry", "remove", "local_acp");
  expect(await entries()).toEqual([
    { id: fixture.id, version: fixture.version },
  ]);
  expect(await findTarget("local_acp")).toBeUndefined();
  expect((await findTarget("1_legacy"))?.argv).toEqual(legacyArgv);
  expect(await readFile(path, "utf8")).toBe(config);
});

test("registry remove can perform the first legacy config migration", async () => {
  const argv: [string, ...string[]] = [process.execPath, "legacy"];
  await writeFile(
    join(dir, "config.json"),
    JSON.stringify({ agents: { legacy: { argv } } }),
  );
  await userOverlay({ id: fixture.id, version: fixture.version });
  await invoke("registry", "remove", fixture.id);
  expect((await findTarget("legacy"))?.manifest?.["x-taube"]).toEqual({ argv });
});

test(
  "registry add rejects invalid, reserved and alias IDs and keeps the overlay intact",
  async () => {
    await index({ ...fixture, id: "github-copilot-cli" });
    await userOverlay({
      ...fixture,
      id: "private-acp",
      "x-taube": { aliases: ["private-alias"] },
    });
    const path = join(dir, "registry.json");
    const before = await readFile(path, "utf8");
    for (const [id, message] of [
      ["../escape", "Invalid registry ID"],
      ["copilot", "registry alias for github-copilot-cli"],
      ["private-alias", "registry alias for private-acp"],
      ...["codex", "claude", "grok", "grok-build"].map((id) => [
        id,
        "reserved",
      ]),
    ])
      expect(
        await runCli("registry", "add", id, "--argv", "tool"),
      ).toMatchObject({
        status: 1,
        err: expect.stringContaining(message),
      });
    expect(
      await runCli("registry", "add", "local", "--argv", "./tool"),
    ).toMatchObject({
      status: 1,
      err: expect.stringContaining("absolute executable path"),
    });
    expect(await readFile(path, "utf8")).toBe(before);
  },
  scaled(30_000),
);

test.each(["empty object", "invalid installation", "invalid JSON"])(
  "isolates a malformed adapter receipt (%s) from listing and dispatch",
  async (kind) => {
    process.env.PATH = dir;
    const installation = {
      command: process.execPath,
      args: [peer, "catalog"],
      env: {},
      version: fixture.version,
    };
    const validDir = join(dir, "adapters", fixture.id);
    await mkdir(validDir, { recursive: true });
    await writeFile(
      join(validDir, "active.json"),
      JSON.stringify({ manifest: fixture, installation }),
    );

    const brokenId = kind === "invalid installation" ? "codex" : "broken-acp";
    const registryId = brokenId === "codex" ? "codex-acp" : brokenId;
    const brokenDir = join(dir, "adapters", registryId);
    await mkdir(brokenDir, { recursive: true });
    const brokenReceipts = {
      "empty object": "{}",
      "invalid installation": JSON.stringify({
        manifest: { ...fixture, id: registryId },
        installation: { ...installation, args: 123 },
      }),
      "invalid JSON": '{"secret": "receipt contents",',
    };
    await writeFile(join(brokenDir, "active.json"), brokenReceipts[kind]);

    const configError = `Invalid adapter registration for ${registryId}.`;
    const unavailable = {
      id: brokenId,
      launcher: { source: "unavailable" },
      configError,
    };
    const find = (list: { targets: { id: string }[] }, id: string) =>
      list.targets.find((target) => target.id === id);
    const list = await invoke("surfaces");
    expect(find(list, fixture.id)).toMatchObject({
      launcher: { source: "registry-install" },
    });
    expect(find(list, brokenId)).toMatchObject(unavailable);
    const models = await invoke("surfaces", "--models");
    expect(find(models, fixture.id)).toMatchObject({
      modelIds: ["fixture/v1"],
    });
    const unavailableModels = {
      ...unavailable,
      modelIds: null,
      modelError: configError,
    };
    expect(find(models, brokenId)).toMatchObject(unavailableModels);
    expect(
      (await invoke("surfaces", brokenId, "--models")).targets,
    ).toMatchObject([unavailableModels]);

    expect(
      await invoke(
        "dispatch",
        fixture.id,
        "--prompt",
        "local fixture",
        "--output",
        "json",
      ),
    ).toMatchObject({ text: "local fixture", status: "completed" });
    const failed = await runCli(
      "dispatch",
      brokenId,
      "--prompt",
      "local fixture",
    );
    expect(failed.status).toBe(1);
    expect(failed.err.trim()).toBe(`taube: ${configError}`);
  },
  scaled(60000),
);

async function stubNpm(bridgePrelude = "") {
  const calls = join(dir, "npm-calls");
  await writeFile(
    join(dir, "npm"),
    String.raw`#!${process.execPath}
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
const [name, version] = process.argv.at(-1).split(/@(?=[0-9])/);
await appendFile(${JSON.stringify(calls)}, process.argv.at(-1) + "\n");
await delay(400);
if (name === "broken-npm") {
  console.error("npm error code ENOSPC");
  process.exit(1);
}
const root = join(process.cwd(), "node_modules", name);
await mkdir(root, { recursive: true });
await writeFile(join(root, "package.json"), JSON.stringify({
  name, version, bin: { "different-executable": "entry" }
}));
await writeFile(join(root, "entry"),
  ${JSON.stringify(`#!${process.execPath}\n${bridgePrelude}\nawait import(${JSON.stringify(peer)});\n`)},
  { mode: 0o755 });
`,
    { mode: 0o755 },
  );
  process.env.PATH = dir;
  return async () => (await readFile(calls, "utf8")).trim().split("\n");
}

test.skipIf(process.platform === "win32")(
  "missing Grok launchers report an install hint without registering a session",
  async () => {
    const grok = snapshot.agents.find(({ id }) => id === "grok-build");
    if (!grok) throw new Error("Missing Grok snapshot");
    await index(grok);
    process.env.PATH = dir;
    const dispatch = [
      "dispatch",
      "grok",
      "--model",
      "grok-4.7",
      "--prompt",
      "never sent",
    ];
    const missing = await runCli(...dispatch, "--output", "json");
    expect(missing.status).toBe(1);
    expect(await invoke("sessions", "list", "--all")).toEqual({ sessions: [] });
    expect(JSON.parse(missing.out)).toMatchObject({
      sessionId: null,
      acpSessionId: null,
      error: expect.stringContaining("npm is required on PATH"),
    });
    const hint = "taube install grok-build npx";
    expect(missing.err).toContain(hint);

    const adapterDir = join(dir, "adapters", grok.id);
    await mkdir(adapterDir, { recursive: true });
    const receipt = join(adapterDir, "active.json");
    await writeFile(
      receipt,
      JSON.stringify({
        command: join(dir, "missing-grok"),
        args: [],
        env: {},
        version: grok.version,
        binDirectory: join(dir, "missing-bin"),
      }),
    );
    const stale = await runCli(...dispatch, "--detach");
    expect(stale.status).toBe(1);
    expect(stale.out).toBe("");
    expect(stale.err).toContain(hint);

    await rm(receipt);
    await index({ ...grok, distribution: {} });
    const noDistribution = await runCli(...dispatch);
    expect(noDistribution.status).toBe(1);
    expect(noDistribution.err).toContain(
      "taube install grok-build <npx|binary>",
    );
    expect(await invoke("sessions", "list", "--all")).toEqual({ sessions: [] });

    await index(grok);
    const calls = await stubNpm();
    expect(await invoke("install", "grok-build", "npx")).toEqual({
      id: grok.id,
      version: grok.version,
      distribution: "npx",
    });
    expect(await calls()).toEqual([pinnedPackage(grok, "npx").spec]);
  },
  scaled(60_000),
);

test.skipIf(process.platform === "win32")(
  "concurrent dispatches materialize once, keep the receipt pinned, and resume with the recorded launcher",
  async () => {
    const codex = {
      ...fixture,
      id: "codex-acp",
      version: "2.13.0",
      distribution: {
        npx: {
          package: "@agentclientprotocol/codex-acp@2.13.0",
          args: ["unique", "$literal"],
        },
      },
    };
    await index(codex);
    const calls = await stubNpm();
    const dispatch = (id: string) =>
      runCli("dispatch", id, "--prompt", "local fixture", "--output", "json");
    expect(
      (await invoke("surfaces")).targets.find(
        (t: { id: string }) => t.id === "codex",
      ),
    ).toMatchObject({
      available: true,
      availability: "npx",
      registryVersion: "2.13.0",
      launcher: { source: "npx" },
    });
    expect((await invoke("host-info")).status.adapters).toContainEqual({
      id: "codex",
      available: true,
      availability: "npx",
      launcherSource: "npx",
      installedOnlyEligible: false,
      authenticated: null,
      authState: "unknown",
      checkedAt: null,
      method: null,
      checkStatus: "never_checked",
    });
    expect(await readdir(dir)).not.toContain("npm-calls");
    const runs = await Promise.all([dispatch("codex"), dispatch("codex-acp")]);
    for (const { status, out, err } of runs) {
      expect(status, err).toBe(0);
      expect(JSON.parse(out)).toMatchObject({
        target: "codex",
        text: "local fixture",
        status: "completed",
      });
    }
    const spec = codex.distribution.npx.package;
    const command = join(
      dir,
      "adapters",
      codex.id,
      codex.version,
      "node_modules",
      "@agentclientprotocol",
      "codex-acp",
      "entry",
    );
    expect(
      runs
        .map(({ err }) => err)
        .join("")
        .match(/taube: installing/g),
    ).toHaveLength(1);
    expect(await calls()).toEqual([spec]);
    expect(await registration(codex.id)).toMatchObject({
      installation: { command, version: codex.version, managed: true },
    });
    const first = JSON.parse(runs[0].out);
    const launcher = {
      source: "managed",
      command,
      args: ["unique", "$literal"],
      version: codex.version,
    };
    expect(
      (await listSessions()).find((session) => session.id === first.sessionId),
    ).toMatchObject({ target: "codex", targetId: codex.id, launcher });

    // The catalog advances after the first daily check has observed this release.
    await waitForUpdate(
      async () => (await lastCheck(codex.id)).latestVersion === codex.version,
    );
    const newerSpec = "@agentclientprotocol/codex-acp@2.14.0";
    await index({
      ...codex,
      version: "2.14.0",
      distribution: { npx: { package: newerSpec, args: ["missing"] } },
    });
    const surface = async () =>
      (await invoke("surfaces")).targets.find(
        (t: { id: string }) => t.id === "codex",
      );
    expect(await surface()).toMatchObject({
      installedVersion: "2.13.0",
      registryVersion: "2.14.0",
      updateAvailable: "2.14.0",
      launcher: { source: "managed" },
    });
    expect((await dispatch("codex")).status).toBe(0);
    expect(await calls()).toEqual([spec]);
    await invoke("install", "codex", "npx");
    expect(await calls()).toEqual([spec, newerSpec]);
    expect(await surface()).toMatchObject({ installedVersion: "2.14.0" });
    expect(await surface()).not.toHaveProperty("updateAvailable");
    const managedRoot = join(dir, "adapters", codex.id);
    const stale = join(managedRoot, ".staging", "2.13.0-abandoned");
    await mkdir(stale, { recursive: true });
    await rm(join(managedRoot, codex.version), { recursive: true });
    await writeFile(
      join(dir, ".acpxrc.json"),
      JSON.stringify({ agents: { codex: { argv: ["missing-override"] } } }),
    );
    const resumed = await invoke(
      "sessions",
      "resume",
      first.sessionId,
      "--prompt",
      "follow-up",
      "--output",
      "json",
    );
    expect(resumed).toMatchObject({
      text: "follow-up",
      acpSessionId: first.acpSessionId,
    });
    expect(
      (await listSessions()).find(
        (session) => session.id === resumed.sessionId,
      ),
    ).toMatchObject({ launcher });
    await rm(join(dir, ".acpxrc.json"));
    expect(await readdir(managedRoot)).not.toContain(".staging");
    expect(await calls()).toEqual([spec, newerSpec, spec]);
    const refreshedSpec = "@agentclientprotocol/codex-acp@2.15.0";
    await index({
      ...codex,
      version: "2.15.0",
      distribution: { npx: { package: refreshedSpec } },
    });
    await invoke("registry", "add", codex.id);
    expect((await dispatch("codex")).status).toBe(0);
    expect(await calls()).toEqual([spec, newerSpec, spec]);
    expect(await surface()).toMatchObject({
      installedVersion: "2.14.0",
      updateAvailable: "2.15.0",
    });
    await invoke("install", codex.id, "npx");
    expect(await calls()).toEqual([spec, newerSpec, spec, refreshedSpec]);
    expect(await surface()).toMatchObject({ installedVersion: "2.15.0" });
  },
  scaled(60_000),
);

test.skipIf(process.platform === "win32")(
  "auth and model probes materialize npm adapters and report install errors without launching npx",
  async () => {
    const claude = {
      ...fixture,
      id: "claude-acp",
      version: "0.114.0",
      distribution: {
        npx: {
          package: "@agentclientprotocol/claude-agent-acp@0.114.0",
          args: ["catalog"],
        },
      },
    };
    const broken = {
      ...fixture,
      id: "broken",
      distribution: { npx: { package: "broken-npm@1.2.3" } },
    };
    await index(fixture, claude, broken);
    const calls = await stubNpm();
    expect(
      (await invoke("surfaces", "claude", "--models")).targets[0],
    ).toMatchObject({
      modelIds: ["fixture/v1"],
      launcher: { source: "managed" },
      installedVersion: "0.114.0",
    });
    expect(await invoke("auth", "check", fixture.id)).toMatchObject({
      target: fixture.id,
      method: "session/new",
    });
    expect(await calls()).toEqual([
      claude.distribution.npx.package,
      pinnedPackage(fixture, "npx").spec,
    ]);
    const failure = await runCli(
      "dispatch",
      broken.id,
      "--prompt",
      "never sent",
      "--output",
      "json",
    );
    expect(failure.status).toBe(1);
    expect(JSON.parse(failure.out).error).toContain(
      "npm install -g broken-npm@1.2.3",
    );
    expect(JSON.parse(failure.out).error).toContain("npm error code ENOSPC");
    expect((await registration(broken.id))?.installation).toBeUndefined();
  },
  scaled(60_000),
);

test.skipIf(process.platform === "win32")(
  "pre-migration Codex and Claude records resume using registry npm versions",
  async () => {
    const agents = [
      {
        id: "codex",
        registryId: "codex-acp",
        bin: "codex-acp",
        version: "2.13.0",
      },
      {
        id: "claude",
        registryId: "claude-acp",
        bin: "claude-agent-acp",
        version: "0.114.0",
      },
    ].map((agent) => ({
      ...agent,
      spec: `@agentclientprotocol/${agent.bin}@${agent.version}`,
    }));
    await index(
      ...agents.map(({ registryId, version, spec }) => ({
        ...fixture,
        id: registryId,
        version,
        distribution: { npx: { package: spec } },
      })),
    );
    const calls = await stubNpm();
    for (const { id, registryId, version } of agents) {
      const session = await startSession(id, dir, "fixture");
      await session.attach("fixture/native-session");
      await session.finish("completed", 0);
      const old = (await listSessions()).find(
        (record) => record.id === session.id,
      );
      expect(old).toBeDefined();
      expect(old).not.toHaveProperty("launcher");
      expect(old).not.toHaveProperty("targetId");
      const resumed = await invoke(
        "sessions",
        "resume",
        session.id,
        "--prompt",
        "fixture follow-up",
        "--output",
        "json",
      );
      expect(resumed).toMatchObject({
        target: id,
        acpSessionId: "fixture/native-session",
        status: "completed",
        text: "fixture follow-up",
      });
      expect(
        (await listSessions()).find(({ id }) => id === resumed.sessionId),
      ).toMatchObject({
        targetId: registryId,
        launcher: { source: "managed", version },
      });
    }
    expect(await calls()).toEqual(agents.map(({ spec }) => spec));
  },
  scaled(60_000),
);

test.skipIf(process.platform === "win32")(
  "old records resume through explicit receipts and PATH adapters",
  async () => {
    const codex = {
      ...fixture,
      id: "codex-acp",
      version: "2.13.0",
      distribution: {
        npx: { package: "@agentclientprotocol/codex-acp@2.13.0" },
      },
    };
    await index(codex);
    process.env.PATH = dir;
    const root = join(dir, "adapters", "claude-acp");
    await mkdir(root, { recursive: true });
    await writeFile(
      join(root, "active.json"),
      JSON.stringify({
        manifest: {
          ...fixture,
          id: "claude-acp",
          version: "0.114.0",
          distribution: {
            npx: { package: "@agentclientprotocol/claude-agent-acp@0.114.0" },
          },
        },
        installation: {
          command: process.execPath,
          args: [peer],
          env: {},
          version: "0.114.0",
        },
      }),
    );
    const command = join(dir, "codex-acp");
    await writeFile(
      command,
      `#!${process.execPath}\nimport ${JSON.stringify(peer)};\n`,
      { mode: 0o755 },
    );
    for (const [id, source] of [
      ["claude", "registry-install"],
      ["codex", "path"],
    ]) {
      const session = await startSession(id, dir, "fixture");
      await session.attach("fixture/native-session");
      await session.finish("completed", 0);
      const result = await invoke(
        "sessions",
        "resume",
        session.id,
        "--prompt",
        "offline",
        "--output",
        "json",
      );
      expect(result.text).toBe("offline");
      expect(
        (await listSessions()).find((record) => record.id === result.sessionId),
      ).toMatchObject({ launcher: { source } });
    }
  },
  scaled(30_000),
);

test.skipIf(process.platform === "win32")(
  "host binary metadata detects OpenCode, keeps literal ACP arguments and skips incomplete launchers",
  async () => {
    const binary = (id: string, value: Record<string, unknown>) => ({
      ...fixture,
      id,
      distribution: { binary: { [platformKey()]: value } },
    });
    const opencode = binary("opencode", { cmd: "./opencode", args: ["acp"] });
    await index(
      opencode,
      binary("cursor", { cmd: "./dist-package/cursor-agent", args: ["acp"] }),
      binary("batch-acp", { cmd: "./batch-acp.cmd", args: ["acp"] }),
      binary("no-command", { args: ["acp"] }),
      binary("node-acp", { cmd: "./node", args: ["-e", "some code"] }),
      binary("sidecar-acp", { cmd: "./sidecar-acp", args: ["./bundled.js"] }),
      binary("missing-mode", { cmd: "./missing-mode" }),
      binary("unsafe", { cmd: "../unsafe", args: ["acp"] }),
      binary("generic", { cmd: "./cli", args: ["acp"] }),
      binary("bad-args", { cmd: "./bad-args", args: "--acp" }),
    );
    await writeFile(
      join(dir, "opencode"),
      `#!${process.execPath}\nimport {appendFileSync} from "node:fs"; appendFileSync("invoked",JSON.stringify(process.argv.slice(2))); process.argv[2]="catalog"; await import(${JSON.stringify(peer)});\n`,
      { mode: 0o755 },
    );
    for (const name of [
      "cursor-agent",
      "batch-acp.cmd",
      "no-command",
      "node",
      "sidecar-acp",
      "missing-mode",
      "unsafe",
      "cli",
      "bad-args",
    ])
      await writeFile(
        join(dir, name),
        "#!/bin/sh\necho wrong > wrong-launch\n",
        { mode: 0o755 },
      );
    process.env.PATH = dir;
    const local = await invoke("surfaces");
    expect(local.targets.map((t: { id: string }) => t.id)).toEqual([
      "opencode",
      "cursor",
    ]);
    expect(local.targets[0].launcher).toEqual({
      command: "opencode",
      source: "path",
      onPath: true,
      verified: true,
    });
    expect(local.targets[0].installedOnlyEligible).toBe(true);
    for (const path of ["invoked", "wrong-launch", "adapters"])
      expect(await readdir(dir)).not.toContain(path);
    expect(
      (await invoke("surfaces", "opencode", "--models")).targets[0].modelIds,
    ).toEqual(["fixture/v1"]);
    expect(await readFile(join(dir, "invoked"), "utf8")).toBe('["acp"]');
    expect(
      (await invoke("dispatch", "opencode", ...installedFlag)).status,
    ).toBe("completed");
    await writeFile(
      join(dir, "config.json"),
      JSON.stringify({
        agents: { opencode: { argv: [process.execPath, peer, "catalog"] } },
      }),
    );
    expect(
      (await invoke("surfaces")).targets.find(
        (t: { id: string }) => t.id === "opencode",
      ).launcher.source,
    ).toBe("user-config");
  },
  scaled(15000),
);

test.skipIf(process.platform === "win32")(
  "npm detection verifies the package's declared default bin, actual PATH target and installed version",
  async () => {
    const bin = join(dir, "bin"),
      pkg = join(dir, "lib", "node_modules", "@fixture", "package");
    await mkdir(bin);
    await mkdir(pkg, { recursive: true });
    process.env.PATH = [bin, dir].join(delimiter);
    const meta = {
      name: "@fixture/package",
      version: "0.8.0",
      bin: { "different-launcher": "entry" },
    };
    await writeFile(
      join(pkg, "entry"),
      "#!/bin/sh\necho launched > unexpected\n",
      { mode: 0o755 },
    );
    await writeFile(join(pkg, "package.json"), JSON.stringify(meta));
    const link = join(bin, "different-launcher");
    await symlink(join(pkg, "entry"), link);
    for (const name of ["npx", "uvx", "npm-id", "uv-id", "missing"])
      await writeFile(join(bin, name), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const entry = {
      ...fixture,
      id: "npm-id",
      distribution: {
        npx: {
          package: "@fixture/package",
          args: ["--stdio", "a b", "$literal"],
          env: { FIXTURE: "yes" },
        },
      },
    };
    await index(entry, {
      ...fixture,
      id: "uv-id",
      distribution: { uvx: { package: "missing==1.2.3" } },
    });
    const local = await invoke("surfaces");
    expect(local.targets.map((t: { id: string }) => t.id)).toEqual(["npm-id"]);
    expect(local.targets[0]).toMatchObject({
      launcher: {
        command: "different-launcher",
        source: "path",
        verified: true,
      },
      availability: "installed",
      registryVersion: "1.2.3",
      installedVersion: "0.8.0",
    });
    const target = await findTarget(entry.id);
    if (!target) throw new Error("Missing npm adapter");
    expect(await resolveAdapter(target, dir)).toMatchObject({
      command: link,
      args: ["--stdio", "a b", "$literal"],
      env: { FIXTURE: "yes" },
    });
    await writeFile(
      join(pkg, "package.json"),
      JSON.stringify({ ...meta, bin: { one: "one", two: "two" } }),
    );
    expect((await findTarget(entry.id))?.detected).toBeUndefined();
    await writeFile(
      join(pkg, "package.json"),
      JSON.stringify({ ...meta, name: "unrelated" }),
    );
    expect((await findTarget(entry.id))?.detected).toBeUndefined();
    await writeFile(join(pkg, "package.json"), JSON.stringify(meta));
    await rm(link);
    await symlink(join(bin, "npx"), link);
    expect((await findTarget(entry.id))?.detected).toBeUndefined();
    expect(await readdir(dir)).not.toContain("unexpected");
  },
);

test.skipIf(process.platform === "win32")(
  "uvx detection requires the exposed executable to belong to the named installed distribution",
  async () => {
    const root = join(dir, "venv");
    const bin = join(root, "bin");
    const info = join(
      root,
      "lib",
      "python3.12",
      "site-packages",
      "py_tool-1.0.0.dist-info",
    );
    await mkdir(bin, { recursive: true });
    await mkdir(info, { recursive: true });
    await writeFile(join(root, "pyvenv.cfg"), "");
    await writeFile(join(info, "METADATA"), "Name: py-tool\nVersion: 1.0.0\n");
    await writeFile(
      join(bin, "py-tool"),
      "#!/bin/sh\necho invoked > unexpected\n",
      { mode: 0o755 },
    );
    await symlink(join(bin, "py-tool"), join(dir, "py-tool"));
    process.env.PATH = dir;
    await index({
      ...fixture,
      id: "python-adapter",
      distribution: { uvx: { package: "py-tool==1.2.3", args: ["serve"] } },
    });
    await writeFile(join(info, "RECORD"), "../../../bin/unrelated,,\n");
    expect((await findTarget("python-adapter"))?.detected).toBeUndefined();
    await writeFile(join(info, "RECORD"), "../../../bin/py-tool,,\n");
    const target = await findTarget("python-adapter");
    if (!target) throw new Error("Missing Python adapter");
    expect(await resolveAdapter(target, dir)).toMatchObject({
      command: join(dir, "py-tool"),
      args: ["serve"],
      installedVersion: "1.0.0",
      verified: true,
    });
    const other = join(bin, "other-command");
    await writeFile(other, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    await writeFile(join(info, "RECORD"), "../../../bin/other-command,,\n");
    await rm(join(dir, "py-tool"));
    await symlink(other, join(dir, "py-tool"));
    expect((await findTarget("python-adapter"))?.detected).toBeUndefined();
    expect(await readdir(dir)).not.toContain("unexpected");
  },
);

test.skipIf(process.platform === "win32")(
  "registry browsing, registration and local probes have distinct scopes",
  async () => {
    const selected = {
      ...fixture,
      distribution: {
        npx: { package: "example-acp@1.2.3", args: ["catalog"] },
      },
    };
    const other = { ...fixture, id: "other-acp" };
    await index(selected, other);
    await writeFile(
      join(dir, other.id),
      "#!/bin/sh\necho invoked > unexpected\n",
      { mode: 0o755 },
    );
    process.env.PATH = dir;
    const config = join(dir, "config.json");
    await writeFile(config, "invalid local config");
    expect(await invoke("surfaces", "--registry")).toEqual({
      version: "1.0.0",
      agents: [selected, other],
    });
    await rm(config);
    expect(
      (await invoke("surfaces")).targets.map((t: { id: string }) => t.id),
    ).toEqual([]);
    expect(
      (await invoke("surfaces", other.id, "--models")).targets[0],
    ).toMatchObject({ modelIds: null, launcher: { source: "unavailable" } });
    for (const args of [
      ["--models"],
      ["--caller"],
      ["--cwd", dir],
      [selected.id],
    ])
      expect((await runCli("surfaces", "--registry", ...args)).status).toBe(1);
    expect((await runCli("adapters", "add", "absent")).status).toBe(1);
    await invoke("adapters", "add", selected.id);
    const packageRoot = join(dir, "local", selected.id);
    await mkdir(packageRoot, { recursive: true });
    await writeFile(
      join(packageRoot, "package.json"),
      JSON.stringify({
        name: selected.id,
        version: selected.version,
        bin: "runner",
      }),
    );
    await writeFile(
      join(packageRoot, "runner"),
      `#!${process.execPath}\nimport ${JSON.stringify(peer)};\n`,
      { mode: 0o755 },
    );
    await symlink(join(packageRoot, "runner"), join(dir, selected.id));
    await mkdir(join(dir, "cache"));
    await writeFile(
      join(dir, "cache", "npm-bins.json"),
      JSON.stringify({
        [`${selected.id}@${selected.version}`]: { [selected.id]: "runner" },
      }),
    );
    await expect(readdir(join(dir, "adapters"))).rejects.toHaveProperty(
      "code",
      "ENOENT",
    );
    expect(await readdir(dir)).not.toContain("trace");
    await index({ ...selected, version: "2.0.0" }, other);
    expect((await invoke("surfaces", "--registry")).agents[0].version).toBe(
      "2.0.0",
    );
    await rm(file);
    const list = await invoke("surfaces", "--full");
    expect(list.targets.map((t: { id: string }) => t.id)).toEqual([
      selected.id,
    ]);
    expect(list.targets[0].registry).toEqual(selected);
    expect(
      (await invoke("surfaces", selected.id, "--models")).targets.map(
        (t: { id: string }) => t.id,
      ),
    ).toEqual([selected.id]);
    expect((await invoke("surfaces", "--models")).targets[0].modelIds).toEqual([
      "fixture/v1",
    ]);
    expect(
      (await readFile(join(dir, "trace"), "utf8")).match(
        /"method":"initialize"/g,
      ),
    ).toHaveLength(2);
    expect(await readdir(dir)).not.toContain("unexpected");
  },
  scaled(60000),
);

needsLoopback(
  "exact npm package from loopback registry installs, probes, dispatches and resumes",
  async () => {
    const pkg = join(dir, "package");
    await mkdir(pkg);
    await writeFile(
      join(pkg, "peer"),
      `#!${process.execPath}\nimport ${JSON.stringify(peer)};\n`,
      { mode: 0o755 },
    );
    const meta = {
      name: "example-acp",
      version: "1.2.3",
      bin: { "example-acp": "peer" },
    };
    await writeFile(join(pkg, "package.json"), JSON.stringify(meta));
    const bytes = execFileSync("tar", ["czf", "-", "package"], { cwd: dir });
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/fixture.tgz") return new Response(bytes);
        if (url.pathname !== "/example-acp")
          return new Response(null, { status: 404 });
        return Response.json({
          name: meta.name,
          "dist-tags": { latest: meta.version },
          versions: {
            [meta.version]: {
              ...meta,
              dist: {
                tarball: new URL("/fixture.tgz", url).href,
                integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
              },
            },
          },
        });
      },
    });
    try {
      process.env.npm_config_registry = server.url.href;
      process.env.npm_config_cache = join(dir, "npm-cache");
      await invoke("adapters", "add", fixture.id);
      await index();
      await invoke("install", fixture.id, "npx");
      const probe = await invoke("surfaces", fixture.id, "--models");
      expect(probe.targets[0]).toMatchObject({
        modelIds: ["fixture/v1"],
        commandNames: ["inspect"],
      });
      const result = await invoke(
        "dispatch",
        fixture.id,
        "--model",
        "fixture/v1",
        "--prompt",
        "first",
        "--output",
        "json",
      );
      expect(result).toMatchObject({
        text: "first",
        target: fixture.id,
        status: "completed",
      });
      const resumed = await invoke(
        "sessions",
        "resume",
        result.sessionId,
        "--prompt",
        "second",
        "--output",
        "json",
      );
      expect(resumed).toMatchObject({
        text: "second",
        acpSessionId: result.acpSessionId,
      });
      expect(await readFile(join(dir, "trace"), "utf8")).toContain(
        '"argv":["catalog","$literal"]',
      );
    } finally {
      server.stop(true);
    }
  },
  scaled(60000),
);

needsLoopback(
  "install repairs malformed installation using the saved manifest offline",
  async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        new Response(
          `#!${process.execPath}\nimport ${JSON.stringify(peer)};\n`,
        ),
    });
    try {
      const manifest = {
        ...fixture,
        distribution: {
          binary: {
            [platformKey()]: {
              cmd: "./example-acp",
              archive: new URL("example-acp", server.url).href,
              args: ["catalog"],
            },
          },
        },
      };
      const receipt = join(dir, "adapters", manifest.id, "active.json");
      await registerLegacy(manifest);
      const broken = JSON.stringify({
        manifest,
        installation: {
          command: process.execPath,
          args: 123,
          env: {},
          version: manifest.version,
        },
      });
      await writeFile(receipt, broken);
      await rm(file);
      const failed = await runCli(
        "dispatch",
        manifest.id,
        "--prompt",
        "fixture",
      );
      expect(failed.status).toBe(1);
      expect(failed.err.trim()).toBe(
        `taube: Invalid adapter registration for ${manifest.id}.`,
      );
      await invoke("install", manifest.id, "binary");
      expect(await registration(manifest.id)).toMatchObject({
        manifest,
        installation: { args: ["catalog"], version: manifest.version },
      });

      await writeFile(receipt, broken);
      await index(manifest);
      await invoke("adapters", "add", manifest.id);
      expect(await readFile(receipt, "utf8")).toBe(broken);
    } finally {
      server.stop(true);
    }
  },
  scaled(60000),
);

needsLoopback(
  "binary install streams only the named regular file and preserves a good installation on failure",
  async () => {
    const source = join(dir, "opencode");
    await writeFile(
      source,
      `#!${process.execPath}\nimport ${JSON.stringify(peer)};\n`,
    );
    let bytes = execFileSync("tar", ["czf", "-", "opencode"], { cwd: dir });
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response(bytes),
    });
    try {
      const binary = {
        cmd: "./opencode",
        archive: new URL("tool.tar.gz", server.url).href,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        args: ["catalog"],
      };
      const entry = {
        ...fixture,
        id: "opencode",
        distribution: { binary: { [platformKey()]: binary } },
      };
      await index(entry);
      await invoke("install", "opencode", "binary");
      expect(
        (await invoke("surfaces", "opencode", "--models")).targets[0].modelIds,
      ).toEqual(["fixture/v1"]);
      const result = await invoke(
        "dispatch",
        "opencode",
        "--prompt",
        "binary dispatch",
        "--output",
        "json",
      );
      expect(result.text).toBe("binary dispatch");
      const resumed = await invoke(
        "sessions",
        "resume",
        result.sessionId,
        "--prompt",
        "binary resume",
        "--output",
        "json",
      );
      expect(resumed.acpSessionId).toBe(result.acpSessionId);
      await index();
      expect(
        (await surfaces()).targets.find((t) => t.id === entry.id)?.launcher
          .source,
      ).toBe("registry-install");
      const active = (await registration(entry.id))?.installation;
      binary.sha256 = "0".repeat(64);
      await expect(install(entry, "binary")).rejects.toThrow(
        "SHA-256 mismatch",
      );
      binary.cmd = "../outside";
      await expect(install(entry, "binary")).rejects.toThrow(
        "Invalid binary cmd",
      );
      binary.cmd = "./link";
      await symlink("../outside", join(dir, "link"));
      bytes = execFileSync("tar", ["czf", "-", "link"], { cwd: dir });
      binary.sha256 = createHash("sha256").update(bytes).digest("hex");
      await expect(install(entry, "binary")).rejects.toThrow(
        "expected regular file",
      );
      expect((await registration(entry.id))?.installation).toEqual(active);
      expect(await readdir(dir)).not.toContain("outside");
    } finally {
      server.stop(true);
    }
  },
  scaled(60000),
);

needsLoopback(
  "ZIP install ignores sibling paths, rejects a linked command and accepts a raw executable",
  async () => {
    const makeZip = (linked: boolean) =>
      execFileSync("python3", [
        "-I",
        "-c",
        `
import io, stat, sys, zipfile
buf = io.BytesIO()
with zipfile.ZipFile(buf,"w") as archive:
    archive.writestr("../escaped", "ignored")
    entry = zipfile.ZipInfo("folder/tool")
    entry.external_attr = (stat.S_IFLNK if sys.argv[1] == "link" else stat.S_IFREG) << 16
    archive.writestr(entry, "fixture")
sys.stdout.buffer.write(buf.getvalue())
`,
        linked ? "link" : "file",
      ]);
    let body: Buffer<ArrayBufferLike> = makeZip(false);
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response(new Uint8Array(body)),
    });
    try {
      const dist = {
        cmd: "./folder/tool",
        archive: new URL("tool.zip", server.url).href,
      };
      const entry = {
        ...fixture,
        distribution: { binary: { [platformKey()]: dist } },
      };
      await install(entry, "binary");
      const receipt = (await registration(entry.id))?.installation;
      if (!receipt) throw new Error("Missing installation");
      expect(await readFile(receipt.command, "utf8")).toBe("fixture");
      body = makeZip(true);
      await expect(install(entry, "binary")).rejects.toThrow(
        "expected regular file",
      );
      body = Buffer.from("raw fixture");
      dist.archive = new URL("tool", server.url).href;
      await install(entry, "binary");
      const raw = (await registration(entry.id))?.installation;
      if (!raw) throw new Error("Missing raw installation");
      expect(await readFile(raw.command, "utf8")).toBe("raw fixture");
    } finally {
      server.stop(true);
    }
  },
  scaled(15000),
);

test("bundled aliases are unique and distinct from every registry ID", () => {
  const ids = new Set(snapshot.agents.map(({ id }) => id));
  const aliases = new Set<string>();
  for (const { id, "x-taube": fields } of overlay) {
    expect(ids.has(id)).toBe(true);
    for (const alias of fields.aliases ?? []) {
      expect(ids.has(alias)).toBe(false);
      expect(aliases.has(alias)).toBe(false);
      aliases.add(alias);
    }
  }
});

async function userOverlay(...entries: unknown[]) {
  await writeFile(join(dir, "registry.json"), JSON.stringify(entries));
}

test("the empty catalog falls back to supported agents without Agoragentic", async () => {
  const agents = await withSnapshot([]);
  expect(agents).toContainEqual(snapshotEntry("pi-acp"));
  expect(agents.map(({ id }) => id)).not.toContain("agoragentic-acp");
});

test("a successful catalog takes precedence and does not restore Agoragentic", async () => {
  const incoming = { ...fixture, id: "pi-acp" };
  const agents = await withSnapshot([incoming]);
  expect(agents.filter(({ id }) => id === incoming.id)).toEqual([incoming]);
  expect(agents).toContainEqual(snapshotEntry("codex-acp"));
  expect(agents.map(({ id }) => id)).not.toContain("agoragentic-acp");
});

test("the bundled npm bins omit the retired Agoragentic relay", () => {
  expect(Object.hasOwn(npmBins, "agoragentic-mcp@1.3.0")).toBe(false);
});

test("a user overlay can explicitly provide the retired registry ID", async () => {
  await index(fixture);
  const explicit = { ...fixture, id: "agoragentic-acp" };
  await userOverlay(explicit);
  expect((await findTarget(explicit.id))?.manifest).toMatchObject(explicit);
});

test("requires.commands rejects empty, duplicate and unsafe command lists", async () => {
  const invalid = [
    null,
    "pi",
    [],
    [42],
    [""],
    ["pi", "pi"],
    ["/usr/bin/pi"],
    ["sub\\pi"],
    ["C:pi"],
    ["pi --acp"],
    ["pi;echo"],
    ["$(pi)"],
    ["pi\n"],
  ];
  const entries = invalid.map((_, i) => ({ ...fixture, id: `invalid-${i}` }));
  await index(...entries);
  await userOverlay(
    ...entries.map(({ id }, i) => ({
      id,
      "x-taube": { requires: { commands: invalid[i] } },
    })),
  );
  const { errors } = await registryIndex();
  expect([...errors.keys()]).toEqual(entries.map(({ id }) => id));
});

async function commandStub(path: string) {
  await writeFile(
    path,
    `#!/bin/sh\necho launched > "${join(dir, "unexpected-launch")}"\nexit 0\n`,
    { mode: 0o755 },
  );
}

function snapshotEntry(id: string) {
  const entry = snapshot.agents.find((entry) => entry.id === id);
  if (!entry) throw new Error(`Missing ${id} in the registry snapshot`);
  return entry;
}

test.skipIf(process.platform === "win32")(
  "discovers pi as a prerequisite and dispatches the pinned pi-acp bridge with PI_ACP_PI_COMMAND",
  async () => {
    const pi = snapshotEntry("pi-acp");
    await index(pi);
    const piCommand = join(dir, "pi");
    await commandStub(piCommand);
    const envLog = join(dir, "bridge-pi-command");
    const npmCalls = await stubNpm(
      `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(envLog)}, process.env.PI_ACP_PI_COMMAND ?? "");`,
    );
    const original = process.env.PI_ACP_PI_COMMAND;
    delete process.env.PI_ACP_PI_COMMAND;
    try {
      for (const flags of [[], ["--full"]]) {
        expect((await invoke("surfaces", ...flags)).targets).toMatchObject([
          {
            id: "pi-acp",
            detectedFrom: { command: "pi", verified: false },
            launcher: {
              command: "pi-acp",
              onPath: false,
              source: "npx",
            },
            available: true,
            availability: "npx",
          },
        ]);
      }
      expect((await invoke("host-info", "--json")).status.adapters).toEqual([
        {
          id: "pi-acp",
          available: true,
          availability: "npx",
          launcherSource: "npx",
          installedOnlyEligible: false,
          authenticated: null,
          authState: "unknown",
          checkedAt: null,
          method: null,
          checkStatus: "never_checked",
        },
      ]);
      const target = await findTarget("pi-acp");
      if (!target) throw new Error("Missing pi-acp");
      expect(target.detected).toBeUndefined();
      expect(await readdir(dir)).not.toContain("npm-calls");
      const result = await invoke(
        "dispatch",
        "pi-acp",
        "--prompt",
        "pinned bridge",
        "--output",
        "json",
      );
      expect(result.text).toBe("pinned bridge");
      expect(await npmCalls()).toEqual([pinnedPackage(pi, "npx").spec]);
      expect(await readFile(envLog, "utf8")).toBe(piCommand);
      expect(await readdir(dir)).not.toContain("unexpected-launch");
    } finally {
      if (original !== undefined) process.env.PI_ACP_PI_COMMAND = original;
    }
  },
  scaled(15_000),
);

test.skipIf(process.platform === "win32")(
  "pi-acp bridge on PATH wins and pi-acp is absent with neither executable",
  async () => {
    await index(snapshotEntry("pi-acp"));
    process.env.PATH = dir;
    expect((await invoke("surfaces")).targets).toEqual([]);
    await commandStub(join(dir, "pi"));
    await commandStub(join(dir, "pi-acp"));
    const {
      targets: [target],
    } = await invoke("surfaces");
    expect(target).toMatchObject({
      id: "pi-acp",
      availability: "installed",
      launcher: { command: "pi-acp", onPath: true, source: "path" },
    });
    expect(target.detectedFrom).toBeUndefined();
    expect((await findTarget("pi-acp"))?.detected?.command).toBe(
      join(dir, "pi-acp"),
    );
    expect(await readdir(dir)).not.toContain("unexpected-launch");
  },
);

test.skipIf(process.platform === "win32")(
  "top-level requires.commands takes precedence over the overlay",
  async () => {
    const entry = { ...fixture, requires: { commands: ["primary-cli"] } };
    await index(entry);
    await userOverlay({
      id: entry.id,
      "x-taube": { requires: { commands: ["overlay-cli"] } },
    });
    process.env.PATH = dir;
    await commandStub(join(dir, "overlay-cli"));
    expect((await surfaces()).targets).toEqual([]);
    await commandStub(join(dir, "primary-cli"));
    expect((await surfaces()).targets[0]).toMatchObject({
      id: entry.id,
      detectedFrom: { command: "primary-cli", verified: false },
    });
    expect(await readdir(dir)).not.toContain("unexpected-launch");
  },
);

function hostBridge(id: string, command: string, args: string[] = []) {
  return {
    ...snapshotEntry(id),
    distribution: {
      binary: {
        [platformKey()]: {
          archive: "https://example.com/bridge",
          cmd: command,
          args,
        },
      },
    },
  };
}

test.skipIf(process.platform === "win32")(
  "lists amp-acp with a binary install hint when only amp is present",
  async () => {
    await index(hostBridge("amp-acp", "amp-acp"));
    process.env.PATH = dir;
    await commandStub(join(dir, "amp"));
    for (const flags of [[], ["--full"]]) {
      expect((await invoke("surfaces", ...flags)).targets).toMatchObject([
        {
          id: "amp-acp",
          launcher: {
            command: "amp-acp",
            source: "unavailable",
            onPath: false,
          },
          availability: "install-required",
          detectedFrom: {
            command: "amp",
            verified: false,
            installHint: "taube install amp-acp binary",
          },
        },
      ]);
    }
    const result = await runCli("dispatch", "amp-acp", "--prompt", "hello");
    expect(result.status).toBe(1);
    expect(result.err).toContain("Run taube install amp-acp binary");
    expect(await readdir(dir)).not.toContain("unexpected-launch");
  },
);

test.skipIf(process.platform === "win32")(
  "npm ownership outranks an exact executable ID and dispatches kimi-code",
  async () => {
    const kimiCode = snapshotEntry("kimi-code");
    const legacy = hostBridge("kimi", "kimi", ["acp"]);
    await index(legacy, kimiCode);
    const pkg = join(dir, "lib", "node_modules", "@moonshot-ai", "kimi-code");
    const bin = join(dir, "bin");
    await mkdir(pkg, { recursive: true });
    await mkdir(bin);
    process.env.PATH = bin;
    await writeFile(
      join(pkg, "package.json"),
      JSON.stringify({
        name: "@moonshot-ai/kimi-code",
        version: kimiCode.version,
        bin: { kimi: "entry" },
      }),
    );
    const executable = join(pkg, "entry");
    await commandStub(executable);
    await symlink(executable, join(bin, "kimi"));
    const expectOwner = async () => {
      expect((await invoke("surfaces")).targets).toMatchObject([
        {
          id: "kimi-code",
          installedVersion: kimiCode.version,
          launcher: { command: "kimi", source: "path", verified: true },
        },
      ]);
      expect(await readdir(dir)).not.toContain("unexpected-launch");
    };
    await expectOwner();
    await writeFile(
      executable,
      `#!${process.execPath}\nimport ${JSON.stringify(peer)};\n`,
    );
    const result = await invoke(
      "dispatch",
      "kimi-code",
      "--prompt",
      "owned executable",
      "--output",
      "json",
    );
    expect(result.text).toBe("owned executable");

    // Keep both entries in automatic discovery to test ranking independently.
    await userOverlay({ id: "kimi", "x-taube": { retired: false } });
    await expectOwner();
    expect((await findTarget("kimi"))?.blockedPath).toBe(true);
  },
  scaled(15_000),
);

test.skipIf(process.platform === "win32")(
  "retired Kimi and OpenCode IDs skip PATH claims but keep dispatch, receipts and recorded launchers",
  async () => {
    await index(
      hostBridge("kimi", "kimi", ["acp"]),
      snapshotEntry("kimi-code"),
      hostBridge("opencode", "opencode", ["acp"]),
      hostBridge("opencode-v2", "opencode", ["acp"]),
    );
    process.env.PATH = dir;
    for (const command of ["kimi", "opencode"])
      await commandStub(join(dir, command));
    const { agents } = await registryIndex();
    for (const id of ["kimi", "opencode-v2"])
      expect(agents.get(id)?.["x-taube"]).toHaveProperty("retired", true);
    expect((await surfaces()).targets.map(({ id }) => id)).toEqual([
      "kimi-code",
      "opencode",
    ]);
    expect(await readdir(dir)).not.toContain("unexpected-launch");
    for (const command of ["kimi", "opencode"])
      await writeFile(
        join(dir, command),
        `#!${process.execPath}\nimport ${JSON.stringify(peer)};\n`,
      );
    for (const id of ["kimi", "opencode-v2"]) {
      const result = await invoke(
        "dispatch",
        id,
        "--prompt",
        "legacy PATH",
        "--output",
        "json",
      );
      expect(result.text).toBe("legacy PATH");
      const active = join(dir, "adapters", id);
      await mkdir(active, { recursive: true });
      await writeFile(
        join(active, "active.json"),
        JSON.stringify({
          command: process.execPath,
          args: [peer],
          env: {},
          version: "1.2.3",
        }),
      );
      const receipt = (await surfaces()).targets.find(
        (target) => target.id === id,
      );
      expect(receipt?.launcher.source).toBe("registry-install");
      const resumed = await invoke(
        "sessions",
        "resume",
        result.sessionId,
        "--prompt",
        "legacy recorded",
        "--output",
        "json",
      );
      expect(resumed.text).toContain("legacy recorded");
      expect(
        (await listSessions()).find((record) => record.id === resumed.sessionId)
          ?.launcher?.source,
      ).toBe("path");
    }
  },
  scaled(20_000),
);

test("user patches override nested registry and bundled fields while retaining other metadata", async () => {
  const official = {
    ...fixture,
    id: "codex-acp",
    distribution: {
      npx: {
        package: "example-acp@1.2.3",
        args: ["original"],
        env: { KEEP: "yes" },
      },
    },
  };
  await index(
    { ...official, "x-taube": { argv: ["external-argv"] } } as Manifest,
    { ...fixture, id: "github-copilot-cli" },
  );
  await userOverlay({
    id: official.id,
    version: "2.0.0",
    distribution: { npx: { package: "example-acp@2.0.0", args: ["override"] } },
    "x-taube": { aliases: ["code"], profiles: ["custom", "codex"] },
  });
  const result = await registryIndex();
  expect(canonical("code", result.aliases)).toBe("codex-acp");
  expect(result.aliases.get("codex")).toBe("codex-acp");
  expect(await findTarget("codex")).toMatchObject({ registryId: "codex-acp" });
  expect((await findTarget("copilot"))?.id).toBe("github-copilot-cli");
  expect((await findTarget("code"))?.manifest).toEqual({
    ...official,
    version: "2.0.0",
    distribution: {
      npx: {
        package: "example-acp@2.0.0",
        args: ["override"],
        env: { KEEP: "yes" },
      },
    },
    "x-taube": {
      aliases: ["code"],
      profiles: ["custom", "codex"],
      envFromPath: { CODEX_PATH: "codex" },
    },
  });
  expect(result.agents.has("claude-acp")).toBe(false);
});

test("user argv takes precedence over worktree profiles and config IDs can shadow aliases", async () => {
  await index(
    { ...fixture, id: "github-copilot-cli" },
    { ...fixture, id: "factory-droid" },
  );
  const argv = [process.execPath, "overlay"];
  await userOverlay({
    ...fixture,
    id: "private-acp",
    license_url: "https://example.com/license",
    "x-taube": { aliases: ["local-copilot"], argv },
  });
  const config = {
    agents: {
      copilot: { argv: [process.execPath, "legacy"] },
      droid: { argv: [process.execPath, "legacy"] },
    },
  };
  const path = join(dir, "config.json");
  await writeFile(path, JSON.stringify(config));
  await writeFile(
    join(dir, ".acpxrc.json"),
    JSON.stringify({
      agents: { "private-acp": { argv: [process.execPath, "worktree"] } },
    }),
  );
  for (const id of ["private-acp", "local-copilot"]) {
    const target = await findTarget(id);
    expect(target).toMatchObject({ id: "private-acp", argv });
    if (!target) throw new Error("Missing user overlay target");
    expect(await resolveAdapter(target, dir)).toMatchObject({
      source: "user-config",
      args: ["overlay"],
    });
  }
  expect(await findTarget("droid")).toMatchObject(config.agents.droid);
  expect(await findTarget("copilot")).toMatchObject(config.agents.copilot);
  expect((await findTarget("github-copilot-cli"))?.id).toBe(
    "github-copilot-cli",
  );
  expect(
    (await surfaces({ full: true })).targets.find(
      ({ id }) => id === "private-acp",
    )?.registry?.id,
  ).toBe("private-acp");
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual(config);
});

test.skipIf(process.platform === "win32")(
  "envFromPath follows the resolved registry entry and preserves a set variable",
  async () => {
    const executable = join(dir, "fixture-tool");
    const variable = "TAUBE_FIXTURE_TOOL_PATH";
    const original = process.env[variable];
    process.env.PATH = dir;
    delete process.env[variable];
    try {
      await userOverlay({
        id: fixture.id,
        "x-taube": {
          aliases: ["tool-alias"],
          envFromPath: { [variable]: "fixture-tool" },
        },
      });
      await writeFile(
        join(dir, ".acpxrc.json"),
        JSON.stringify({
          agents: { [fixture.id]: { argv: [process.execPath] } },
        }),
      );
      const target = await findTarget("tool-alias");
      if (!target) throw new Error("Missing registry target");
      expect((await resolveAdapter(target, dir)).env[variable]).toBeUndefined();
      await writeFile(executable, "", { mode: 0o755 });
      expect((await resolveAdapter(target, dir)).env[variable]).toBe(
        executable,
      );
      process.env[variable] = "";
      expect((await resolveAdapter(target, dir)).env[variable]).toBe("");
    } finally {
      if (original === undefined) delete process.env[variable];
      else process.env[variable] = original;
    }
  },
);

test("malformed overlay entries are isolated and unreadable files produce a listing warning", async () => {
  await userOverlay(
    { id: fixture.id, distribution: { npx: { args: "not-an-array" } } },
    { id: "partial-without-base", "x-taube": { aliases: ["missing"] } },
    { ...fixture, id: "invalid-full", "x-taube": { argv: ["./relative"] } },
    { id: "../private" },
    {
      ...fixture,
      id: "invalid-path",
      license_url: "https://example.com/license",
      "x-taube": { paths: ["relative"] },
    },
    {
      ...fixture,
      id: "healthy",
      license_url: "https://example.com/license",
      "x-taube": { argv: [process.execPath] },
    },
  );
  const list = await surfaces();
  expect(list.registryWarning).toContain("position 4");
  for (const id of [
    fixture.id,
    "partial-without-base",
    "invalid-full",
    "invalid-path",
  ]) {
    expect(list.targets.find((target) => target.id === id)).toMatchObject({
      launcher: { source: "unavailable" },
      configError: `Invalid registry overlay entry for ${id}.`,
    });
  }
  expect(list.targets.find(({ id }) => id === "healthy")?.launcher.source).toBe(
    "user-config",
  );
  expect(await findTarget("missing")).toBeUndefined();
  await writeFile(join(dir, "registry.json"), '{"private contents":');
  const malformed = await surfaces();
  expect(malformed.registryWarning).toContain(
    "Could not read registry overlay",
  );
  expect(malformed.registryWarning).not.toContain("private contents");
  expect(malformed.targets).toEqual([]);
});

test("launcher profiles use the typed ID, then overlay order, then registry ID", async () => {
  await index({ ...fixture, id: "codex-acp" });
  await userOverlay({
    id: "codex-acp",
    "x-taube": { aliases: ["code"], profiles: ["first", "second"] },
  });
  const agents = Object.fromEntries(
    ["code", "first", "second", "codex-acp"].map((id) => [
      id,
      { argv: [process.execPath, id] },
    ]),
  );
  const path = join(dir, ".acpxrc.json");
  const target = await findTarget("code");
  if (!target) throw new Error("Missing target");
  for (const id of ["code", "first", "second", "codex-acp"]) {
    await writeFile(path, JSON.stringify({ agents }));
    expect((await resolveAdapter(target, dir)).args).toEqual([id]);
    const exact = await findTarget("codex-acp");
    if (!exact) throw new Error("Missing exact target");
    expect((await resolveAdapter(exact, dir)).args).toEqual(["codex-acp"]);
    delete agents[id];
  }
});

test("auth cache falls back to the registry ID and prefers the legacy record ID", async () => {
  await index({ ...fixture, id: "codex-acp" });
  const auth = join(dir, "auth");
  await mkdir(auth);
  const registry = { authenticated: true, checkedAt: "2026-01-01T00:00:00Z" };
  const alias = { authenticated: false, checkedAt: "2026-01-02T00:00:00Z" };
  const surface = async () =>
    (await surfaces()).targets.find(({ id }) => id === "codex");
  await writeFile(join(auth, "codex-acp.json"), JSON.stringify(registry));
  expect(await surface()).toMatchObject(registry);
  await writeFile(join(auth, "codex.json"), JSON.stringify(alias));
  expect(await surface()).toMatchObject(alias);
});

test("unknown targets suggest matching distribution names and reject invalid IDs", async () => {
  await index({
    ...fixture,
    distribution: { npx: { package: "@fixture/launcher@1.2.3" } },
  });
  await expect(findTarget("launcher", { required: true })).rejects.toThrow(
    "launcher → example-acp",
  );
  await index({
    ...fixture,
    id: "github-copilot-cli",
    distribution: {
      npx: { package: "@github/copilot@1.2.3" },
    },
  });
  await userOverlay({
    id: "github-copilot-cli",
    "x-taube": { aliases: ["gh-agent"] },
  });
  await expect(findTarget("copilot", { required: true })).rejects.toThrow(
    "copilot → github-copilot-cli",
  );
  await expect(findTarget("../launcher", { required: true })).rejects.toThrow(
    "Invalid target ID",
  );
});

test(
  "follow-ups compare old record spellings canonically and lock using the source spelling",
  async () => {
    await index({ ...fixture, id: "codex-acp" });
    await writeFile(
      join(dir, ".acpxrc.json"),
      JSON.stringify({
        agents: { codex: { argv: [node, peer, "unique"] } },
      }),
    );
    const followUp = (prompt: string, id = "codex-acp") =>
      invoke(
        "dispatch",
        id,
        "--alias",
        "migration",
        "--prompt",
        prompt,
        "--output",
        "json",
      );
    const initial = await followUp("initial", "codex");
    async function oldRecord(id: string, target: string) {
      const record = (await listSessions()).find(
        (session) => session.id === id,
      );
      if (!record) throw new Error("Missing session record");
      const { targetId, ...session } = record;
      expect(targetId).toBe("codex-acp");
      await writeFile(
        sessionRecordPath(record),
        JSON.stringify({ session: { ...session, target } }),
      );
    }
    await oldRecord(initial.sessionId, "codex");
    const second = await followUp("second");
    expect(second).toMatchObject({
      resumedFromSessionId: initial.sessionId,
      target: "codex",
    });
    await oldRecord(second.sessionId, "codex-acp");
    const third = await followUp("third", "codex");
    expect(third).toMatchObject({
      resumedFromSessionId: second.sessionId,
      target: "codex",
    });
    const key = createHash("sha256")
      .update(JSON.stringify(["codex-acp", initial.acpSessionId]))
      .digest("hex");
    expect(await readdir(join(dir, "resume-locks"))).toContain(key);
  },
  scaled(20000),
);

test("overlay IDs cannot shadow bundled or user aliases in either entry order", async () => {
  await index({ ...fixture, id: "github-copilot-cli" });
  const entry = { ...fixture, license_url: "https://example.com/license" };
  const entries = [
    { ...entry, id: "aa", "x-taube": { aliases: ["bb"] } },
    { ...entry, id: "bb" },
    { ...entry, id: "copilot" },
  ];
  for (const ordered of [entries, [...entries].reverse()]) {
    await userOverlay(...ordered);
    const result = await registryIndex();
    expect([...result.errors.keys()].sort()).toEqual(["bb", "copilot"]);
    expect((await findTarget("bb"))?.registryId).toBe("aa");
    expect((await findTarget("copilot"))?.registryId).toBe(
      "github-copilot-cli",
    );
  }
});

test.skipIf(process.platform === "win32")(
  "listing and dispatch share cached npm bin maps without fetching on a miss",
  async () => {
    const entry = {
      ...fixture,
      distribution: {
        npx: {
          package: "@fixture/different@1.2.3",
          args: ["--acp", "$literal"],
        },
      },
    };
    await index(entry);
    process.env.PATH = dir;
    delete process.env.TAUBE_OFFLINE;
    const command = join(dir, "published-bin");
    await writeFile(command, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const fetch = spyOn(globalThis, "fetch").mockRejectedValue(
      new Error("unexpected request"),
    );
    try {
      expect((await findTarget(entry.id))?.detected).toBeUndefined();
      expect((await surfaces()).targets).toEqual([]);
      expect(fetch).not.toHaveBeenCalled();
      const path = join(dir, "cache", "npm-bins.json");
      await mkdir(join(dir, "cache"));
      await writeFile(
        path,
        JSON.stringify({
          "@fixture/different@1.2.3": {
            "published-bin": "entry",
            "other-name": "entry",
          },
        }),
      );
      expect(
        (await surfaces()).targets.find(({ id }) => id === entry.id),
      ).toMatchObject({
        availability: "installed",
        registryVersion: entry.version,
        installedOnlyEligible: false,
        launcher: {
          command: "published-bin",
          onPath: true,
          source: "path",
          verified: false,
        },
      });
      expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
        "@fixture/different@1.2.3": {
          "published-bin": "entry",
          "other-name": "entry",
        },
      });
      await utimes(path, 1, 1);
      const target = await findTarget(entry.id, { required: true });
      if (!target) throw new Error("Missing npm target");
      expect(await resolveAdapter(target, dir)).toMatchObject({
        source: "path",
        command,
        args: ["--acp", "$literal"],
        verified: false,
      });
      const rejected = await tracedDispatch([
        "dispatch",
        entry.id,
        ...installedFlag,
      ]);
      expect(rejected.calls).toEqual(["loaded"]);
      expect(rejected.result.failure.code).toBe("target_not_installed");
      const root = join(dir, "lib", "node_modules", "@fixture", "different");
      const bin = join(dir, "bin");
      await mkdir(root, { recursive: true });
      await mkdir(bin);
      await writeFile(
        join(root, "package.json"),
        JSON.stringify({
          name: "@fixture/different",
          version: "1.0.0",
          bin: { "published-bin": "entry" },
        }),
      );
      await writeFile(join(root, "entry"), "#!/bin/sh\nexit 1\n", {
        mode: 0o755,
      });
      await symlink(join(root, "entry"), join(bin, "published-bin"));
      process.env.PATH = bin;
      expect((await findTarget(entry.id))?.detected).toMatchObject({
        command: join(bin, "published-bin"),
        installedVersion: "1.0.0",
        verified: true,
      });
      await surfaces();
      await index({
        ...entry,
        version: "1.2.4",
        distribution: {
          npx: {
            ...entry.distribution.npx,
            package: "@fixture/different@1.2.4",
          },
        },
      });
      // With no exact map, verification uses the installed package's own bin.
      await writeFile(
        join(root, "package.json"),
        JSON.stringify({
          name: "@fixture/different",
          version: "1.0.0",
          bin: { "installed-bin": "entry" },
        }),
      );
      await symlink(join(root, "entry"), join(bin, "installed-bin"));
      expect((await findTarget(entry.id))?.detected).toMatchObject({
        command: join(bin, "installed-bin"),
        installedVersion: "1.0.0",
        verified: true,
      });
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
    }
  },
);

test.skipIf(process.platform === "win32")(
  "finds Grok and other user-directory launchers off PATH without executing them",
  async () => {
    const grok = snapshot.agents.find(({ id }) => id === "grok-build");
    if (!grok) throw new Error("Missing Grok snapshot");
    const binary = (id: string) => ({
      ...fixture,
      id,
      distribution: {
        binary: { [platformKey()]: { cmd: id, args: ["acp"] } },
      },
    });
    const commands = [
      ["grok", ".grok/bin/grok"],
      ["local-tool", ".local/bin/local-tool"],
      ["tilde-tool", "my-tools/tilde"],
      ["absolute-tool", "my-tools/absolute"],
    ];
    await index(
      {
        ...grok,
        version: "1.0.104",
        distribution: {
          npx: {
            ...grok.distribution.npx,
            package: "@xai-official/grok@1.0.104",
          },
        },
      },
      ...commands.slice(1).map(([id]) => binary(id)),
    );
    await mkdir(join(dir, "cache"));
    await writeFile(
      join(dir, "cache", "npm-bins.json"),
      JSON.stringify({ "@xai-official/grok@1.0.99": { "old-grok": "entry" } }),
    );
    await userOverlay(
      { id: "tilde-tool", "x-taube": { paths: ["~/my-tools/tilde"] } },
      {
        id: "absolute-tool",
        "x-taube": { paths: [join(dir, "my-tools/absolute")] },
      },
    );
    await mkdir(join(dir, ".grok", "bin"), { recursive: true });
    await mkdir(join(dir, ".local", "bin"), { recursive: true });
    await mkdir(join(dir, "my-tools"));
    for (const [, path] of commands)
      await writeFile(
        join(dir, path),
        "#!/bin/sh\necho launched > unexpected\n",
        { mode: 0o755 },
      );
    process.env.PATH = dir;
    const local = (await surfaces()).targets;
    for (const [id, path] of commands) {
      expect(local.find((target) => target.id === id)).toMatchObject({
        availability: "installed",
        launcher: {
          command: join(dir, path),
          source: "path",
          onPath: false,
          verified: false,
        },
      });
      const target = await findTarget(id, { required: true });
      if (!target) throw new Error(`Missing ${id}`);
      expect(await resolveAdapter(target, dir)).toMatchObject({
        command: join(dir, path),
        args: id === "grok" ? ["agent", "stdio"] : ["acp"],
        verified: false,
      });
    }
    const grokTarget = await findTarget("grok");
    if (!grokTarget) throw new Error("Missing Grok target");
    const error = new PathInitializationError(
      await resolveAdapter(grokTarget, dir),
      grokTarget,
      new Error("Connection closed"),
    );
    expect(error.message).toContain(
      "Connection closed. Configure agents.grok.argv",
    );
    expect(error.message).not.toContain("x-taube.argv");
    await writeFile(join(dir, "grok"), "", { mode: 0o755 });
    expect((await findTarget("grok"))?.detected).toMatchObject({
      command: join(dir, "grok"),
      args: ["agent", "stdio"],
      onPath: true,
      verified: false,
    });
    expect(await readdir(dir)).not.toContain("unexpected");
  },
);

test.skipIf(process.platform === "win32")(
  "reports runner and missing variant availability without starting a runner",
  async () => {
    const python = {
      ...fixture,
      id: "python",
      distribution: { uvx: { package: "python-fixture==1.2.3" } },
    };
    const binary = (id: string, platform: string) => ({
      ...fixture,
      id,
      distribution: { binary: { [platform]: { cmd: id, args: ["acp"] } } },
    });
    const entries = [
      fixture,
      python,
      binary("supported", platformKey()),
      binary(
        "foreign",
        platformKey() === "darwin-aarch64" ? "linux-x86_64" : "darwin-aarch64",
      ),
    ];
    await index(...entries);
    for (const entry of entries) await registerLegacy(entry);
    for (const runner of ["npm", "uvx"])
      await writeFile(
        join(dir, runner),
        "#!/bin/sh\necho launched > unexpected\n",
        { mode: 0o755 },
      );
    process.env.PATH = dir;
    const local = (await surfaces()).targets;
    for (const [i, status] of [
      "npx",
      "uvx",
      "install-required",
      "install-required",
    ].entries())
      expect(local.find(({ id }) => id === entries[i].id)).toMatchObject({
        availability: status,
        registryVersion: fixture.version,
        launcher: {
          source: status === "install-required" ? "unavailable" : status,
        },
        available: status !== "install-required",
      });
    expect(local.find(({ id }) => id === "foreign")).toMatchObject({
      launchError: expect.stringContaining(
        `No binary distribution for foreign on ${platformKey()}`,
      ),
    });
    await rm(join(dir, "uvx"));
    expect(
      (await surfaces()).targets.find(({ id }) => id === python.id)
        ?.availability,
    ).toBe("install-required");
    expect(await readdir(dir)).not.toContain("unexpected");
  },
);

test.skipIf(process.platform === "win32")(
  "uvx launches the console tool with the normalized requirement and literal arguments",
  async () => {
    const launches = join(dir, "uvx-argv");
    const python = {
      ...fixture,
      id: "python",
      distribution: {
        binary: { foreign: { cmd: "unusable" } },
        npx: { package: "example-acp@1.2.3" },
        uvx: {
          package: "python-fixture@1.2.3",
          args: ["--stdio", "two words", "$literal"],
        },
      },
    };
    await index(python);
    await registerLegacy(python);
    process.env.PATH = dir;
    const missing = await runCli("dispatch", python.id, "--prompt", "hello");
    expect(missing.status).toBe(1);
    expect(missing.err).toContain("Install uv (including uvx on PATH)");
    await writeFile(
      join(dir, "uvx"),
      `#!${process.execPath}
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(launches)}, JSON.stringify(process.argv.slice(2)));
await import(${JSON.stringify(peer)});
`,
      { mode: 0o755 },
    );
    expect((await invoke("host-info")).status.adapters).toContainEqual({
      id: python.id,
      available: true,
      availability: "uvx",
      launcherSource: "uvx",
      installedOnlyEligible: false,
      authenticated: null,
      authState: "unknown",
      checkedAt: null,
      method: null,
      checkStatus: "never_checked",
    });
    expect((await invoke("surfaces")).targets[0]).toMatchObject({
      available: true,
      availability: "uvx",
      launcher: { source: "uvx" },
    });
    expect(await readdir(dir)).not.toContain("uvx-argv");
    expect(
      await invoke(
        "dispatch",
        python.id,
        "--prompt",
        "hello",
        "--output",
        "json",
      ),
    ).toMatchObject({ text: "hello" });
    expect(JSON.parse(await readFile(launches, "utf8"))).toEqual([
      "--from",
      "python-fixture==1.2.3",
      "python-fixture",
      "--stdio",
      "two words",
      "$literal",
    ]);
  },
  scaled(60_000),
);

test.skipIf(process.platform === "win32")(
  "a rejected reserved overlay reports its error on the working Codex surface",
  async () => {
    const codex = {
      ...fixture,
      id: "codex-acp",
      distribution: {
        binary: { [platformKey()]: { cmd: "codex-acp", args: ["catalog"] } },
      },
    };
    await index(codex);
    await userOverlay({ id: "codex", "x-taube": { argv: ["invalid"] } });
    process.env.PATH = dir;
    await writeFile(
      join(dir, "codex-acp"),
      `#!${process.execPath}\nimport ${JSON.stringify(peer)};\n`,
      { mode: 0o755 },
    );
    const listed = (await invoke("surfaces")).targets.filter(
      ({ id }: { id: string }) => id === "codex",
    );
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      overlayError: "Invalid registry overlay entry for codex.",
      availability: "installed",
      launcher: { source: "path", command: "codex-acp" },
    });
    expect(listed[0].configError).toBeUndefined();
    const result = await invoke(
      "dispatch",
      "codex",
      "--prompt",
      "overlay regression",
      "--output",
      "json",
    );
    expect(result.text).toBe("overlay regression");
  },
  scaled(15000),
);

test.skipIf(process.platform === "win32")(
  "reports the failing PATH candidate and argv overrides without trying the pinned fallback",
  async () => {
    await index({
      ...fixture,
      id: "codex-acp",
      distribution: {
        binary: { [platformKey()]: { cmd: "codex-acp" } },
      },
    });
    process.env.PATH = dir;
    const command = join(dir, "codex-acp");
    await writeFile(command, "#!/bin/sh\nexit 17\n", { mode: 0o755 });
    await writeFile(join(dir, "npx"), "#!/bin/sh\necho launched > fallback\n", {
      mode: 0o755,
    });
    const result = await runCli("dispatch", "codex", "--prompt", "initialize");
    expect(result.status).toBe(1);
    expect(result.err).toContain(`ACP initialize failed for ${command}`);
    expect(result.err).toContain("agents.codex.argv in .acpxrc.json");
    expect(result.err).toContain("x-taube.argv");
    const model = await invoke("surfaces", "codex", "--models");
    expect(model.targets[0].modelError).toBe(
      "The adapter exited with status 17 before it opened an ACP session.",
    );
    expect(model.targets[0].modelError).not.toContain(dir);
    const auth = await runCli("auth", "check", "codex");
    expect(auth.err).toContain(`ACP initialize failed for ${command}`);
    expect(await readdir(dir)).not.toContain("fallback");
  },
  scaled(30000),
);

test.skipIf(process.platform === "win32").each([
  {
    stage: "SIGKILL before initialize",
    launcher: "#!/bin/sh\nkill -KILL $$\n",
    status: "failed",
    exitCode: 1,
    failure: { code: "adapter_exited", signal: "SIGKILL" },
  },
  {
    stage: "exit 3 before initialize",
    launcher: "#!/bin/sh\nexit 3\n",
    status: "failed",
    exitCode: 1,
    failure: { code: "adapter_exited", exitCode: 3 },
  },
  {
    stage: "SIGKILL after initialize",
    launcher: `#!${process.execPath}
const { createInterface } = require("node:readline");
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (method === "session/new") process.kill(process.pid, "SIGKILL");
  const result = { protocolVersion: 1, agentCapabilities: {} };
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
});
`,
    status: "interrupted",
    exitCode: 137,
    failure: { code: "adapter_exited", signal: "SIGKILL" },
  },
])(
  "dispatch reports PATH adapter termination: $stage",
  async ({ launcher, status, exitCode, failure }) => {
    await index({
      ...fixture,
      distribution: { binary: { [platformKey()]: { cmd: fixture.id } } },
    });
    process.env.PATH = dir;
    await writeFile(join(dir, fixture.id), launcher, { mode: 0o755 });
    const result = await runCli(
      "dispatch",
      fixture.id,
      "--prompt",
      "hi",
      "--output",
      "json",
    );
    expect(result.status).toBe(exitCode);
    expect(JSON.parse(result.out)).toMatchObject({ status, exitCode, failure });
  },
);

async function waitForUpdate(predicate: () => Promise<boolean>) {
  const end = Date.now() + scaled(12000);
  while (!(await predicate())) {
    if (Date.now() > end)
      throw new Error("Timed out waiting for adapter update");
    await Bun.sleep(25);
  }
}

needsLoopback(
  "background switch preserves running and resumable launchers without delaying dispatch",
  async () => {
    const allowDownload = Promise.withResolvers<void>();
    const downloading = Promise.withResolvers<void>();
    const bytes = `#!${process.execPath}\nimport ${JSON.stringify(peer)};\n`;
    let held = false;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch() {
        if (held) {
          downloading.resolve();
          await allowDownload.promise;
        }
        return new Response(bytes);
      },
    });
    const entry = (version: string) => ({
      ...fixture,
      version,
      distribution: {
        binary: {
          [platformKey()]: {
            archive: new URL("peer", server.url).href,
            cmd: "peer",
            sha256: createHash("sha256").update(bytes).digest("hex"),
            args: ["unique", version],
          },
        },
      },
    });
    const dispatch = (prompt: string) =>
      invoke("dispatch", fixture.id, "--prompt", prompt, "--output", "json");
    try {
      await index(entry("1.0.0"));
      await invoke("install", fixture.id, "binary");
      const old = (await registration(fixture.id))?.installation;
      if (!old) throw new Error("Missing original installation");
      const surface = async () =>
        (await surfaces()).targets.find((t) => t.id === fixture.id);
      expect(await surface()).not.toHaveProperty("latestVersion");
      expect(await surface()).not.toHaveProperty("lastUpdateCheckAt");
      await index(entry("2.0.0"));
      held = true;
      const first = await dispatch("before");
      await downloading.promise;
      // The second run must enter ACP even while the worker is downloading.
      const running = await invoke(
        "dispatch",
        fixture.id,
        "--detach",
        "--prompt",
        "hold-prompt",
      );
      await waitForUpdate(async () =>
        (await listSessions()).some(
          (s) => s.id === running.sessionId && !!s.acpSessionId,
        ),
      );
      allowDownload.resolve();
      // The worker records latestVersion after activating and cleaning up.
      await waitForUpdate(
        async () => (await lastCheck(fixture.id)).latestVersion === "2.0.0",
      );
      expect(await surface()).toMatchObject({
        installedVersion: "2.0.0",
        latestVersion: "2.0.0",
        registryVersion: "2.0.0",
        lastUpdateCheckAt: expect.any(String),
      });
      expect(await Bun.file(old.command).exists()).toBe(true);
      const after = await dispatch("after");
      expect(
        (await listSessions()).find((s) => s.id === after.sessionId)?.launcher
          ?.version,
      ).toBe("2.0.0");
      const resumed = await invoke(
        "sessions",
        "resume",
        first.sessionId,
        "--prompt",
        "resume",
        "--output",
        "json",
      );
      expect(
        (await listSessions()).find((s) => s.id === resumed.sessionId)?.launcher
          ?.command,
      ).toBe(old.command);
      expect((await runCli("sessions", "stop", running.sessionId)).status).toBe(
        0,
      );
    } finally {
      allowDownload.resolve();
      server.stop(true);
    }
  },
  scaled(60000),
);

test("update checks throttle retries, preserve failed installs and refresh pins only on add", async () => {
  const { checkAdapter } = await import("../src/adapter-update.ts");
  const directory = join(dir, "adapters", fixture.id, "1.2.3-abcdef");
  await mkdir(directory, { recursive: true });
  const command = join(directory, "peer");
  await writeFile(command, "old", { mode: 0o700 });
  const installation = { command, version: fixture.version, args: [], env: {} };
  await writeFile(
    join(directory, "..", "active.json"),
    JSON.stringify({ manifest: fixture, installation }),
  );
  await checkAdapter(fixture.id, true);
  await index(nextRelease);
  await checkAdapter(fixture.id, true);
  const fields = async () =>
    (await surfaces()).targets.find((t) => t.id === fixture.id);
  expect(await fields()).toMatchObject({
    installedVersion: fixture.version,
    latestVersion: fixture.version,
    registryVersion: nextRelease.version,
    updateAvailable: nextRelease.version,
  });
  await rm(file);
  expect((await runCli("install", "--update", fixture.id)).err).toContain(
    "Registry unavailable",
  );
  await index({
    ...nextRelease,
    distribution: {
      binary: {
        [platformKey()]: { cmd: "peer", archive: "https://example.com/peer" },
      },
    },
  });
  expect((await runCli("install", "--update")).err).toContain(
    "Missing archive SHA-256",
  );
  expect((await registration(fixture.id))?.installation).toEqual(installation);
  await index(fixture);
  await invoke("registry", "add", fixture.id);
  await index(nextRelease);
  await rm(join(directory, "..", "update.json"));
  await checkAdapter(fixture.id, true);
  expect((await runCli("install", "--update", fixture.id)).status).toBe(0);
  expect(await fields()).not.toHaveProperty("lastUpdateCheckAt");
  expect((await registration(fixture.id))?.installation).toEqual(installation);
  expect(await invoke("registry", "add", fixture.id)).toMatchObject({
    version: nextRelease.version,
  });
});

for (const mode of ["foreground", "detached"]) {
  test.skipIf(process.platform === "win32")(
    `${mode} background update failure stays in surfaces and is announced once until success`,
    async () => {
      const root = join(dir, "adapters", fixture.id);
      const directory = join(root, "1.2.3-abcdef");
      await mkdir(directory, { recursive: true });
      const command = join(directory, "peer");
      await writeFile(
        command,
        `#!${process.execPath}\nimport ${JSON.stringify(peer)};\n`,
        { mode: 0o755 },
      );
      await writeFile(
        join(root, "active.json"),
        JSON.stringify({
          manifest: fixture,
          installation: {
            command,
            version: fixture.version,
            args: [],
            env: {},
          },
        }),
      );
      await index({
        ...nextRelease,
        distribution: {
          binary: {
            [platformKey()]: {
              cmd: "peer",
              archive: "https://example.com/peer",
            },
          },
        },
      });
      const dispatch = (...flags: string[]) =>
        runCli(
          "dispatch",
          fixture.id,
          "--prompt",
          "test",
          "--output",
          "json",
          ...flags,
        );
      const first = await dispatch(
        ...(mode === "detached" ? ["--detach"] : []),
      );
      expect(first.status, first.err).toBe(0);
      await waitForUpdate(
        async () => !!(await lastCheck(fixture.id)).lastUpdateError,
      );
      const surface = async () =>
        (await invoke("surfaces")).targets.find(
          (target: { id: string }) => target.id === fixture.id,
        );
      const { lastUpdateError, lastUpdateCheckAt } = await surface();
      expect(lastUpdateError).toEqual({
        at: lastUpdateCheckAt,
        message: expect.stringContaining("Missing archive SHA-256"),
      });
      expect(Number.isFinite(Date.parse(lastUpdateError.at))).toBe(true);
      const hint = `taube: update ${fixture.id}: ${lastUpdateError.message}`;
      expect((await dispatch("--detach")).status).toBe(0);
      const runs = await Promise.all([dispatch(), dispatch()]);
      for (const run of runs) expect(run.status, run.err).toBe(0);
      expect(
        runs
          .flatMap((run) => run.err.split("\n"))
          .filter((line) => line === hint),
      ).toHaveLength(1);
      expect((await dispatch()).err).not.toContain(hint);
      expect((await surface()).lastUpdateError).toEqual(lastUpdateError);
      await index(fixture);
      expect((await runCli("install", "--update", fixture.id)).status).toBe(0);
      expect(await surface()).not.toHaveProperty("lastUpdateError");
    },
    scaled(60000),
  );
}

const hintId = fixture.id;
const statePath = () => join(dir, "adapters", hintId, "update.json");
const hintText = `taube: update ${hintId}: Missing registry entry for ${hintId}.`;

for (const mode of ["parent tty", "worker tty", "worker ignored"]) {
  test.skipIf(process.platform === "win32")(
    `update hint delivery: ${mode}`,
    async () => {
      await index();
      const module = new URL("../src/adapter-update.ts", import.meta.url).href;
      // Keep the receiving parent alive until delivery. For the other cases,
      // disconnect the worker's real IPC channel before its CLI handler runs.
      const script =
        mode === "parent tty"
          ? `
      import { startUpdate } from ${JSON.stringify(module)};
      import { readFile } from "node:fs/promises";
      process.argv[1] = ${JSON.stringify(cli)};
      await startUpdate(${JSON.stringify(hintId)}, true);
      for (;;) {
        try {
          if (JSON.parse(await readFile(${JSON.stringify(statePath())}, "utf8")).hintShown) break;
        } catch (error) { if (error.code !== "ENOENT") throw error; }
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    `
          : `
      import { fork } from "node:child_process";
      const child = fork(${JSON.stringify(cli)}, ["_adapter-update", ${JSON.stringify(hintId)}, "npx"], {
        execArgv: ["--import", "data:text/javascript,process.disconnect()"],
        stdio: ["ignore", "ignore", ${JSON.stringify(mode === "worker tty" ? "inherit" : "ignore")}, "ipc"],
      });
      child.on("exit", code => { process.exitCode = code ?? 1; });
    `;
      let output = "";
      const parent = join(dir, "hint-parent.mjs");
      await writeFile(parent, script);
      const proc = Bun.spawn([node, parent], {
        env: { ...process.env },
        terminal: {
          data(_, bytes) {
            output += Buffer.from(bytes).toString();
          },
        },
        timeout: scaled(10000),
      });
      try {
        expect(await proc.exited, output).toBe(0);
      } finally {
        proc.terminal?.close();
      }
      const shown = mode !== "worker ignored";
      expect(output.split(hintText).length - 1).toBe(shown ? 1 : 0);
      expect((await Bun.file(statePath()).json()).hintShown).toBe(
        shown || undefined,
      );
      await expectForegroundHints(shown ? [] : [hintText]);
    },
  );
}

async function expectForegroundHints(expected: string[]) {
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    await showUpdateHint(hintId);
    await showUpdateHint(hintId);
    expect(log.mock.calls).toEqual(expected.map((line) => [line]));
  } finally {
    log.mockRestore();
  }
}

test("queued IPC leaves a failure eligible and late delivery skips marked or superseded failures", async () => {
  await index();
  const failure = await checkAdapter(hintId, false, true).catch(
    (error) => error,
  );
  const recorded = (await lastCheck(hintId)).lastUpdateError;
  if (!recorded) throw new Error("Expected recorded update failure");
  const { at } = recorded;
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    const queue: Parameters<typeof receiveUpdateHint>[1][] = [];
    await reportWorkerFailure(hintId, failure, (message) =>
      queue.push(message),
    );
    expect(queue).toEqual([{ at, hint: hintText }]);
    expect(log).not.toHaveBeenCalled();
    await showUpdateHint(hintId);
    await receiveUpdateHint(hintId, queue[0]);
    await showUpdateHint(hintId);
    expect(log.mock.calls).toEqual([[hintText]]);
    await expect(checkAdapter(hintId, false, true)).rejects.toThrow(
      "Missing registry entry",
    );
    await receiveUpdateHint(hintId, queue[0]);
    expect(log.mock.calls).toEqual([[hintText]]);
    await showUpdateHint(hintId);
    await showUpdateHint(hintId);
    expect(log.mock.calls).toEqual([[hintText], [hintText]]);
  } finally {
    log.mockRestore();
  }
});

test("install --update marks each recorded failure and preserves its fields", async () => {
  await checkAdapter(hintId, false, true);
  await index();
  let prior: string | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await runCli("install", "--update", hintId);
    expect(result.status).toBe(1);
    expect(
      result.err.split(/\r?\n/).filter((line) => line === hintText),
    ).toHaveLength(1);
    const state = await Bun.file(statePath()).json();
    expect(state).toEqual({
      lastUpdateCheckAt: expect.any(String),
      latestVersion: fixture.version,
      lastUpdateError: {
        at: state.lastUpdateCheckAt,
        message: `Missing registry entry for ${hintId}.`,
      },
      hintShown: true,
    });
    expect(state.lastUpdateCheckAt).not.toBe(prior);
    prior = state.lastUpdateCheckAt;
    await expectForegroundHints([]);
  }
});

test("install --update leaves hint state untouched on early errors", async () => {
  const missing = await runCli("install", "--update", hintId);
  expect(missing.status).toBe(1);
  expect(missing.err).toContain(
    `taube: update ${hintId}: No installed adapter for ${hintId}.`,
  );
  expect(await Bun.file(statePath()).exists()).toBe(false);
  await index();
  await expect(checkAdapter(hintId, false, true)).rejects.toThrow(
    "Missing registry entry",
  );
  const prior = await Bun.file(statePath()).text();
  const lock = join(dir, "adapter-locks", `.update-${hintId}`);
  await rm(lock);
  await mkdir(lock);
  const locked = await runCli("install", "--update", hintId);
  expect(locked.status).toBe(1);
  expect(locked.err).toContain(`taube: update ${hintId}: `);
  expect(locked.err).not.toContain(hintText);
  expect(await Bun.file(statePath()).text()).toBe(prior);
  await expectForegroundHints([hintText]);
});

test("worker sends an early error as a string and leaves the earlier hint eligible", async () => {
  await index();
  await expect(checkAdapter(hintId, false, true)).rejects.toThrow(
    "Missing registry entry",
  );
  const early = new Error("Lock unavailable");
  const messages: Parameters<typeof receiveUpdateHint>[1][] = [];
  await reportWorkerFailure(hintId, early, (message) => messages.push(message));
  const diagnostic = `taube: update ${hintId}: Lock unavailable`;
  expect(messages).toEqual([diagnostic]);
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    await receiveUpdateHint(hintId, messages[0]);
    await reportWorkerFailure(hintId, early);
    expect(log.mock.calls).toEqual([[diagnostic], [diagnostic]]);
  } finally {
    log.mockRestore();
  }
  await expectForegroundHints([hintText]);
});

test("parent reports listener errors and keeps its exit status", async () => {
  await mkdir(statePath(), { recursive: true });
  const result = Bun.spawn(
    [
      node,
      "--input-type=module",
      "-e",
      `
    import { receiveUpdateHint } from ${JSON.stringify(new URL("../src/adapter-update.ts", import.meta.url).href)};
    await receiveUpdateHint(${JSON.stringify(hintId)}, {at: "now", hint: "unused"});
  `,
    ],
    { stderr: "pipe", env: { ...process.env } },
  );
  expect(await result.exited).toBe(0);
  expect(await new Response(result.stderr).text()).toContain(
    `taube: update ${hintId}: EISDIR`,
  );
});

test("CLI reference documents lastUpdateError", async () => {
  const reference = Bun.file(
    resolve(
      import.meta.dir,
      "../plugins/taube/skills/taube-docs/references/cli.md",
    ),
  );
  expect(await reference.text()).toMatch(
    /`lastUpdateError`[^\n]*`at`[^\n]*`message`/,
  );
});

test("npx check only records version fields", async () => {
  const { checkAdapter } = await import("../src/adapter-update.ts");
  const old = join(dir, "adapters", fixture.id, "1.0.0-abcdef");
  await mkdir(old, { recursive: true });
  await checkAdapter(fixture.id, true, true);
  expect(await readdir(join(old, ".."))).toEqual(
    expect.arrayContaining(["1.0.0-abcdef", "update.json"]),
  );
  expect(await registration(fixture.id)).toBeUndefined();
  const other = { ...fixture, id: "another-adapter" };
  await index(other, nextRelease);
  await checkAdapter(other.id, true, true);
  expect((await runCli("install", "--update")).status).toBe(0);
  expect(
    (await surfaces()).targets
      .filter((t) => t.latestVersion)
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((t) => [t.id, t.latestVersion]),
  ).toEqual([
    [other.id, other.version],
    [fixture.id, nextRelease.version],
  ]);

  expect(await Bun.file(join(old, "..", "update.json")).json()).toMatchObject({
    latestVersion: nextRelease.version,
    lastUpdateCheckAt: expect.any(String),
  });
});

needsLoopback(
  "launcher publication holds the install lock and cleanup removes only unused versions",
  async () => {
    const script = `#!${process.execPath}\nimport ${JSON.stringify(peer)};\n`;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response(script),
    });
    const entry = (
      version: string,
      sha256 = createHash("sha256").update(script).digest("hex"),
    ) => ({
      ...fixture,
      version,
      distribution: {
        binary: {
          [platformKey()]: {
            cmd: "peer",
            archive: new URL("peer", server.url).href,
            sha256,
          },
        },
      },
    });
    const gate = join(dir, "release-record");
    try {
      await index(entry("1.0.0"));
      await invoke("install", fixture.id, "binary");
      const unused = (await registration(fixture.id))?.installation;
      if (!unused) throw new Error("Missing first install");
      await index(entry("1.1.0"));
      await invoke("install", fixture.id, "binary");
      const active = (await registration(fixture.id))?.installation;
      if (!active) throw new Error("Missing second install");
      await index(entry("2.0.0", "0".repeat(64)));
      expect((await runCli("install", "--update", fixture.id)).err).toContain(
        "SHA-256 mismatch",
      );
      expect((await registration(fixture.id))?.installation).toEqual(active);
      await index(entry("2.0.0"));
      const hook = join(dir, "pause-record.mjs");
      await writeFile(
        hook,
        `
      import fs from "node:fs/promises";
      import { syncBuiltinESMExports } from "node:module";
      const rename = fs.rename;
      fs.rename = async (from, to) => {
        if (to.includes("/sessions/") && to.endsWith(".json") && !await fs.stat("resolved").catch(() => false)) {
          await fs.writeFile("resolved", "");
          while (!await fs.stat("release-record").catch(() => false))
            await new Promise(resolve => setTimeout(resolve, 20));
        }
        return rename(from, to);
      };
      syncBuiltinESMExports();
    `,
      );
      const proc = Bun.spawn(
        [
          node,
          "--import",
          hook,
          cli,
          "dispatch",
          fixture.id,
          "--prompt",
          "first",
          "--output",
          "json",
        ],
        {
          cwd: dir,
          env: { ...process.env, ...detectedCallerEnv },
          stdout: "pipe",
          stderr: "pipe",
          timeout: scaled(20000),
        },
      );
      await waitForUpdate(() => Bun.file(join(dir, "resolved")).exists());
      // Observe the actual OS lock while publication is suspended.
      const { DatabaseSync } = await import("node:sqlite");
      const lock = new DatabaseSync(join(dir, "adapter-locks", fixture.id));
      try {
        expect(() => lock.exec("BEGIN IMMEDIATE")).toThrow(/locked|busy/i);
      } finally {
        lock.close();
      }
      const update = runCli("install", "--update");
      await writeFile(gate, "");
      expect(await proc.exited, await new Response(proc.stderr).text()).toBe(0);
      expect((await update).status).toBe(0);
      expect(await Bun.file(active.command).exists()).toBe(true);
      expect(await Bun.file(unused.command).exists()).toBe(false);
      expect((await registration(fixture.id))?.installation?.version).toBe(
        "2.0.0",
      );
    } finally {
      await writeFile(gate, "");
      server.stop(true);
    }
  },
  scaled(60000),
);

needsLoopback(
  "npm update requires matching registry integrity before switching",
  async () => {
    const pkg = join(dir, "package");
    await mkdir(pkg);
    await writeFile(join(pkg, "run"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const releases = new Map<
      string,
      { bytes: Buffer; meta: { name: string; version: string; bin: string } }
    >();
    for (const version of [fixture.version, nextRelease.version]) {
      const meta = { name: fixture.id, version, bin: "run" };
      await writeFile(join(pkg, "package.json"), JSON.stringify(meta));
      releases.set(version, {
        bytes: execFileSync("tar", ["czf", "-", "package"], { cwd: dir }),
        meta,
      });
    }
    let integrity: "missing" | "wrong" | "valid" = "missing";
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        const archive = releases.get(
          url.pathname.slice(1).replace(/\.tgz$/, ""),
        );
        if (archive) return new Response(new Uint8Array(archive.bytes));
        if (url.pathname !== "/example-acp")
          return new Response("", { status: 404 });
        const versions = Object.fromEntries(
          [...releases].map(([version, { meta, bytes }]) => [
            version,
            {
              ...meta,
              dist: {
                tarball: new URL(`${version}.tgz`, url).href,
                integrity:
                  version === nextRelease.version && integrity === "missing"
                    ? undefined
                    : `sha512-${createHash("sha512")
                        .update(
                          version === nextRelease.version &&
                            integrity === "wrong"
                            ? "wrong"
                            : bytes,
                        )
                        .digest("base64")}`,
              },
            },
          ]),
        );
        return Response.json(
          {
            name: fixture.id,
            "dist-tags": { latest: nextRelease.version },
            versions,
          },
          { headers: { "cache-control": "no-store" } },
        );
      },
    });
    try {
      process.env.npm_config_fetch_retries = "0";
      process.env.npm_config_registry = server.url.href;
      process.env.npm_config_cache = join(dir, "npm-cache");
      await invoke("install", fixture.id, "npx");
      const initial = (await registration(fixture.id))?.installation;
      await index(nextRelease);
      for (const mode of ["missing", "wrong", "valid"] as const) {
        integrity = mode;
        process.env.npm_config_cache = join(dir, `cache-${mode}`);
        const result = await runCli("install", "--update", fixture.id);
        if (mode === "valid") {
          expect(result.status, result.err).toBe(0);
          expect((await registration(fixture.id))?.installation?.version).toBe(
            nextRelease.version,
          );
        } else {
          expect(result.status).toBe(1);
          expect((await registration(fixture.id))?.installation).toEqual(
            initial,
          );
        }
      }
    } finally {
      server.stop(true);
    }
  },
  scaled(60000),
);

const installedFlag = [
  "--installed-only",
  "--prompt",
  "offline fixture",
  "--output",
  "json",
];

async function tracedDispatch(args: string[], refuse = true) {
  const log = join(dir, "calls");
  await writeFile(log, "");
  const hook = resolve(import.meta.dir, "fixtures/installed-only-hooks.cjs");
  const child = Bun.spawn([node, "--require", hook, cli, ...args], {
    cwd: dir,
    env: {
      ...process.env,
      ...detectedCallerEnv,
      TAUBE_DISPATCHER: "fixture",
      TAUBE_OFFLINE: "",
      TAUBE_TEST_CALL_LOG: log,
      TAUBE_TEST_REFUSE_CALLS: refuse ? "1" : "",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, status] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return {
    result: JSON.parse(out),
    err,
    status,
    calls: (await readFile(log, "utf8")).trim().split("\n"),
  };
}

test("installed-only refuses unknown and registry-only targets before any network or process call", async () => {
  process.env.PATH = dir;
  // Exercise an uncached catalog, using the shipped snapshot.
  delete process.env.TAUBE_REGISTRY_FILE;
  for (const [id, code] of [
    ["unknown-fixture", "target_unknown"],
    ["codex", "target_not_installed"],
  ]) {
    const run = await tracedDispatch([
      "dispatch",
      id,
      "--detach",
      ...installedFlag,
    ]);
    expect(run.calls).toEqual(["loaded"]);
    expect(run.status).toBe(1);
    expect(run.result).toMatchObject({
      sessionId: null,
      promptDelivered: false,
      failure: { code },
    });
    if (id === "codex") expect(run.result.error).toContain("taube install");
  }
  const group = await tracedDispatch([
    "dispatch",
    "--target",
    "codex",
    "--target",
    "claude",
    "--detach",
    ...installedFlag,
  ]);
  expect(group.calls).toEqual(["loaded"]);
  expect(group.result.failure.code).toBe("target_not_installed");
});

test.skipIf(process.platform === "win32")(
  "installed-only accepts configured argv and refuses missing recorded executables on resume",
  async () => {
    const command = join(dir, "fixture");
    await symlink(process.execPath, command);
    await writeFile(
      join(dir, ".acpxrc.json"),
      JSON.stringify({ agents: { local: { argv: ["./fixture", peer] } } }),
    );
    const first = await invoke("dispatch", "local", ...installedFlag);
    expect(first).toMatchObject({
      status: "completed",
      promptDelivered: true,
      text: "offline fixture",
    });
    const [source] = await listSessions();
    const record = sessionRecordPath(source);
    const original = JSON.parse(await readFile(record, "utf8"));
    for (const fallback of ["pinned-npx", "npx", "uvx"]) {
      await writeFile(
        record,
        JSON.stringify({
          ...original,
          session: {
            ...original.session,
            launcher: { ...original.session.launcher, source: fallback },
          },
        }),
      );
      const rejected = await tracedDispatch([
        "dispatch",
        "--session",
        first.sessionId,
        ...installedFlag,
      ]);
      expect(rejected.calls).toEqual(["loaded"]);
      expect(rejected.result.failure.code).toBe("target_not_installed");
    }
    await writeFile(record, JSON.stringify(original));
    await rm(command);
    for (const args of [
      ["dispatch", "--session", first.sessionId],
      ["sessions", "resume", first.sessionId],
    ]) {
      const run = await tracedDispatch([...args, ...installedFlag]);
      expect(run.calls).toEqual(["loaded"]);
      expect(run.result).toMatchObject({
        failure: { code: "target_not_installed" },
        promptDelivered: false,
      });
    }
  },
);

test.skipIf(process.platform === "win32")(
  "registered and managed installs dispatch installed-only without an update worker; normal fallback still installs",
  async () => {
    const calls = await stubNpm();
    const normal = await invoke(
      "dispatch",
      fixture.id,
      "--prompt",
      "offline fixture",
      "--output",
      "json",
    );
    expect(normal.status).toBe("completed");
    const receipt = join(dir, "adapters", fixture.id, "active.json");
    const record = JSON.parse(await readFile(receipt, "utf8"));
    for (const managed of [true, false]) {
      await rm(join(dir, "adapters", fixture.id, "update.json"), {
        force: true,
      });
      if (!managed) {
        delete record.installation.managed;
        await writeFile(receipt, JSON.stringify(record));
      }
      const run = await tracedDispatch(
        ["dispatch", fixture.id, ...installedFlag],
        false,
      );
      expect(run.status, run.err).toBe(0);
      expect(run.result.text).toBe("offline fixture");
      expect(run.calls).not.toContain("fork");
    }
    expect(await calls()).toHaveLength(1);
    await rm(record.installation.command);
    const stale = await tracedDispatch([
      "dispatch",
      fixture.id,
      ...installedFlag,
    ]);
    expect(stale.calls).toEqual(["loaded"]);
    expect(stale.result.failure.code).toBe("target_not_installed");
  },
);

test.skipIf(process.platform === "win32")(
  "broken user and recorded commands never fall through to a pinned distribution",
  async () => {
    process.env.PATH = dir;
    await commandStub(join(dir, "npm"));
    const target = { id: fixture.id, launcher: fixture.id, manifest: fixture };
    const absent = join(dir, "future");
    expect(await inspectAdapter(target, absent)).toMatchObject({
      source: "unavailable",
      installedOnlyEligible: false,
    });
    expect(
      await inspectAdapter({ ...target, argv: [process.execPath] }, absent),
    ).toMatchObject({ source: "user-config", installedOnlyEligible: true });
    const missing = { ...target, argv: ["missing"] as [string] };
    expect(await inspectAdapter(missing, dir)).toMatchObject({
      source: "unavailable",
      installedOnlyEligible: false,
      launchError: expect.stringContaining("configured target"),
    });
    await expect(resolveAdapter(missing, dir)).rejects.toThrow(
      "configured target",
    );
    const recorded = {
      source: "user-config" as const,
      command: join(dir, "missing"),
      args: [],
      version: null,
    };
    await expect(resolveAdapter(target, dir, { recorded })).rejects.toThrow(
      "Missing recorded executable",
    );
    await expect(
      resolveAdapter(target, dir, {
        recorded: { ...recorded, source: "managed", version: fixture.version },
      }),
    ).rejects.toThrow("outside the managed package");
    expect(await readdir(dir)).not.toContain("unexpected-launch");
  },
);

test.skipIf(process.platform === "win32")(
  "npm planning rejects ambiguous bins and stale pins while materialization reads the exact installed bin",
  async () => {
    const calls = await stubNpm();
    const target = { id: fixture.id, launcher: fixture.id, manifest: fixture };
    const path = join(dir, "cache", "npm-bins.json");
    await mkdir(join(dir, "cache"));
    const spec = fixture.distribution.npx.package;
    await writeFile(path, JSON.stringify({ [spec]: { one: "a", two: "b" } }));
    expect(await inspectAdapter(target, dir)).toMatchObject({
      source: "unavailable",
      launchError: expect.stringContaining("unambiguous"),
    });
    await expect(resolveAdapter(target, dir)).rejects.toThrow("unambiguous");
    for (const pkg of ["example-acp@latest", "example-acp@1.0.0"]) {
      const unpinned = {
        ...target,
        manifest: { ...fixture, distribution: { npx: { package: pkg } } },
      };
      expect(await inspectAdapter(unpinned, dir)).toMatchObject({
        source: "unavailable",
        launchError: expect.stringContaining("exact advertised version"),
      });
      await expect(resolveAdapter(unpinned, dir)).rejects.toThrow(
        "exact advertised version",
      );
    }
    await writeFile(
      path,
      JSON.stringify({ "example-acp@1.0.0": { historical: "old" } }),
    );
    expect(await inspectAdapter(target, dir)).toMatchObject({
      source: "npx",
      registryCommand: "npm",
    });
    expect(await readdir(dir)).not.toContain("npm-calls");
    expect(await resolveAdapter(target, dir)).toMatchObject({
      source: "managed",
      command: expect.stringContaining("node_modules/example-acp/entry"),
    });
    expect(await calls()).toEqual([spec]);
  },
);
