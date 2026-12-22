import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DEFAULT_AUTH_PROBE_TIMEOUT_MS } from "../src/auth-check.ts";
import { detectedCallerEnv } from "./fixtures/caller-env.ts";
import "./fixtures/offline-registry.ts";
import { scaled, useCliTestTimeout } from "./fixtures/timeouts.ts";

useCliTestTimeout();

const cli = resolve(import.meta.dir, "../src/cli.ts");
const authCheckModule = new URL("../src/auth-check.ts", import.meta.url).href;
const authPeer = resolve(import.meta.dir, "../fixtures/auth-agent.ts");
const dispatchPeer = resolve(import.meta.dir, "../fixtures/agent.ts");
const node = Bun.which("node") ?? "node";
const unchecked = { authenticated: false, checkedAt: null };
let temporary: string;
let workspace: string;
let home: string;
let probeLog: string;

type Surface = {
  id: string;
  authenticated: boolean | null;
  checkedAt: string | null;
};

beforeEach(async () => {
  temporary = await mkdtemp(join(tmpdir(), "taube-auth-test-"));
  workspace = join(temporary, "workspace");
  home = join(temporary, "taube-home");
  probeLog = join(temporary, "probe.log");
  await Promise.all([mkdir(workspace), mkdir(home)]);
  await Promise.all([
    writeFile(
      join(home, "config.json"),
      JSON.stringify({
        agents: { fixture: { argv: [process.execPath, authPeer] } },
      }),
    ),
    writeFile(
      join(workspace, ".acpxrc.json"),
      JSON.stringify({
        agents: { codex: { argv: [process.execPath, dispatchPeer, "codex"] } },
      }),
    ),
  ]);
});

afterEach(() => rm(temporary, { recursive: true, force: true }));

async function runNode(
  args: string[],
  input = "",
  env: Record<string, string | undefined> = {},
) {
  const output = await mkdtemp(join(temporary, "probe-"));
  const stdout = Bun.file(join(output, "stdout"));
  const stderr = Bun.file(join(output, "stderr"));
  const child = Bun.spawn(
    [
      node,
      "--disable-warning=ExperimentalWarning",
      "--experimental-strip-types",
      ...args,
    ],
    {
      cwd: workspace,
      env: {
        ...process.env,
        ...detectedCallerEnv,
        HOME: temporary,
        XDG_STATE_HOME: join(temporary, "xdg"),
        LOSOFT_TAUBE_HOME: home,
        PATH: temporary,
        TAUBE_FIXTURE_SIGNED_OUT: undefined,
        TAUBE_TEST_AUTH_TRACE: probeLog,
        ...env,
      },
      timeout: scaled(45_000),
      killSignal: "SIGKILL",
      stdin: new Blob([input]),
      stdout,
      stderr,
    },
  );
  const status = await child.exited;
  const [out, err] = await Promise.all([stdout.text(), stderr.text()]);
  return { status, out, err };
}

const runCli = (
  args: string[],
  input = "",
  env?: Record<string, string | undefined>,
) => runNode([cli, ...args], input, env);

async function surface(id: string) {
  const { status, out, err } = await runCli(["surfaces"]);
  expect({ status, err }).toEqual({ status: 0, err: "" });
  const { targets }: { targets: Surface[] } = JSON.parse(out);
  const target = targets.find((target) => target.id === id);
  return { authenticated: target?.authenticated, checkedAt: target?.checkedAt };
}

const authCheck = ["auth", "check", "fixture"];
const cache = (id: string) => join(home, "auth", `${id}.json`);

test.each([
  ["authenticated", true, "authenticated"],
  ["unauthenticated", false, "unauthenticated"],
  ["not_required", true, "not_required"],
  ["update", true, "authenticated"],
  ["legacy-update", false, "unauthenticated"],
] as const)(
  "auth check uses ACP status for %s",
  async (mode, authenticated, state) => {
    const { status, out, err } = await runCli(authCheck, "", {
      TAUBE_TEST_AUTH_MODE: mode,
    });
    expect({ status, err }).toEqual({ status: authenticated ? 0 : 1, err: "" });
    const result = {
      authenticated,
      state,
      method: "auth/status",
      checkedAt: expect.any(String),
    };
    expect(JSON.parse(out)).toEqual({ target: "fixture", ...result });
    expect(JSON.parse(await readFile(cache("fixture"), "utf8"))).toEqual(
      result,
    );
    expect(await readFile(probeLog, "utf8")).toBe("initialize\nauth/status\n");
  },
  scaled(15_000),
);

