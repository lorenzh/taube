import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { configIdentity } from "../../src/remote/control.ts";
import { useCliTestTimeout } from "../fixtures/timeouts.ts";

useCliTestTimeout();

test.skipIf(process.platform !== "linux")(
  "qualification CLI admits only through the guarded driver",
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
        define: { TAUBE_MUX_QUALIFICATION: "true" },
      });
      expect(build.success).toBe(true);
      const calls = join(home, "calls");
      await writeFile(
        join(home, "config.json"),
        JSON.stringify({ hosts: { test: { ssh: "fixture" } } }),
      );
      await writeFile(
        join(home, "ssh-bin"),
        `#!/bin/sh
printf '%s\\n' "$*" >> "$TAUBE_FIXTURE_CALLS"
if [ "$1" = -V ]; then printf '%s\\n' "OpenSSH_\${TAUBE_FIXTURE_VERSION} lab" >&2; exit 0; fi
exit 90
`,
        { mode: 0o700 },
      );
      const bin = join(home, "bin");
      await mkdir(bin);
      await writeFile(join(bin, "ssh"), await readFile(join(home, "ssh-bin")), {
        mode: 0o700,
      });
      function invoke(version: string, ...args: string[]) {
        return Bun.spawn(["node", join(outdir, "cli.js"), ...args], {
          env: {
            ...process.env,
            LOSOFT_TAUBE_HOME: home,
            PATH: `${bin}:${process.env.PATH}`,
            TAUBE_FIXTURE_CALLS: calls,
            TAUBE_FIXTURE_VERSION: version,
          },
          stdout: "pipe",
          stderr: "pipe",
        });
      }
      async function cli(version: string, ...args: string[]) {
        const child = invoke(version, ...args);
        const [out, err, code] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        expect(out, err).not.toBe("");
        return [JSON.parse(out), code] as const;
      }
      const [unsupported] = await cli("9.6p1", "hosts", "--passive", "--json");
      expect(unsupported.capabilities.generationBoundSessions).toBe(false);
      const [inventory] = await cli("9.2p1", "hosts", "--passive", "--json");
      expect(inventory.capabilities.generationBoundSessions).toBe(true);
      await writeFile(calls, "");
      const [failure, exit] = await cli(
        "9.2p1",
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
      expect(exit).toBe(1);
      expect(failure).toEqual({
        errorCode: "connection_lost",
        fix: { argv: ["taube", "hosts", "connect", "test"], runOn: "local" },
      });
      expect(await readFile(calls, "utf8")).toBe("");
      const startup = invoke("9.2p1", "hosts", "connect", "test", "--json");
      const [, diagnostic, code] = await Promise.all([
        new Response(startup.stdout).text(),
        new Response(startup.stderr).text(),
        startup.exited,
      ]);
      expect(code).toBe(1);
      expect(diagnostic).toContain("detached SSH master did not become ready");
      const launch = (await readFile(calls, "utf8"))
        .split("\n")
        .find((line) => line.includes("-MN"));
      expect(launch?.split(" ")).toContain("ControlPersist=no");
      expect(launch?.split(" ")).toContain("ForkAfterAuthentication=no");
      expect(launch?.split(" ")).not.toContain("-f");
      expect(launch?.split(" ")).not.toContain("ControlMaster=yes");
      await writeFile(calls, "");
      await writeFile(
        join(home, "config.json"),
        JSON.stringify({
          hosts: {
            test: {
              ssh: "fixture",
              command: ["node", join(root, "dist/cli.js")],
            },
          },
        }),
      );
      const outcome = join(home, "receiver-exit");
      await writeFile(
        join(bin, "python3"),
        `#!${Bun.which("python3")}
import json, os, pathlib, subprocess, sys
if len(sys.argv) < 6:
    sys.exit(0)
assert sys.argv[5] == "relay"
request = json.loads(sys.argv[6])
if "_mux-operation-v1" in request["command"]:
    assert "PATH=" in request["command"] and "checked login" in request["command"]
else:
    assert "taube-probe" in request["command"]
receiver = subprocess.Popen("exec env " + request["command"], shell=True)
os.write(3, b"started\\n")
code = receiver.wait()
pathlib.Path(${JSON.stringify(outcome)}).write_text(str(code))
sys.exit(1 if code else 0)
`,
        { mode: 0o700 },
      );
      const [checkFailure, checkExit] = await cli(
        "9.2p1",
        "hosts",
        "check",
        "test",
        "--connected-only",
        "--master-generation",
        "fixture",
        "--json",
      );
      expect(checkExit).toBe(1);
      expect(checkFailure.errorCode).toBe("connection_lost");
      const harness = join(outdir, "probe.ts");
      await writeFile(
        harness,
        `
        import { productionProbe } from ${JSON.stringify(join(root, "src/remote/probe-route.ts"))};
        const result = await productionProbe({
          host: "test", config: { ssh: "fixture" }, generation: "fixture", deadline: Date.now() + 3000,
        }, "printf admitted");
        console.log(JSON.stringify(result));
      `,
      );
      const probe = await Bun.build({
        entrypoints: [harness],
        outdir,
        target: "node",
        packages: "external",
        define: { TAUBE_MUX_QUALIFICATION: "true" },
      });
      expect(probe.success).toBe(true);
      const shell = Bun.spawn(["node", join(outdir, "probe.js")], {
        env: {
          ...process.env,
          LOSOFT_TAUBE_HOME: home,
          PATH: `${bin}:${process.env.PATH}`,
        },
        stdout: "pipe",
        stderr: "inherit",
      });
      expect(await new Response(shell.stdout).json()).toMatchObject({
        stdout: "admitted",
        code: 0,
      });
      expect(await shell.exited).toBe(0);
      expect(await readFile(calls, "utf8")).toBe("");
      const config = {
        ssh: "fixture",
        command: ["node", join(root, "dist/cli.js")],
      };
      const checkedAt = new Date().toISOString();
      const configHash = configIdentity(config);
      await mkdir(join(home, "hosts"), { recursive: true });
      const planFile = join(home, "hosts/test.json");
      await writeFile(
        planFile,
        JSON.stringify({
          schemaVersion: 1,
          ssh: "fixture",
          configHash,
          checkedAt,
          platform: "Linux",
          loginPath: `${home}/checked login's bin:${process.env.PATH}`,
          command: [Bun.which("node"), config.command[1]],
          source: "configured",
          taubeVersion: "0.8.0",
          node: process.version,
        }),
        { mode: 0o600 },
      );
      await writeFile(
        `${planFile}.scope`,
        JSON.stringify({
          generation: "fixture",
          checkedAt,
          configHash,
          readOnly: true,
        }),
        { mode: 0o600 },
      );
      const watch = invoke(
        "9.2p1",
        "sessions",
        "watch",
        "--all",
        "--host",
        "test",
        "--connected-only",
        "--master-generation",
        "fixture",
        "--output",
        "json",
      );
      try {
        const reader = watch.stdout.getReader();
        const snapshot = await reader.read();
        reader.releaseLock();
        if (snapshot.done)
          throw new Error(await new Response(watch.stderr).text());
        expect(new TextDecoder().decode(snapshot.value)).toContain(
          '"type":"snapshot"',
        );
        watch.kill("SIGTERM");
        expect(await watch.exited).toBe(1);
        expect(Number(await readFile(outcome, "utf8"))).toBe(-15);
        expect(await readFile(calls, "utf8")).toBe("");
      } finally {
        if (watch.exitCode === null) watch.kill();
        await watch.exited;
      }
    } finally {
      await rm(home, { recursive: true, force: true });
      await rm(outdir, { recursive: true, force: true });
    }
  },
);
