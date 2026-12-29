// Harness for tests that drive the CLI against the fake SSH receiver: a
// disposable caller home, a fake `ssh` on PATH, a `pi5` receiver directory and
// one configured host `a`. `test/remote-hosts.test.ts` and the tests of the
// remote modules share it, so a fixture change reaches both.
import { afterEach, beforeEach, expect } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { detectedCallerEnv } from "./caller-env.ts";

export const root = resolve(import.meta.dir, "../..");
export const command = ["node", join(root, "dist/cli.js")];
export const adapter = ["node", join(root, "dist/taube-test-acp.js")];

export const json = (path: string, data: unknown) =>
  writeFile(path, JSON.stringify(data));

export const host = (ssh: string) => ({
  ssh,
  command,
  description: "Build",
  labels: ["build", "unix"],
});

// Runs Git in `cwd` with a fixture identity and without the caller's Git
// configuration or environment, and returns the trimmed output.
export function git(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync(
    [
      "git",
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=test@example.invalid",
      ...args,
    ],
    {
      cwd,
      env: {
        PATH: process.env.PATH,
        HOME: cwd,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
    },
  );
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return result.stdout.toString().trim();
}

// The temporary paths of the current test. The hooks below replace the fields
// in place, so a test file reads them after its own `beforeEach` has run.
export type HarnessPaths = { dir: string; home: string };

export function remoteHostCli() {
  const paths: HarnessPaths = { dir: "", home: "" };
  async function invoke(
    args: string[],
    overrides: NodeJS.ProcessEnv = {},
    cli = command,
    answer?: string,
  ) {
    // A consent prompt needs a terminal, so the answer arrives through a pty.
    const tty =
      answer === undefined
        ? []
        : ["python3", join(root, "test/fixtures/answer-tty.py"), answer];
    const launcher =
      cli === command && overrides.FAKE_CANDIDATE_CLI
        ? [cli[0], overrides.FAKE_CANDIDATE_CLI]
        : cli;
    const p = Bun.spawn([...tty, ...launcher, ...args], {
      cwd: paths.dir,
      env: {
        ...process.env,
        ...detectedCallerEnv,
        TAUBE_DISPATCHER: "fixture",
        TAUBE_TEST_CALLER_TOOLS: undefined,
        LOSOFT_TAUBE_HOME: paths.home,
        FAKE_ROOT: paths.dir,
        FAKE_MASTER_PID: String(process.pid),
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        HOME: paths.dir,
        PATH: `${paths.dir}:${process.env.PATH}`,
        ...overrides,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
      p.exited,
    ]);
    return { out, err, code };
  }
  async function run(args: string[], ok = true, env?: NodeJS.ProcessEnv) {
    const { out, err, code } = await invoke(args, env);
    expect(code, err + out).toBe(ok ? 0 : 1);
    return ok ? out : err + out;
  }
  const call = async (...args: string[]) => JSON.parse(await run(args));
  async function localConfig(hosts: object, extra: object = {}) {
    // These synthetic destinations explicitly allow unattended batch SSH.
    const hostPolicies = Object.fromEntries(
      Object.keys(hosts).map((name) => [name, { autoConnect: true }]),
    );
    await json(join(paths.home, "config.json"), {
      hosts,
      hostPolicies,
      ...extra,
    });
  }
  async function receiver(ssh: string, extra: object = {}) {
    const path = join(paths.dir, ssh);
    await mkdir(join(path, "auth"), { recursive: true });
    await json(join(path, "config.json"), {
      agents: { fixture: { argv: adapter } },
      ...extra,
    });
  }
  async function eligibleReceiver() {
    await receiver("pi5", {
      maxSessions: 2,
      maxSessionsPerTarget: { fixture: 2 },
    });
    await json(join(paths.dir, "pi5/auth/fixture.json"), {
      authenticated: true,
      checkedAt: new Date().toISOString(),
    });
  }
  // A login shell that prints a banner before it exports the checked PATH, so
  // the probe has to frame the value it reads.
  async function loginFixture() {
    const path = join(paths.dir, "it's a login bin");
    await mkdir(path);
    const shell = join(paths.dir, "login-shell");
    await writeFile(
      shell,
      '#!/bin/sh\nprintf "banner before PATH\\n"\nexport PATH="$CHECK_LOGIN_PATH"\nshift\nexec /bin/sh -c "$@"\n',
      { mode: 0o700 },
    );
    const node = Bun.which("node") ?? process.execPath;
    await symlink(node, join(path, "node"));
    // The non-login shell has no Taube until the test supplies a launcher.
    // Keep an installed CLI on the developer's PATH out of explicit probes.
    const bin = join(paths.dir, "non-login");
    await mkdir(bin);
    await symlink(node, join(bin, "node"));
    const PATH = [paths.dir, bin, "/usr/bin", "/bin"].join(delimiter);
    return { path, env: { SHELL: shell, CHECK_LOGIN_PATH: path, PATH } };
  }
  // A host whose login PATH holds Node and a fake npm, so an explicit check
  // reports `taube_missing` and setup can run without a real registry.
  async function npmFixture(ssh = "pi5") {
    const { path, env } = await loginFixture();
    const version = (await run(["--version"])).trim();
    const base = join(paths.dir, ssh, ".taube/cli");
    if (ssh !== "pi5") await receiver(ssh);
    await localConfig({ a: { ssh } });
    await symlink(join(root, "test/fixtures/fake-npm.cjs"), join(path, "npm"));
    const npmEnv = {
      ...env,
      FAKE_NPM_SPEC: `@losoft/taube@${version}`,
      FAKE_NPM_BUNDLE: root,
    };
    const check = async (flags: string[], extra: NodeJS.ProcessEnv = {}) => {
      const { out, err, code } = await invoke(
        ["hosts", "check", "a", "--json", ...flags],
        { ...npmEnv, ...extra },
      );
      return { result: JSON.parse(out), err, code };
    };
    return { path, check, npmEnv, version, base };
  }
  // A test that checks caller-home handling replaces the home for its
  // remaining steps. Every helper reads the current value.
  function useHome(path: string) {
    paths.home = path;
    return path;
  }
  beforeEach(async () => {
    paths.dir = await mkdtemp(join(tmpdir(), "tb-"));
    paths.home = join(paths.dir, "local");
    await mkdir(paths.home);
    await symlink(
      join(root, "test/fixtures/fake-ssh.cjs"),
      join(paths.dir, "ssh"),
    );
    await receiver("pi5");
    await localConfig({ a: host("pi5") });
  });
  afterEach(() => rm(paths.dir, { recursive: true, force: true }));
  return {
    paths,
    invoke,
    run,
    call,
    localConfig,
    receiver,
    eligibleReceiver,
    loginFixture,
    npmFixture,
    useHome,
  };
}