test(
  "auth check records session/new auth_required without an auth capability",
  async () => {
    const { status, out, err } = await runCli(authCheck, "", {
      TAUBE_TEST_AUTH_MODE: "session-auth-required",
    });
    expect({ status, err }).toEqual({ status: 1, err: "" });
    expect(JSON.parse(out)).toEqual({
      target: "fixture",
      authenticated: false,
      state: "unauthenticated",
      method: "session/new",
      checkedAt: expect.any(String),
    });
    expect(await readFile(probeLog, "utf8")).toBe("initialize\nsession/new\n");
  },
  scaled(15_000),
);

test(
  "auth check with an unknown result repairs a damaged cache",
  async () => {
    await mkdir(join(home, "auth"));
    await writeFile(cache("fixture"), "garbage");
    const { status, out } = await runCli(authCheck, "", {
      TAUBE_TEST_AUTH_MODE: "session-ready",
    });
    expect(status).toBe(0);
    expect(JSON.parse(out)).toMatchObject({ authenticated: null });
    expect(JSON.parse(await readFile(cache("fixture"), "utf8"))).toMatchObject({
      authenticated: false,
      state: "unknown",
    });
  },
  scaled(60_000),
);

test.each([
  ["session-ready", "initialize\nsession/new\nsession/close\n"],
  ["unrecognized", "initialize\nauth/status\nsession/new\n"],
])(
  "auth check reports unknown when %s opens a session",
  async (mode, trace) => {
    expect(await surface("fixture")).toEqual(unchecked);
    const previous = mode === "unrecognized";
    if (previous) {
      await mkdir(join(home, "auth"));
      await writeFile(
        cache("fixture"),
        JSON.stringify({
          authenticated: true,
          checkedAt: new Date().toISOString(),
        }),
      );
    }
    const { status, out, err } = await runCli(authCheck, "", {
      TAUBE_TEST_AUTH_MODE: mode,
    });
    expect(status).toBe(0);
    expect(err).toContain("fixture session opens, login not proven.");
    const result = JSON.parse(out);
    expect(result).toEqual({
      target: "fixture",
      authenticated: null,
      state: "unknown",
      method: "session/new",
      checkedAt: expect.any(String),
    });
    const cached = JSON.parse(await readFile(cache("fixture"), "utf8"));
    // The v0.2.0 reader requires a boolean and a parseable timestamp.
    expect(
      typeof cached.authenticated === "boolean" &&
        typeof cached.checkedAt === "string" &&
        Number.isFinite(Date.parse(cached.checkedAt)),
    ).toBe(true);
    expect(cached).toMatchObject({
      state: "unknown",
      method: "session/new",
      checkedAt: result.checkedAt,
      authenticated: previous,
    });
    expect(await surface("fixture")).toEqual({
      authenticated: null,
      checkedAt: result.checkedAt,
    });
    expect(await readFile(probeLog, "utf8")).toBe(trace);
  },
  scaled(60_000),
);

test(
  "auth timeout invalidates the login and retains the legacy observation as history",
  async () => {
    expect(DEFAULT_AUTH_PROBE_TIMEOUT_MS).toBe(30_000);
    await mkdir(join(home, "auth"));
    const previous = {
      authenticated: true,
      checkedAt: new Date().toISOString(),
    };
    await writeFile(cache("fixture"), JSON.stringify(previous));
    const { status, err } = await runNode(
      [
        "--input-type=module",
        "--eval",
        `import { checkAuth } from ${JSON.stringify(authCheckModule)};
await checkAuth("fixture", 7000).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});`,
      ],
      "",
      { TAUBE_TEST_AUTH_MODE: "timeout" },
    );
    expect(status).toBe(1);
    expect(err.trim()).toBe(
      `Could not check fixture authentication: \`${process.execPath} ${authPeer}\` did not finish within 7 s.`,
    );
    expect(await readFile(probeLog, "utf8")).toBe("initialize\nauth/status\n");
    expect(await surface("fixture")).toEqual({
      authenticated: null,
      checkedAt: expect.any(String),
    });
    expect(JSON.parse(await readFile(cache("fixture"), "utf8"))).toMatchObject({
      previous,
      checkStatus: "failed",
      method: "auth/status",
    });
  },
  scaled(60_000),
);

