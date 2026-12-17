import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import manifest from "../package.json" with { type: "json" };
import { commandHelp } from "../src/cli.ts";
import { detectedCallerEnv, noCaller } from "./fixtures/caller-env.ts";
import { scaled, useCliTestTimeout } from "./fixtures/timeouts.ts";

useCliTestTimeout();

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

function startCli(args: string[], input = "", env?: NodeJS.ProcessEnv) {
  return Bun.spawn(
    [
      node,
      "--disable-warning=ExperimentalWarning",
      "--experimental-strip-types",
      cli,
      ...args,
    ],
    {
      cwd: temporary,
      env: {
        ...process.env,
        ...detectedCallerEnv,
        TAUBE_DISPATCHER: "cli-fixture",
        HOME: temporary,
        USERPROFILE: temporary,
        LOSOFT_TAUBE_HOME: join(temporary, "state"),
        ...env,
      },
      timeout: scaled(30_000),
      killSignal: "SIGKILL",
      stdin: new Blob([input]),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
}
async function runCli(args: string[], input?: string, env?: NodeJS.ProcessEnv) {
  const child = startCli(args, input, env);
  const [status, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { status, out, err };
}
const dispatch = (id: string) => ["dispatch", id, "--cwd", workspace];

test("caller preflight uses the effective dispatch output", async () => {
  const home = await mkdtemp(join(temporary, "preflight-"));
  await writeFile(
    join(home, "config.json"),
    JSON.stringify({
      defaults: { output: "json", targets: { codex: { output: "text" } } },
    }),
  );
  const cases = [
    ["claude", [], "json"],
    ["codex", [], "text"],
    ["codex", ["--output", "json"], "json"],
    ["claude", ["--output", "text"], "text"],
  ] as const;
  for (const [target, flags, output] of cases) {
    const { status, out, err } = await runCli(
      ["dispatch", target, "--prompt", "hi", ...flags],
      "",
      { ...noCaller, LOSOFT_TAUBE_HOME: home },
    );
    expect(status).toBe(1);
    expect(err).toContain("caller_required");
    if (output === "text") expect(out).toBe("");
    else
      expect(JSON.parse(out)).toMatchObject({
        status: "failed",
        errorCode: "caller_required",
        promptDelivered: false,
        failure: { code: "caller_required" },
        sessionId: null,
      });
  }
});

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
  ]);
});

const sessionCommands = [
  "list",
  "watch",
  "turns",
  "wait",
  "send",
  "compact",
  "stop",
  "resume",
  "continue",
  "prune",
  "permission",
  "permissions",
];

function usageLines(output: string) {
  return output.split("\n").filter((line) => line.startsWith("  taube "));
}

test.each(sessionCommands)(
  "sessions %s prints its own help for both flags",
  async (command) => {
    const [long, short] = await Promise.all(
      ["--help", "-h"].map((flag) => runCli(["sessions", command, flag])),
    );
    expect(short).toEqual(long);
    expect(long.status).toBe(0);
    expect(long.err).toBe("");
    const usage = usageLines(long.out);
    expect(usage.length).toBeGreaterThan(0);
    const name = command === "list" ? "[list]" : command;
    expect(
      usage.every((line) => line.startsWith(`  taube sessions ${name} `)),
    ).toBe(true);
    expect(usage).toEqual(commandHelp[`sessions ${command}`].usage);
    expect(long.out).toContain("-h, --help");
  },
);

test("global help forms agree and every usage line belongs to exactly one command entry", async () => {
  const global = await runCli(["--help"]);
  for (const args of [[], ["-h"], ["sessions", "--help"], ["sessions", "-h"]]) {
    expect(await runCli(args)).toEqual(global);
  }
  const lines = usageLines(global.out);
  const owned = Object.values(commandHelp).flatMap((entry) => entry.usage);
  expect(new Set(owned).size).toBe(owned.length);
  expect(lines.sort()).toEqual(owned.sort());
});

