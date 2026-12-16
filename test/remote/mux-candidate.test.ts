import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  managedSshArgs,
  matchesCandidateImage,
  muxSsh,
} from "../../src/remote/admission.ts";
import { configIdentity } from "../../src/remote/control.ts";
import {
  acceptsQualifiedPython,
  matchesQualifiedPlatform,
  qualifiedMuxRuntime,
} from "../../src/remote/qualification-policy.ts";
import { useCliTestTimeout } from "../fixtures/timeouts.ts";

useCliTestTimeout();

test("the release policy matches the evidenced runtime exactly", () => {
  expect(matchesQualifiedPlatform(qualifiedMuxRuntime)).toBe(true);
  for (const change of [
    { platform: "darwin" },
    { arch: "arm64" },
    { kernel: "6.8.0-138-generic" },
    { node: "24.23.1" },
  ])
    expect(
      matchesQualifiedPlatform({ ...qualifiedMuxRuntime, ...change }),
    ).toBe(false);
  expect(acceptsQualifiedPython("3.11.2")).toBe(true);
  expect(acceptsQualifiedPython("3.11.3")).toBe(false);
});

test("candidate image requires the exact Debian build, ELF and the pinned digest", () => {
  function check(prefix: string, version: string) {
    const bytes = Buffer.from(`${prefix}${version}\0`);
    return matchesCandidateImage(
      bytes,
      createHash("sha256").update(bytes).digest("hex"),
    );
  }
  expect(check("\x7fELF", "OpenSSH_9.2p1 Debian-2+deb12u10")).toBe(true);
  expect(check("#! /bin/sh", "OpenSSH_9.2p1 Debian-2+deb12u10")).toBe(false);
  expect(check("\x7fELF", "OpenSSH_9.2p1 Debian-2+deb12u11")).toBe(false);
  expect(check("\x7fELF", "OpenSSH_9.2p1")).toBe(false);
  expect(
    matchesCandidateImage(
      Buffer.from("\x7fELFOpenSSH_9.2p1 Debian-2+deb12u10\0"),
      "0".repeat(64),
    ),
  ).toBe(false);
});

test("managed SSH requires a direct URI instead of resolving SSH aliases", () => {
  for (const destination of [
    "lab",
    "alice@lab",
    "ssh://alice:secret@lab",
    "ssh://lab/path",
    "ssh://lab?query",
  ]) {
    expect(() => managedSshArgs(destination)).toThrow("admission_unsupported");
  }
  expect(managedSshArgs("ssh://alice@127.0.0.1:40261").at(-1)).toBe(
    "ssh://alice@127.0.0.1:40261",
  );
});