test(
  "auth check reports the adapter startup exit status",
  async () => {
    const { status, err } = await runCli(authCheck, "", {
      TAUBE_TEST_AUTH_MODE: "startup-exit",
      TAUBE_DEBUG: undefined,
    });
    expect(status).toBe(1);
    expect(err).toContain("Auth provider configuration is missing");
    expect(err).toContain(
      "Could not check fixture authentication: adapter exited with status 17.",
    );
  },
  scaled(15_000),
);

test(
  "dispatch updates authentication for ACP success or auth_required and preserves it on generic errors",
  async () => {
    const dispatch = ["dispatch", "codex"];
    const success = await runCli(dispatch, "complete");
    expect(success.status).toBe(0);
    expect(JSON.parse(await readFile(cache("codex"), "utf8"))).toEqual({
      authenticated: true,
      state: "authenticated",
      method: "dispatch",
      checkedAt: expect.any(String),
    });

    const signedOut = await runCli(dispatch, "complete", {
      TAUBE_FIXTURE_SIGNED_OUT: "1",
    });
    expect(signedOut.status).toBe(1);
    expect(signedOut.err).toMatch(/sign in/i);
    const cachedNo = await surface("codex");
    expect(cachedNo).toEqual({
      authenticated: false,
      checkedAt: expect.any(String),
    });

    const failure = await runCli(dispatch, "exit before completion");
    expect(failure.status).toBe(1);
    expect(await surface("codex")).toEqual(cachedNo);
  },
  scaled(60_000),
);

test.each([
  ["copilot", "github-copilot-cli"],
  ["codex-acp", "codex"],
])(
  "auth check resolves %s through the registry",
  async (id, target) => {
    await writeFile(
      join(workspace, ".acpxrc.json"),
      JSON.stringify({
        agents: { [id]: { argv: [process.execPath, authPeer] } },
      }),
    );
    const { status, out, err } = await runCli(["auth", "check", id], "", {
      TAUBE_REGISTRY_FILE: undefined,
      TAUBE_TEST_AUTH_MODE: "authenticated",
    });
    expect({ status, err }).toEqual({ status: 0, err: "" });
    expect(JSON.parse(out)).toMatchObject({
      target,
      authenticated: true,
      state: "authenticated",
      method: "auth/status",
    });
  },
  scaled(20000),
);

test("late dispatch writes cannot replace a newer login check", async () => {
  const module = new URL("../src/auth-state.ts", import.meta.url).href;
  const { status, err } = await runNode([
    "--input-type=module",
    "--eval",
    `
    import { recordAuth } from ${JSON.stringify(module)};
    const earlier={checkedAt:"2026-01-01T10:00:00Z"};
    const later={checkedAt:"2026-01-01T10:00:01Z"};
    await Promise.all([
      recordAuth("fixture","unauthenticated","auth/status",later),
      recordAuth("fixture","authenticated","dispatch",earlier)
    ]);
    await recordAuth("fixture","authenticated","dispatch",earlier);
  `,
  ]);
  expect(status, err).toBe(0);
  expect(await surface("fixture")).toEqual({
    authenticated: false,
    checkedAt: "2026-01-01T10:00:01Z",
  });
});

test("host refresh shares a deadline and probes a target only once", async () => {
  const { status, out, err } = await runNode(
    [
      "--input-type=module",
      "--eval",
      `
    import { refreshAuth } from ${JSON.stringify(authCheckModule)};
    console.log(JSON.stringify(await refreshAuth(["fixture","fixture"],1500)));
  `,
    ],
    "",
    { TAUBE_TEST_AUTH_MODE: "timeout" },
  );
  expect(status, err).toBe(0);
  expect(JSON.parse(out)).toMatchObject([
    {
      id: "fixture",
      authenticated: null,
      method: "auth/status",
      checkStatus: "failed",
      errorCode: "auth_check_failed",
    },
  ]);
  expect(await readFile(probeLog, "utf8")).toBe("initialize\nauth/status\n");
});