const remoteCommandHelp = [
  "taube hosts [--passive] [--connected] [--json]",
  "taube hosts connect NAME",
  "taube hosts disconnect NAME",
  "taube host-info [--json]",
];
const remoteFlagHelp = [
  "--host NAME",
  "--host-label",
  "--host-wait-ms",
  "--repo URL --ref REF",
];

test.each([
  { args: ["--help"], entries: [...remoteCommandHelp, ...remoteFlagHelp] },
  { args: ["hosts", "--help"], entries: remoteCommandHelp.slice(0, 3) },
  { args: ["host-info", "--help"], entries: remoteCommandHelp.slice(3) },
  { args: ["dispatch", "--help"], entries: remoteFlagHelp },
  { args: ["surfaces", "--help"], entries: ["--host NAME"] },
])(
  "help marks remote entry points as Experimental ($args)",
  async ({ args, entries }) => {
    const { status, out, err } = await runCli([...args]);
    expect(status).toBe(0);
    expect(err).toBe("");
    for (const entry of entries) {
      const line = out
        .split("\n")
        .find((line) => line.trimStart().startsWith(entry));
      expect(line, entry).toContain("Experimental");
    }
  },
);

test("help and invalid invocations", async () => {
  const { out } = await runCli(["--help"]);
  expect(out).toContain("taube dispatch");
  expect(out).toContain("taube --print-home");
  expect(out).toContain("taube surfaces [--full] [--models [--cwd DIR]]");
  expect(out).toContain(
    "taube surfaces <target> --models [--cwd DIR] [--full]",
  );
  expect(out).toContain("Use --full if you read targets[].registry.");
  expect(out).toContain("Installed adapters appear in taube surfaces.");
  expect(out).toContain("LOSOFT_TAUBE_HOME");
  expect(out).not.toContain("LOSOFT_TABE_HOME");
  for (const args of [
    ["surfaces", "missing", "--models"],
    ["surfaces", "codex", "claude", "--models"],
    ["surfaces", "--cwd", workspace],
    ["dispatch", "invalid"],
    [...dispatch("codex"), "--model"],
    [...dispatch("claude"), "--approve-all"],
    dispatch("grok"),
  ]) {
    expect((await runCli(args)).status).not.toBe(0);
  }
});
test.each([
  ["adapters", "taube adapters add <id> [--argv <cmd> [args...]]"],
  ["adapters list", "taube adapters add <id> [--argv <cmd> [args...]]"],
  [
    "registry",
    "taube registry add <id> [--argv <cmd> [args...]] or taube registry remove <id>",
  ],
  [
    "registry list",
    "taube registry add <id> [--argv <cmd> [args...]] or taube registry remove <id>",
  ],
])("%s points to surfaces after the usage line", async (command, usage) => {
  expect(await runCli(command.split(" "))).toEqual({
    status: 1,
    out: "",
    err: `taube: Usage: ${usage}\nInstalled adapters appear in taube surfaces. Browse the catalog with taube surfaces --registry.\n`,
  });
});

test.each(["--registry", "--caller"])(
  "surfaces rejects --full with %s",
  async (mode) => {
    expect(await runCli(["surfaces", mode, "--full"])).toEqual({
      status: 1,
      out: "",
      err: `taube: Usage: taube surfaces ${mode}\n`,
    });
  },
);
test("the version flags print the package version", async () => {
  for (const flag of ["--version", "-V"]) {
    expect(await runCli([flag])).toEqual({
      status: 0,
      out: `${manifest.version}\n`,
      err: "",
    });
  }
});

