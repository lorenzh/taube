import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { checkAuth, DEFAULT_AUTH_PROBE_TIMEOUT_MS } from "../src/auth-check.ts";
import { detectedCallerEnv } from "./fixtures/caller-env.ts";

const cli = resolve(import.meta.dir, "../src/cli.ts");
const peer = resolve(import.meta.dir, "../fixtures/agent.ts");
const node = Bun.which("node") ?? "node";
const unchecked = { authenticated: false, checkedAt: null };
let temporary: string;
let workspace: string;
let bin: string;
let fakeCodex: string;
let probeLog: string;

type Surface = {
  id: string;
  launcher: { onPath: boolean };
  authenticated: boolean;
  checkedAt: string | null;
};

beforeEach(async () => {
  temporary = await mkdtemp(join(tmpdir(), "taube-auth-test-"));
  workspace = join(temporary, "workspace");
  bin = join(temporary, "bin");
  fakeCodex = join(temporary, "custom codex");
  probeLog = join(temporary, "probe.log");
  await Promise.all([mkdir(workspace), mkdir(bin)]);
  await Promise.all([
    writeFile(
      join(workspace, ".acpxrc.json"),
      JSON.stringify({
        agents: { codex: { argv: [process.execPath, peer, "codex"] } },
      }),
    ),
    writeFile(
      fakeCodex,
      `#!/bin/sh
[ -z "\${LOSOFT_TABE_HOME+x}" ] || exit 96
[ "$LOSOFT_TAUBE_HOME" = "$TAUBE_TEST_AUTH_HOME" ] || exit 96
printf '%s\\n' "$*" >> "$TAUBE_TEST_AUTH_TRACE"
[ "$#" -eq 2 ] && [ "$1" = login ] && [ "$2" = status ] || exit 98
case "$TAUBE_TEST_AUTH_MODE" in
  signed-in) printf 'Logged in using ChatGPT\\n' ;;
  signed-out) printf 'Not logged in\\n' >&2; exit 1 ;;
  offline) printf 'Network unavailable\\n' >&2; exit 1 ;;
  *) exit 99 ;;
esac
`,
      { mode: 0o755 },
    ),
    writeFile(
      join(bin, "codex-acp"),
      '#!/bin/sh\nprintf "adapter ran\\n" >> "$TAUBE_TEST_AUTH_TRACE"\nexit 97\n',
      { mode: 0o755 },
    ),
  ]);
});

afterEach(() => rm(temporary, { recursive: true, force: true }));

