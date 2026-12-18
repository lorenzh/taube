import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  managedSshArgs,
  matchesCandidateImage,
  muxDriverParts,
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

test("the composed driver program ends with its only entry point part", async () => {
  const dir = resolve(import.meta.dir, "../../src/remote");
  const guard = 'if __name__ == "__main__"';
  const parts = await Promise.all(
    muxDriverParts.map(async (part) => ({
      part,
      entry: (await readFile(join(dir, part), "utf8")).includes(guard),
    })),
  );
  expect(parts.filter(({ entry }) => entry).map(({ part }) => part)).toEqual(
    muxDriverParts.slice(-1),
  );
});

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
      const [executable, ...argv] = managedSshArgs("ssh://127.0.0.1:40261");
      const safe = await effective([executable, "-G", ...argv]);
      expect(safe).toContain("hostname 127.0.0.1");
      expect(safe).toContain("port 40261");
      expect(safe).toContain("forkafterauthentication no");
      expect(safe).toContain("controlpersist no");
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