test(
  "--print-home prints one resolved path without creating state",
  async () => {
    const entries = await readdir(temporary);
    for (const [canonical, legacy, expected] of [
      [join(temporary, "absolute home"), undefined, "absolute home"],
      ["relative home", "ignored legacy home", "relative home"],
      [undefined, "legacy home", "legacy home"],
      [" \t", "legacy home", "legacy home"],
      [undefined, undefined, ".taube"],
    ] as const) {
      expect(
        await runCli(["--print-home"], "", {
          ...noCaller,
          TAUBE_DISPATCHER: undefined,
          LOSOFT_TAUBE_HOME: canonical,
          LOSOFT_TABE_HOME: legacy,
        }),
      ).toEqual({ status: 0, out: `${join(temporary, expected)}\n`, err: "" });
    }
    expect(await readdir(temporary)).toEqual(entries);
  },
  scaled(15_000),
);

test("an unknown command lists every command and global flag", async () => {
  expect(await runCli(["bogus"])).toEqual({
    status: 1,
    out: "",
    err: "taube: Expected registry, adapters, install, surfaces, auth, config, sessions, workflow or dispatch, or the flag --version or --print-home. See taube --help.\n",
  });
});

test("--print-home rejects extra arguments and multiline output", async () => {
  const extra = await runCli(["--print-home", "--help"]);
  expect(extra).toEqual({
    status: 1,
    out: "",
    err: "taube: Usage: taube --print-home\n",
  });
  const multiline = await runCli(["--print-home"], "", {
    LOSOFT_TAUBE_HOME: "home\nsecond line",
  });
  expect(multiline).toMatchObject({
    status: 1,
    out: "",
    err: expect.stringContaining("without line breaks"),
  });
});