async function runCli(
  args: string[],
  input = "",
  env: Record<string, string | undefined> = {},
) {
  const child = Bun.spawn(
    [
      node,
      "--disable-warning=ExperimentalWarning",
      "--experimental-strip-types",
      cli,
      ...args,
    ],
    {
      cwd: workspace,
      env: {
        ...process.env,
        ...detectedCallerEnv,
        HOME: temporary,
        XDG_STATE_HOME: join(temporary, "xdg"),
        LOSOFT_TAUBE_HOME: join(temporary, "taube-home"),
        TAUBE_TEST_AUTH_HOME: join(temporary, "taube-home"),
        PATH: bin,
        CODEX_PATH: fakeCodex,
        TAUBE_FIXTURE_SIGNED_OUT: undefined,
        TAUBE_TEST_AUTH_TRACE: probeLog,
        ...env,
      },
      timeout: 45_000,
      killSignal: "SIGKILL",
      stdin: new Blob([input]),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [status, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { status, out, err };
}

async function surfaces(env?: Record<string, string>) {
  const { status, out, err } = await runCli(["surfaces"], "", env);
  expect({ status, err }).toEqual({ status: 0, err: "" });
  const { targets }: { targets: Surface[] } = JSON.parse(out);
  for (const target of targets) expect(target).not.toHaveProperty("account");
  return targets;
}

async function codexSurface(env?: Record<string, string>) {
  const codex = (await surfaces(env)).find(({ id }) => id === "codex");
  return {
    authenticated: codex?.authenticated,
    checkedAt: codex?.checkedAt,
  };
}

const authCheck = ["auth", "check", "codex"];

test("auth check caches definitive results and surfaces only reads the cache", async () => {
  const initial = await surfaces();
  expect(initial.map(({ id }) => id)).toEqual(["codex", "claude", "grok"]);
  expect(initial.find(({ id }) => id === "codex")?.launcher.onPath).toBe(true);
  for (const target of initial) expect(target).toMatchObject(unchecked);

  const signedIn = await runCli(["auth", "check", "codex-acp"], "", {
    TAUBE_TEST_AUTH_MODE: "signed-in",
    LOSOFT_TABE_HOME: join(temporary, "another-home"),
  });
  expect({ status: signedIn.status, err: signedIn.err }).toEqual({
    status: 0,
    err: "",
  });
  const yes = JSON.parse(signedIn.out);
  expect(yes).toEqual({
    target: "codex",
    authenticated: true,
    checkedAt: expect.any(String),
  });
  const cachedYes = { authenticated: true, checkedAt: yes.checkedAt };
  expect(await codexSurface()).toEqual(cachedYes);
  expect(
    await codexSurface({ LOSOFT_TAUBE_HOME: join(temporary, "another-home") }),
  ).toEqual(unchecked);

  const [offline, missing] = await Promise.all([
    runCli(authCheck, "", { TAUBE_TEST_AUTH_MODE: "offline" }),
    runCli(authCheck, "", { CODEX_PATH: undefined }),
  ]);
  for (const result of [offline, missing]) {
    expect(result.status).toBe(1);
    expect(result.out).toBe("");
  }
  expect(offline.err).toContain(
    "Could not determine codex authentication from its status command.",
  );
  expect(missing.err).toContain(
    "Could not check codex authentication: CLI not found.",
  );
  expect(await codexSurface()).toEqual(cachedYes);

  const signedOut = await runCli(authCheck, "", {
    TAUBE_TEST_AUTH_MODE: "signed-out",
  });
  expect(signedOut.status).toBe(1);
  const no = JSON.parse(signedOut.out);
  expect(no).toEqual({
    target: "codex",
    authenticated: false,
    checkedAt: expect.any(String),
  });
  expect(await codexSurface()).toEqual({
    authenticated: false,
    checkedAt: no.checkedAt,
  });
  expect(await readFile(probeLog, "utf8")).toBe(
    "login status\nlogin status\nlogin status\n",
  );
}, 60_000);

test("auth check reports when the Claude status probe exceeds its timeout", async () => {
  expect(DEFAULT_AUTH_PROBE_TIMEOUT_MS).toBe(30_000);
  await writeFile(join(bin, "claude"), "#!/bin/sh\nexec /bin/sleep 5\n", {
    mode: 0o755,
  });
  const originalPath = process.env.PATH;
  process.env.PATH = bin;
  try {
    await expect(checkAuth("claude", 50)).rejects.toThrow(
      "Could not check claude authentication: `claude auth status --json` did not finish within 0.05 s.",
    );
    await writeFile(join(bin, "claude"), '#!/bin/sh\nkill -KILL "$$"\n');
    await expect(checkAuth("claude")).rejects.toThrow(
      "Could not check claude authentication: status command did not complete.",
    );
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  }
});

test("auth check times out when a descendant holds the status pipes open", async () => {
  await writeFile(join(bin, "claude"), "#!/bin/sh\n/bin/sleep 1 &\nexit 0\n", {
    mode: 0o755,
  });
  const originalPath = process.env.PATH;
  process.env.PATH = bin;
  try {
    await expect(checkAuth("claude", 200)).rejects.toThrow(
      "Could not check claude authentication: `claude auth status --json` did not finish within 0.2 s.",
    );
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  }
});

test("dispatch updates authentication for ACP success or auth_required and preserves it on generic errors", async () => {
  const dispatch = ["dispatch", "codex"];
  const success = await runCli(dispatch, "complete");
  expect(success.status).toBe(0);
  expect(await codexSurface()).toEqual({
    authenticated: true,
    checkedAt: expect.any(String),
  });

  const signedOut = await runCli(dispatch, "complete", {
    TAUBE_FIXTURE_SIGNED_OUT: "1",
  });
  expect(signedOut.status).toBe(1);
  expect(signedOut.err).toMatch(/sign in/i);
  const cachedNo = await codexSurface();
  expect(cachedNo).toEqual({
    authenticated: false,
    checkedAt: expect.any(String),
  });

  const failure = await runCli(dispatch, "exit before completion");
  expect(failure.status).toBe(1);
  expect(await codexSurface()).toEqual(cachedNo);
}, 60_000);