test.skipIf(process.platform !== "linux" || !existsSync(muxSsh))(
  "managed argv isolates OpenSSH from unsafe configuration",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "taube-ssh-profile-"));
    try {
      const config = join(dir, "hostile");
      const included = join(dir, "included");
      await writeFile(included, "RemoteCommand false\n");
      await writeFile(
        config,
        [
          "Host *",
          `Include "${included}"`,
          "  ForkAfterAuthentication yes",
          "  AddKeysToAgent 1h",
          "  IdentityAgent none",
          "  ControlPersist yes",
          "  LocalForward 40262 127.0.0.1:40263",
          "  ProxyCommand false",
          "  PermitLocalCommand yes",
          "  LocalCommand false",
          'Match exec "true"',
          "  HostName config-only.invalid",
          "",
        ].join("\n"),
      );
      async function effective(command: string[]) {
        const process = Bun.spawn(command, { stdout: "pipe", stderr: "pipe" });
        const [stdout, stderr, status] = await Promise.all([
          new Response(process.stdout).text(),
          new Response(process.stderr).text(),
          process.exited,
        ]);
        expect(status, stderr).toBe(0);
        return stdout;
      }
      const unsafe = await effective([muxSsh, "-G", "-F", config, "fixture"]);
      expect(unsafe).toContain("hostname config-only.invalid");
      expect(unsafe).toContain("proxycommand false");
      expect(unsafe).toContain("remotecommand false");
      expect(unsafe).toContain("forkafterauthentication yes");
      expect(unsafe).toContain("addkeystoagent 3600");
      expect(unsafe).toContain("identityagent none");
      const [executable, ...argv] = managedSshArgs("ssh://127.0.0.1:40261");
      const safe = await effective([executable, "-G", ...argv]);
      expect(safe).toContain("hostname 127.0.0.1");
      expect(safe).toContain("port 40261");
      expect(safe).toContain("forkafterauthentication no");
      expect(safe).toContain("controlpersist no");
      expect(safe).toMatch(/^addkeystoagent (false|no)$/m);
      expect(safe).not.toContain("identityagent none");
      expect(safe).toContain("permitlocalcommand no");
      expect(safe).toContain("clearallforwardings yes");
      expect(safe).not.toContain("proxycommand false");
      expect(safe).not.toContain("remotecommand false");
      expect(safe).not.toContain("localforward");
      expect(argv).not.toContain("-f");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "candidate with a wrong pin refuses before invoking a PATH wrapper",
  async () => {
    const root = resolve(import.meta.dir, "../..");
    const home = await mkdtemp(join(tmpdir(), "tm-"));
    await mkdir(join(root, "dist"), { recursive: true });
    const outdir = await mkdtemp(join(root, "dist", "mux-test-"));
    try {
      const build = await Bun.build({
        entrypoints: [join(root, "src/cli.ts")],
        outdir,
        target: "node",
        packages: "external",
        define: {
          TAUBE_MUX_QUALIFICATION: "true",
          TAUBE_MUX_SSH_SHA256: JSON.stringify("0".repeat(64)),
        },
      });
      expect(build.success).toBe(true);
      const calls = join(home, "calls");
      await writeFile(calls, "");
      await writeFile(
        join(home, "config.json"),
        JSON.stringify({ hosts: { test: { ssh: "fixture" } } }),
      );
      for (const name of ["ssh", "python3"]) {
        await writeFile(
          join(home, name),
          `#!/bin/sh
echo attempted >> "$TAUBE_FIXTURE_CALLS"
printf '%s\\n' 'OpenSSH_9.2p1 Debian-2+deb12u10' >&2
`,
          { mode: 0o700 },
        );
      }
      async function cli(...args: string[]) {
        const child = Bun.spawn(["node", join(outdir, "cli.js"), ...args], {
          env: {
            ...process.env,
            LOSOFT_TAUBE_HOME: home,
            PATH: `${home}:${process.env.PATH}`,
            TAUBE_FIXTURE_CALLS: calls,
          },
          stdout: "pipe",
          stderr: "pipe",
        });
        return Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
      }
      const [inventory, , success] = await cli("hosts", "--passive", "--json");
      expect(success).toBe(0);
      expect(JSON.parse(inventory).capabilities.generationBoundSessions).toBe(
        false,
      );
      const [out, , failure] = await cli(
        "sessions",
        "watch",
        "--host",
        "test",
        "--connected-only",
        "--master-generation",
        "fixture",
        "--output",
        "json",
      );
      expect(failure).toBe(1);
      expect(JSON.parse(out)).toEqual({
        errorCode: "admission_unsupported",
        fix: null,
      });
      const [, error, connect] = await cli("hosts", "connect", "test");
      expect(connect).toBe(1);
      expect(error).toContain("admission_unsupported");
      expect(await readFile(calls, "utf8")).toBe("");
    } finally {
      await rm(home, { recursive: true, force: true });
      await rm(outdir, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "linux" || !Bun.which("setsid"))(
  "ordinary sessions use the observed master once and preserve the legacy route",
  async () => {
    const root = resolve(import.meta.dir, "../..");
    const home = await mkdtemp(join(tmpdir(), "tm-route-"));
    await mkdir(join(root, "dist"), { recursive: true });
    const outdir = await mkdtemp(join(root, "dist", "mux-route-"));
    const trace = join(home, "trace");
    const bin = join(home, "bin");
    await mkdir(bin);
    const driver = join(home, "driver");
    const executable = Bun.which("node") ?? "node";
    const config = {
      ssh: "ssh://fixture",
      command: [executable, join(root, "dist/cli.js")],
    };
    const legacy = { ssh: "legacy" };
    const old = { ssh: "ssh://old", command: [join(home, "older")] };
    try {
      await writeFile(
        join(home, "config.json"),
        JSON.stringify({ hosts: { test: config, legacy, old } }),
      );
      await mkdir(join(home, "hosts"));
      const checkedAt = new Date().toISOString();
      const configHash = configIdentity(config);
      const plan = join(home, "hosts/test.json");
      await writeFile(
        plan,
        JSON.stringify({
          schemaVersion: 1,
          ssh: config.ssh,
          configHash,
          checkedAt,
          platform: "Linux",
          loginPath: "/checked login's bin",
          command: config.command,
          source: "configured",
          taubeVersion: "0.8.0",
          node: "v24.0.0",
        }),
        { mode: 0o600 },
      );
      await writeFile(
        `${plan}.scope`,
        JSON.stringify({
          checkedAt,
          configHash,
          readOnly: true,
          generation: "observed",
        }),
        { mode: 0o600 },
      );
      await writeFile(
        driver,
        String.raw`#!/usr/bin/python3
import json, os, subprocess, sys
assert sys.argv[5] == "relay"
request = json.loads(sys.argv[6])
with open(os.environ["TAUBE_TRACE"], "a") as log:
    log.write(request["generation"] + "\n")
if request["generation"] != os.environ["TAUBE_LIVE"]:
    os.write(3, b"connection_lost\n")
    sys.exit(1)
os.write(3, b"started\n")
if request["destination"] == "ssh://old":
    sys.exit(subprocess.call(request["command"], shell=True))
assert "_mux-operation-v1" in request["command"] and "checked login" in request["command"]
print("[]")
`,
        { mode: 0o700 },
      );
      await writeFile(
        join(bin, "ssh"),
        '#!/bin/sh\nprintf "legacy\n" >> "$TAUBE_TRACE"\nprintf "[]\n"\n',
        { mode: 0o700 },
      );
      await writeFile(
        old.command[0],
        `#!/bin/sh
case "$1" in
  --version) echo 0.7.9 ;;
  host-info) echo '{"protocolVersion":1,"status":{"slots":{"limit":null,"used":0,"free":null},"targetSlots":{},"targetPools":{},"adapters":[]}}' ;;
  *) exit 99 ;;
esac
`,
        { mode: 0o700 },
      );
      const login = join(home, "login");
      await writeFile(login, '#!/bin/sh\nshift\nexec /bin/sh -c "$@"\n', {
        mode: 0o700,
      });
      // Replace only native observation and process launch at the fixture
      // edges. The CLI, check state, route and admission request stay real.
      const build = await Bun.build({
        entrypoints: [join(root, "src/cli.ts")],
        outdir,
        target: "node",
        packages: "external",
        define: { TAUBE_MUX_QUALIFICATION: "true" },
        plugins: [
          {
            name: "fixture-transport",
            setup(builder) {
              builder.onLoad(
                { filter: /\/remote\/admission\.ts$/ },
                async ({ path }) => {
                  const contents = (await readFile(path, "utf8"))
                    .replace('"/usr/bin/python3"', JSON.stringify(driver))
                    .replace(
                      /export function muxExecutable\(\) \{[\s\S]*?\n\}/,
                      'export function muxExecutable() { return { inode: "fixture", sha256: "fixture" }; }',
                    );
                  return { contents, loader: "ts" };
                },
              );
              builder.onLoad(
                { filter: /\/remote\/control\.ts$/ },
                async ({ path }) => {
                  const source = await readFile(path, "utf8");
                  return {
                    loader: "ts",
                    contents: `${source.slice(0, source.indexOf("export async function inspectConnection"))}
                export async function inspectConnection() {
                  const value = process.env.TAUBE_OBSERVED;
                  return { connection: value === "observed" ? "open" : "none",
                    connectionErrorCode: value === "failed" ? "connection_check_failed" : null,
                    masterGeneration: value === "observed" ? value : null };
                }
              `,
                  };
                },
              );
            },
          },
        ],
      });
      expect(build.success).toBe(true);
      async function run(observed: string, live: string, args: string[]) {
        await writeFile(trace, "");
        const child = Bun.spawn([executable, join(outdir, "cli.js"), ...args], {
          env: {
            ...process.env,
            LOSOFT_TAUBE_HOME: home,
            SHELL: login,
            PATH: `${bin}:${process.env.PATH}`,
            TAUBE_TRACE: trace,
            TAUBE_OBSERVED: observed,
            TAUBE_LIVE: live,
          },
          stdout: "pipe",
          stderr: "pipe",
        });
        const [out, err, code] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        return { out, err, code, trace: await readFile(trace, "utf8") };
      }
      const list = (name: string) => [
        "sessions",
        "list",
        "--host",
        name,
        "--all",
        "--output",
        "json",
      ];
      expect(await run("observed", "observed", list("test"))).toMatchObject({
        code: 0,
        out: "[]\n",
        trace: "observed\n",
      });
      for (const [observed, live, expected] of [
        ["observed", "replacement", "observed\n"],
        ["observed", "", "observed\n"],
        ["none", "", ""],
        ["failed", "", ""],
      ]) {
        const result = await run(observed, live, list("test"));
        expect(result).toMatchObject({ code: 1, trace: expected });
        expect(JSON.parse(result.out).errorCode).toBe("connection_lost");
      }
      expect(await run("failed", "", list("legacy"))).toMatchObject({
        code: 0,
        trace: "legacy\n",
      });
      const checked = await run("observed", "observed", [
        "hosts",
        "check",
        "old",
        "--connected-only",
        "--master-generation",
        "observed",
        "--json",
      ]);
      expect(checked.code, checked.err + checked.out).toBe(0);
      expect(JSON.parse(checked.out).taube).toMatchObject({
        version: "0.7.9",
        status: "ready",
      });
      expect(checked.trace).toBe("observed\n");
      expect(
        await run("observed", "observed", ["hosts", "--passive", "--json"]),
      ).toMatchObject({ code: 0, trace: "" });
    } finally {
      await rm(home, { recursive: true, force: true });
      await rm(outdir, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "qualified connect retains keys only with consent and evidence from the approved SSH child",
  async () => {
    const root = resolve(import.meta.dir, "../..");
    const fixtures = join(root, "test/fixtures");
    const home = await mkdtemp(join(tmpdir(), "ta-"));
    await mkdir(join(root, "dist"), { recursive: true });
    const outdir = await mkdtemp(join(root, "dist", "mux-agent-"));
    try {
      const pinned = join(home, "pinned");
      const ambient = join(home, "ambient");
      await mkdir(pinned);
      await mkdir(ambient);
      for (const name of ["ssh", "ssh-add", "python3"]) {
        await writeFile(
          join(ambient, name),
          '#!/bin/sh\nprintf "ambient tool invoked\\n" >> "$FAKE_ROOT/ambient-calls"\nexit 1\n',
          { mode: 0o700 },
        );
      }
      await symlink(join(fixtures, "fake-ssh.cjs"), join(pinned, "ssh"));
      await symlink(
        join(fixtures, "fake-ssh-add.cjs"),
        join(pinned, "ssh-add"),
      );
      await writeFile(
        join(pinned, "python3"),
        `#!${Bun.which("python3")}\n${await readFile(join(fixtures, "fake-qualified-launch.py"), "utf8")}`,
        { mode: 0o700 },
      );
      const proc = await stat("/proc/self/exe", { bigint: true });
      const inode = `${proc.dev}:${proc.ino}`;
      const build = await Bun.build({
        entrypoints: [join(root, "src/cli.ts")],
        outdir,
        target: "node",
        packages: "external",
        define: { TAUBE_MUX_QUALIFICATION: "true" },
        plugins: [
          {
            name: "synthetic pinned route",
            setup(builder) {
              builder.onLoad(
                { filter: /remote\/admission\.ts$/ },
                async ({ path }) => {
                  const source = await readFile(path, "utf8");
                  return {
                    loader: "ts",
                    contents: source
                      .replaceAll("/usr/bin/", `${pinned}/`)
                      .replace(
                        /function detectCandidateRuntime\(\) \{[\s\S]*?\n\}/,
                        `function detectCandidateRuntime() { return { inode: ${JSON.stringify(inode)}, sha256: "fixture" }; }`,
                      ),
                  };
                },
              );
            },
          },
        ],
      });
      expect(build.success).toBe(true);
      const destination = "ssh://fixture@127.0.0.1:40261";
      const setDestination = (ssh: string) =>
        writeFile(
          join(home, "config.json"),
          JSON.stringify({ hosts: { test: { ssh } } }),
        );
      await setDestination("fixture");
      const hostile = join(home, "hostile-ssh-config");
      await writeFile(
        hostile,
        "Host *\n  AddKeysToAgent no\n  IdentityAgent none\n  HostName wrong.invalid\n",
      );
      const agentEnv = (mode?: string) => ({
        ...process.env,
        LOSOFT_TAUBE_HOME: home,
        PATH: `${ambient}:${process.env.PATH}`,
        FAKE_ROOT: home,
        FAKE_MASTER_PID: String(process.pid),
        FAKE_SSH_VERSION: "9.2p1",
        FAKE_MANAGED_INODE: inode,
        FAKE_SSH_CONFIG: hostile,
        FAKE_AGENT_AUTH: mode,
        SSH_AUTH_SOCK: join(home, "agent"),
      });
      const executable = ["node", join(outdir, "cli.js")];
      async function cli(args: string[], mode?: string) {
        const child = Bun.spawn([...executable, ...args], {
          env: agentEnv(mode),
          stdout: "pipe",
          stderr: "pipe",
        });
        return Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
      }
      const connect = [
        "hosts",
        "connect",
        "test",
        "--persist",
        "30m",
        "--no-check",
        "--json",
      ];
      const launches = join(home, "qualified-launches");
      const [rejected, rejection, rejectedExit] = await cli([
        ...connect,
        "--add-key",
      ]);
      expect(rejectedExit).toBe(1);
      expect(rejected).toBe("");
      expect(rejection).toContain("admission_unsupported");
      expect(await Bun.file(launches).exists()).toBe(false);
      await setDestination(destination);

      async function result(args: string[], mode?: string) {
        const [out, err, code] = await cli(args, mode);
        expect(code, err).toBe(0);
        return JSON.parse(out);
      }
      const disconnect = ["hosts", "disconnect", "test", "--json"];
      expect((await result(disconnect)).status).toBe("not_connected");
      expect(await result(connect)).toMatchObject({
        status: "connected",
        keyAgent: { status: "skipped" },
        keySetup: { status: "skipped" },
      });
      expect((await result(disconnect)).status).toBe("disconnected");
      expect(await result([...connect, "--add-key"])).toEqual({
        host: "test",
        persist: "30m",
        status: "connected",
        check: null,
        keyAgent: { status: "ready" },
        keySetup: { status: "skipped" },
      });
      expect(await result(["hosts", "--connected", "--json"])).toMatchObject({
        hosts: [
          expect.objectContaining({
            name: "test",
            connection: "open",
            masterGeneration: "fixture-generation",
          }),
        ],
      });
      expect(await result([...connect, "--add-key"])).toMatchObject({
        status: "already_connected",
        keyAgent: { status: "unknown" },
      });
      await writeFile(join(home, "agent-state"), "dead");
      expect(await result([...connect, "--add-key"])).toMatchObject({
        status: "already_connected",
        keyAgent: { status: "unavailable" },
      });
      await writeFile(join(home, "agent-state"), "empty");
      expect(
        (await readFile(launches, "utf8")).trim().split("\n"),
      ).toHaveLength(2);
      expect((await result(disconnect)).status).toBe("disconnected");
      expect(
        await result([...connect, "--add-key"], "supervisor"),
      ).toMatchObject({
        status: "connected",
        keyAgent: { status: "unknown" },
      });
      const recorded = (await readFile(launches, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(recorded.map((entry) => entry.idle)).toEqual([1800, 1800, 1800]);
      expect(recorded[0].argv).not.toContain("AddKeysToAgent=yes");
      expect(recorded[0].argv).not.toContain("-E");
      expect(recorded[1].argv).toContain("AddKeysToAgent=yes");
      expect(recorded[1].argv).toContain("-E");
      const configQueries = (
        await readFile(join(home, "config-queries"), "utf8")
      )
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(configQueries[0]).toEqual([
        recorded[1].argv[0],
        ...recorded[1].argv
          .slice(3)
          .filter(
            (value: string, index: number, argv: string[]) =>
              value !== "AddKeysToAgent=yes" &&
              argv[index + 1] !== "AddKeysToAgent=yes",
          ),
      ]);
      expect(await Bun.file(join(home, "ambient-calls")).exists()).toBe(false);
      expect(recorded[1].argv).not.toContain("ForwardAgent=yes");
      expect((await result(disconnect)).status).toBe("disconnected");
      for (const [answer, status] of [
        ["", "skipped"],
        ["yes", "ready"],
      ]) {
        let output = "";
        let answered = false;
        const offer = "Keep the key for test in the SSH agent? [y/N]";
        const child = Bun.spawn([...executable, ...connect], {
          env: agentEnv(),
          timeout: 15_000,
          terminal: {
            data(terminal, bytes) {
              output += Buffer.from(bytes).toString();
              if (!answered && output.includes(offer)) {
                answered = true;
                terminal.write(`${answer}\r`);
              }
            },
          },
        });
        try {
          expect(await child.exited, output).toBe(0);
          expect(output.split(offer)).toHaveLength(2);
          const json = output
            .split(/\r?\n/)
            .find((line) => line.startsWith('{"host"'));
          expect(JSON.parse(json ?? "").keyAgent).toEqual({ status });
        } finally {
          child.terminal?.close();
        }
        expect((await result([...disconnect, "--force"])).status).toBe(
          "disconnected",
        );
      }
    } finally {
      await rm(home, { recursive: true, force: true });
      await rm(outdir, { recursive: true, force: true });
    }
  },
);