describe("dispatch", () => {
  test.each([
    ["both set", " canonical home ", "old", " canonical home "],
    ["canonical alone", "canonical-only", undefined, "canonical-only"],
    ["legacy alone", undefined, " legacy home ", " legacy home "],
    ["blank canonical", " \t", "legacy", "legacy"],
    ["both blank", "", " \t", ".taube"],
    ["both unset", undefined, undefined, ".taube"],
  ] as const)(
    "state directory with %s",
    async (_, canonical, legacy, expected) => {
      const { status, out, err } = await runCli(
        dispatch("codex"),
        "check home",
        {
          LOSOFT_TAUBE_HOME: canonical,
          LOSOFT_TABE_HOME: legacy,
        },
      );
      expect({ status, err }).toEqual({ status: 0, err: "" });
      const home = join(temporary, expected);
      const reply = JSON.parse(out);
      expect(reply).toMatchObject({ taubeHome: home, hasLegacyHome: false });
      expect(
        await Bun.file(
          join(home, "sessions", `${reply.dispatcher}.json`),
        ).exists(),
      ).toBe(true);
      if (legacy?.trim() && legacy !== expected)
        await expect(readdir(join(temporary, legacy))).rejects.toHaveProperty(
          "code",
          "ENOENT",
        );
    },
  );

  test(
    "two isolated homes keep records and turns for the same request ID",
    async () => {
      const homes = [
        join(temporary, "canonical isolated"),
        join(temporary, "legacy isolated"),
      ];
      const args = [...dispatch("codex"), "--request-id", "shared"];
      const results = await Promise.all([
        runCli(args, "canonical prompt", {
          LOSOFT_TAUBE_HOME: homes[0],
          LOSOFT_TABE_HOME: homes[1],
        }),
        runCli(args, "legacy prompt", {
          LOSOFT_TAUBE_HOME: undefined,
          LOSOFT_TABE_HOME: homes[1],
        }),
      ]);
      expect(results.map(({ status, err }) => ({ status, err }))).toEqual([
        { status: 0, err: "" },
        { status: 0, err: "" },
      ]);
      const replies = results.map(({ out }) => JSON.parse(out));
      for (const [index, home] of homes.entries()) {
        const { dispatcher: id } = replies[index];
        expect(replies[index]).toMatchObject({
          taubeHome: home,
          hasLegacyHome: false,
        });
        const env = {
          LOSOFT_TAUBE_HOME: home,
          LOSOFT_TABE_HOME: undefined,
        };
        const list = await runCli(["sessions", "--all"], "", env);
        expect(list.status, list.err).toBe(0);
        expect(
          JSON.parse(list.out).sessions.map(
            (session: { id: string }) => session.id,
          ),
        ).toEqual([id]);
        const history = await runCli(
          ["sessions", "turns", "--request-id", "shared"],
          "",
          env,
        );
        expect(history.status, history.err).toBe(0);
        expect(JSON.parse(history.out).turns).toMatchObject([
          { prompt: index === 0 ? "canonical prompt" : "legacy prompt" },
        ]);
      }
    },
    scaled(20_000),
  );

  test(
    "targets with effort options work with fresh sessions, including concurrent calls",
    async () => {
      const requests = ["codex", "claude", "grok", "codex"];
      const cases = await Promise.all(
        requests.map(async (id, index) => {
          const instruction =
            index % 2
              ? `\n  second line\n$HOME '\`' ${index}\n`
              : '["literal JSON"]';
          const model = index % 2 ? "alternate[effort=high]" : "alternate";
          const { status, out, err } = await runCli(
            [...dispatch(id), "--model", model, "--effort", "high"],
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
            model,
            [id === "claude" ? "effort" : "reasoning_effort"]: "high",
            ...(id === "claude" ? { mode: "default" } : {}),
          });
          return reply.sessionId;
        }),
      );
      expect(new Set(cases).size).toBe(requests.length);
    },
    scaled(35_000),
  );
  test(
    "unsupported model and effort fail before a prompt",
    async () => {
      for (const option of ["--model", "--effort"]) {
        const { status, err, out } = await runCli(
          [...dispatch("codex"), option, "missing"],
          "request",
        );
        expect(status).not.toBe(0);
        expect(err.length).toBeGreaterThan(0);
        if (option === "--model")
          expect(err).toContain('"alternate[effort=high]"');
        expect(out).toBe("");
      }
    },
    scaled(20_000),
  );
  test("permission denied through a pipe fails visibly", async () => {
    const { status, err, out } = await runCli(dispatch("grok"), "permission");
    expect(status).not.toBe(0);
    expect(out).toBe("");
    expect(err).toContain("edit / Write file");
    expect(err).toContain("permission_required target=grok");
    expect(err).not.toContain("PRIVATE");
  });
  test.each(["foreground", "detached"])(
    "%s Claude Bash failure records the earlier tool name and omits the command",
    async (mode) => {
      const requestId = `permission-${mode}`;
      const run = await runCli([
        ...dispatch("claude"),
        "--accept-edits",
        "--output",
        "json",
        "--request-id",
        requestId,
        "--prompt",
        "permission by id",
        ...(mode === "detached" ? ["--detach"] : []),
      ]);
      const failure = {
        code: "permission_required",
        toolKind: "execute",
        toolName: "Bash",
        acpErrorCode: -32042,
      };
      const expected = {
        target: "claude",
        requestId,
        failure,
        status: "failed",
        exitCode: 1,
      };
      const envelope = JSON.parse(run.out);
      if (mode === "detached") {
        expect(run.status).toBe(0);
        expect(run.err).toBe("");
        expect(envelope.status).toBe("registered");
      } else {
        expect(run.status).toBe(1);
        expect(envelope).toMatchObject({
          ...expected,
          text: "",
          error: expect.stringContaining("requested permission"),
        });
        expect(run.err).toContain(requestId);
      }
      const waited = await runCli([
        "sessions",
        "wait",
        envelope.sessionId,
        "--timeout-ms",
        "5000",
      ]);
      expect(waited.status).toBe(0);
      expect(JSON.parse(waited.out).sessions[0]).toMatchObject(expected);
      expect(run.out + run.err + waited.out).not.toContain("PRIVATE");
    },
    scaled(20_000),
  );
  test(
    "detached Claude prompt runs in the requested native mode",
    async () => {
      const receipt = await runCli([
        ...dispatch("claude"),
        "--detach",
        "--accept-edits",
        "--prompt",
        "test",
      ]);
      expect(receipt.status).toBe(0);
      const waited = await runCli([
        "sessions",
        "wait",
        JSON.parse(receipt.out).sessionId,
        "--include-response",
        "--timeout-ms",
        "5000",
      ]);
      const [session] = JSON.parse(waited.out).sessions;
      expect(session.status).toBe("completed");
      expect(JSON.parse(session.response).selections.mode).toBe("acceptEdits");
    },
    scaled(20_000),
  );
  test(
    "partial output survives cancelled and truncated turns",
    async () => {
      for (const reason of ["cancelled", "max_tokens"]) {
        const { status, err, out } = await runCli(dispatch("claude"), reason);
        expect(status).toBe(reason === "cancelled" ? 130 : 1);
        expect(out).toBe("partial");
        expect(err).toContain(reason);
      }
    },
    scaled(15_000),
  );
  test(
    "a signal to taube interrupts its own prompt",
    async () => {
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
    },
    scaled(15_000),
  );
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
  scaled(15_000),
);

