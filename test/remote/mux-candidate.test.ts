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
