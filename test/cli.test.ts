import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import manifest from "../package.json" with { type: "json" };

const cli = resolve(import.meta.dir, "../src/cli.ts");
const node = Bun.which("node") ?? "node";
const peer = resolve(import.meta.dir, "../fixtures/agent.ts");
let temporary: string;
let workspace: string;

beforeAll(async () => {
  temporary = await mkdtemp(join(tmpdir(), "taube-test-"));
  workspace = join(temporary, "project with spaces");
  await mkdir(workspace);
  const targets = ["codex", "claude", "grok-build"];
  const agents = Object.fromEntries(
    targets.map((id) => [id, { argv: [process.execPath, peer, id] }]),
  );
  await writeFile(
    join(workspace, ".acpxrc.json"),
    JSON.stringify({ agents, defaultPermissions: "approve-reads" }),
  );
});
afterAll(() => rm(temporary, { recursive: true, force: true }));

function startCli(args: string[], input = "", env?: Record<string, string>) {
  return Bun.spawn(
    [
      node,
      "--disable-warning=ExperimentalWarning",
      "--experimental-strip-types",
      cli,
      ...args,
    ],
    {
      env: {
        ...process.env,
        ...env,
        HOME: temporary,
        LOSOFT_TABE_HOME: join(temporary, "state"),
      },
      timeout: 10_000,
      killSignal: "SIGKILL",
      stdin: new Blob([input]),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
}
async function runCli(
  args: string[],
  input?: string,
  env?: Record<string, string>,
) {
  const child = startCli(args, input, env);
  const [status, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { status, out, err };
}
const dispatch = (id: string) => ["dispatch", id, "--cwd", workspace];

test("discovery checks local launchers without executing or authenticating them", async () => {
  for (const name of ["grok", "agent"]) {
    const launcher = join(temporary, name);
    await writeFile(launcher, "#!/bin/sh\nexit 37\n");
    await chmod(launcher, 0o755);
  }
  const { status, out } = await runCli(["surfaces"], "", { PATH: temporary });
  expect(status).toBe(0);
  expect(
    JSON.parse(out).targets.map(
      (entry: {
        id: string;
        launcher: { onPath: boolean };
        authenticated: boolean;
        checkedAt: string | null;
      }) => [
        entry.id,
        entry.launcher.onPath,
        entry.authenticated,
        entry.checkedAt,
      ],
    ),
  ).toEqual([
    ["codex", false, false, null],
    ["claude", false, false, null],
    ["grok", true, false, null],
    ["cursor", false, false, null],
  ]);
});
test("help and invalid invocations", async () => {
  expect((await runCli(["--help"])).out).toContain("taube dispatch");
  for (const args of [
    ["dispatch", "invalid"],
    [...dispatch("codex"), "--model"],
    [...dispatch("claude"), "--approve-all"],
    dispatch("grok"),
  ]) {
    expect((await runCli(args)).status).not.toBe(0);
  }
});
test("the version flags print the package version", async () => {
  for (const flag of ["--version", "-V"]) {
    expect(await runCli([flag])).toEqual({
      status: 0,
      out: `${manifest.version}\n`,
      err: "",
    });
  }
});

describe("dispatch", () => {
  test("Cursor uses cursor-agent acp and selects advertised model variants", async () => {
    const bin = await mkdtemp(join(temporary, "cursor-bin-"));
    const launcher = join(bin, "cursor-agent");
    await writeFile(
      launcher,
      '#!/bin/sh\n[ "$#" -eq 1 ] && [ "$1" = acp ] || exit 64\nexec "$TEST_BUN" "$TEST_PEER" cursor\n',
      { mode: 0o755 },
    );
    const env = {
      PATH: [bin, process.env.PATH].join(delimiter),
      TEST_BUN: process.execPath,
      TEST_PEER: peer,
    };
    const { out } = await runCli(["surfaces"], "", env);
    expect(JSON.parse(out).targets).toContainEqual({
      id: "cursor",
      profile: "cursor",
      launcher: { command: "cursor-agent", onPath: true },
      authenticated: false,
      checkedAt: null,
      effortOption: null,
    });
    const model = "alternate[effort=high]";
    for (const args of [[], ["--model", model]]) {
      const instruction = "  review\n\n";
      const result = await runCli(
        [...dispatch("cursor"), ...args],
        instruction,
        env,
      );
      expect(result.status).toBe(0);
      expect(JSON.parse(result.out)).toMatchObject({
        target: "cursor",
        cwd: workspace,
        instruction,
        selections: { model: args.length ? model : "standard" },
      });
    }
    const missing = await runCli(
      [...dispatch("cursor"), "--model", "missing"],
      "request",
      env,
    );
    expect(missing.status).not.toBe(0);
    expect(missing.err).toContain("missing");
    expect(missing.out).toBe("");
  });
  test("Cursor declines separate effort before reading a prompt", async () => {
    const { status, out, err } = await runCli([
      ...dispatch("cursor"),
      "--effort",
      "high",
    ]);
    expect(status).not.toBe(0);
    expect(err).toContain("--effort");
    expect(err).toContain("--model");
    expect(out).toBe("");
  });
  test("targets with effort options work with fresh sessions, including concurrent calls", async () => {
    const requests = ["codex", "claude", "grok", "codex"];
    const cases = await Promise.all(
      requests.map(async (id, index) => {
        const instruction =
          index % 2
            ? `\n  second line\n$HOME '\`' ${index}\n`
            : '["literal JSON"]';
        const { status, out, err } = await runCli(
          [...dispatch(id), "--model", "alternate", "--effort", "high"],
          instruction,
          { CODEX_PATH: "custom-codex" },
        );
        expect({ status, err }).toEqual({ status: 0, err: "" });
        const reply = JSON.parse(out);
        expect(reply.target).toBe(id === "grok" ? "grok-build" : id);
        expect(reply.instruction).toBe(instruction);
        expect(reply.cwd).toBe(workspace);
        expect(reply.codexPath).toBe("custom-codex");
        expect(reply.selections).toEqual({
          model: "alternate",
          [id === "claude" ? "effort" : "reasoning_effort"]: "high",
        });
        return reply.sessionId;
      }),
    );
    expect(new Set(cases).size).toBe(requests.length);
  });
  test("unsupported model and effort fail before a prompt", async () => {
    for (const option of ["--model", "--effort"]) {
      const { status, err, out } = await runCli(
        [...dispatch("codex"), option, "missing"],
        "request",
      );
      expect(status).not.toBe(0);
      expect(err.length).toBeGreaterThan(0);
      expect(out).toBe("");
    }
  });
  test("permission denied through a pipe fails visibly", async () => {
    const { status, err } = await runCli(dispatch("grok"), "permission");
    expect(status).not.toBe(0);
    expect(err).toMatch(/permission/i);
  });
  test("partial output survives cancelled and truncated turns", async () => {
    for (const reason of ["cancelled", "max_tokens"]) {
      const { status, err, out } = await runCli(dispatch("claude"), reason);
      expect(status).toBe(reason === "cancelled" ? 130 : 1);
      expect(out).toBe("partial");
      expect(err).toContain(reason);
    }
  });
  test("a signal to taube interrupts its own prompt", async () => {
    const child = startCli(dispatch("grok"), "wait");
    const reader = child.stdout.getReader();
    try {
      expect(new TextDecoder().decode((await reader.read()).value)).toBe(
        "ready",
      );
    } finally {
      child.kill("SIGTERM");
      reader.releaseLock();
    }
    expect(await child.exited).toBe(143);
    expect(await new Response(child.stderr).text()).toContain("SIGTERM");
  }, 15_000);
});

test.each([
  ["exit before completion", ""],
  ["close stdout during a turn", "partial"],
])(
  "dispatch handles adapter failure: %s",
  async (input, partial) => {
    const { status, out, err } = await runCli(dispatch("claude"), input);
    expect(status).toBe(1);
    expect(out).toBe(partial);
    expect(err).not.toBe("");
  },
  15_000,
);

test("dispatch identifies the target that needs a new login", async () => {
  const { status, out, err } = await runCli(dispatch("grok"), "request", {
    TAUBE_FIXTURE_SIGNED_OUT: "1",
  });
  expect(status).toBe(1);
  expect(out).toBe("");
  expect(err).toContain("Sign in to grok");
});