test("dispatch identifies the target that needs a new login", async () => {
  const { status, out, err } = await runCli(dispatch("grok"), "request", {
    TAUBE_FIXTURE_SIGNED_OUT: "1",
  });
  expect(status).toBe(1);
  expect(out).toBe("");
  expect(err).toContain("Sign in to grok");
});

test(
  "permission commands distinguish invalid sessions from missing channels",
  async () => {
    for (const [id, message] of [
      ["invalid-id", "Expected a Taube session ID."],
      [
        "40000000-0000-4000-8000-000000000001",
        "No live permission channel in this caller and dispatcher scope. The job may have finished, may not have started, or may not use caller permissions.",
      ],
    ]) {
      const result = await runCli(["sessions", "permissions", id]);
      expect(result).toEqual({
        status: 1,
        out: "",
        err: `taube: ${message}\n`,
      });
    }
  },
  scaled(15_000),
);

async function findRunningSession(requestId: string) {
  const { out } = await runCli(["sessions", "list", "--status", "running"]);
  return JSON.parse(out).sessions.find(
    (s: { requestId?: string }) => s.requestId === requestId,
  )?.id as string | undefined;
}

async function pendingPermission(sessionId: string) {
  const list = await runCli(["sessions", "permissions", sessionId]);
  if (list.status !== 0) return undefined;
  const [pending] = JSON.parse(list.out).requests;
  return pending as { requestId: string } | undefined;
}

async function waitForPendingPermission(requestId: string) {
  let sessionId: string | undefined;
  let pending: { requestId: string } | undefined;
  const deadline = Date.now() + 15_000;
  while (!pending && Date.now() < deadline) {
    sessionId ??= await findRunningSession(requestId);
    if (sessionId) pending = await pendingPermission(sessionId);
    if (!pending) await Bun.sleep(20);
  }
  if (!pending || !sessionId) throw new Error("Missing pending permission");
  return { sessionId, pending };
}

async function expectRejectedPermissionAnswers(
  sessionId: string,
  decision: string[],
) {
  const [unknown, unoffered] = await Promise.all([
    runCli([
      "sessions",
      "permission",
      sessionId,
      "40000000-0000-4000-8000-000000000002",
      "--cancel",
    ]),
    runCli([...decision.slice(0, -1), "not-offered"]),
  ]);
  expect(unknown).toEqual({
    status: 1,
    out: "",
    err: "taube: Permission request is unknown or has expired.\n",
  });
  expect(unoffered).toEqual({
    status: 1,
    out: "",
    err: "taube: That option was not offered for this permission request.\n",
  });
}

interface ForegroundJob {
  child: ReturnType<typeof startCli>;
  output: Promise<string>;
  errors: Promise<string>;
  sessionId: string;
  decision: string[];
}

async function expectStoppedForeground(
  { child, output, errors, sessionId, decision }: ForegroundJob,
  result: Awaited<ReturnType<typeof runCli>>,
) {
  expect(JSON.parse(result.out)).toEqual({
    sessionId,
    status: "stopping",
  });
  expect(await child.exited, await errors).toBe(130);
  const interrupted = { status: "interrupted", exitCode: 130 };
  expect(JSON.parse(await output)).toMatchObject({
    sessionId,
    ...interrupted,
    text: JSON.stringify({ outcome: "cancelled" }),
  });
  const waited = await runCli([
    "sessions",
    "wait",
    sessionId,
    "--timeout-ms",
    "5000",
  ]);
  expect(waited.status, waited.err).toBe(0);
  expect(JSON.parse(waited.out).sessions).toMatchObject([
    { id: sessionId, ...interrupted },
  ]);
  expect((await runCli(decision)).status).toBe(1);
}

async function expectAllowedForeground({
  child,
  output,
  errors,
  sessionId,
}: ForegroundJob) {
  expect(await child.exited, await errors).toBe(0);
  expect(JSON.parse(await output)).toMatchObject({
    sessionId,
    status: "completed",
    text: JSON.stringify({ outcome: "selected", optionId: "allow_once" }),
  });
  const probe = ["sessions", "permissions", sessionId, "--report-finished"];
  expect(await runCli(probe)).toEqual({
    status: 0,
    out: '{"finished":true}\n',
    err: "",
  });
  for (const wrongScope of [
    { TAUBE_DISPATCHER: "different-dispatcher" },
    { GROK_SESSION_ID: "different-caller" },
  ]) {
    const result = await runCli(probe, "", wrongScope);
    expect(result.status).toBe(1);
    expect(result.out).toBe("");
    expect(result.err).toContain("No live permission channel");
  }
}

test.each(["allow", "stop"])(
  "foreground caller permission preserves the single JSON envelope on %s",
  async (action) => {
    const requestId = `foreground-permission-${action}`;
    const child = startCli(
      [
        ...dispatch("codex"),
        "--request-id",
        requestId,
        "--permission-mode",
        "caller",
        "--output",
        "json",
      ],
      action === "stop" ? "stop caller permission" : "caller permission",
    );
    const output = new Response(child.stdout).text();
    const errors = new Response(child.stderr).text();
    try {
      const { sessionId, pending } = await waitForPendingPermission(requestId);
      const turns = await runCli(["sessions", "turns", sessionId]);
      expect(turns.status, turns.err).toBe(0);
      expect(JSON.parse(turns.out).permissionPending).toBe(true);
      const decision = [
        "sessions",
        "permission",
        sessionId,
        pending.requestId,
        "--option",
        "allow_once",
      ];
      if (action === "allow")
        await expectRejectedPermissionAnswers(sessionId, decision);
      const result = await runCli(
        action === "stop" ? ["sessions", "stop", sessionId] : decision,
      );
      expect(result.status, result.err).toBe(0);
      const job = { child, output, errors, sessionId, decision };
      if (action === "stop") await expectStoppedForeground(job, result);
      else await expectAllowedForeground(job);
      expect(
        (await errors)
          .split("\n")
          .filter((line) => line.includes("permission pending")),
      ).toEqual([
        `taube: permission pending. Run: taube sessions permissions ${sessionId}`,
      ]);
      const turnsAfter = await runCli(["sessions", "turns", sessionId]);
      expect(turnsAfter.status, turnsAfter.err).toBe(0);
      expect(JSON.parse(turnsAfter.out).permissionPending).toBeUndefined();
    } finally {
      if (child.exitCode === null) child.kill();
      await child.exited;
    }
  },
  scaled(40_000),
);
