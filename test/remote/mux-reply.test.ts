import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { noCaller } from "../fixtures/caller-env.ts";
import { useCliTestTimeout } from "../fixtures/timeouts.ts";

useCliTestTimeout();
const root = resolve(import.meta.dir, "../..");
const id = "3254e3e3-741a-4056-8ca1-6ba779956ce1";
const queuedPrompt = "first line\nsecond 'line'";
const monitorReply = (session: string, dispatcher = "desk") => [
  "dispatch",
  "--session",
  session,
  "--dispatcher",
  dispatcher,
  "--detach",
  "--output",
  "json",
];

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "taube-mux-reply-"));
  const calls = join(home, "ssh-calls");
  await writeFile(calls, "");
  await writeFile(
    join(home, "ssh"),
    '#!/bin/sh\necho attempted >> "$TAUBE_TEST_SSH_CALLS"\nexit 90\n',
    { mode: 0o700 },
  );
  const scenario = join(home, "adapter.json");
  await writeFile(
    scenario,
    JSON.stringify({
      steps: [
        { prompt: "hold", text: "original", delayMs: 4800 },
        { prompt: queuedPrompt, text: "queued reply received" },
      ],
    }),
  );
  await writeFile(
    join(home, "config.json"),
    JSON.stringify({
      hosts: { lab: { ssh: "fixture" } },
      agents: {
        resumable: {
          argv: [
            "node",
            "--experimental-strip-types",
            join(root, "fixtures/resume-agent.ts"),
          ],
        },
        fixture: {
          argv: [
            "node",
            join(root, "dist/taube-test-acp.js"),
            "--scenario",
            scenario,
          ],
        },
      },
    }),
  );
  function invoke(argv: string[], input?: string) {
    const child = Bun.spawn(["node", join(root, "dist/cli.js"), ...argv], {
      cwd: home,
      env: {
        ...process.env,
        ...noCaller,
        LOSOFT_TAUBE_HOME: home,
        PATH: `${home}:${process.env.PATH}`,
        TAUBE_TEST_SSH_CALLS: calls,
        TAUBE_INHERITED_CALLER_SIGNALS: "{}",
        CODEX_THREAD_ID: "receiver-ambient",
        CLAUDE_CODE_SESSION_ID: "",
        GROK_SESSION_ID: "",
        TAUBE_DISPATCHER: "receiver-default",
      },
      stdin: input === undefined ? "ignore" : "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    if (input !== undefined && child.stdin) {
      child.stdin.write(`${JSON.stringify(input)}\n`);
      child.stdin.flush();
    }
    return Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
  }
  async function cli(...args: string[]) {
    const [exit, out, err] = await invoke(args);
    expect(exit, out + err).toBe(0);
    return JSON.parse(out);
  }
  function receiver(session: string, prompt: string, dispatcher?: string) {
    return invoke(
      [
        "_mux-operation-v1",
        ...monitorReply(session, dispatcher),
        "--caller-harness",
        "local-monitor",
        "--caller-session-id",
        "local-operator",
      ],
      prompt,
    );
  }
  return { calls, home, cli, invoke, receiver };
}

test("Monitor full-reply argv needs admission and rejects other dispatch forms locally", async () => {
  const f = await fixture();
  try {
    const route = [
      "--host",
      "lab",
      "--connected-only",
      "--master-generation",
      "fixture",
    ];
    const [exit, out] = await f.invoke([...monitorReply(id), ...route]);
    expect(exit).toBe(1);
    expect(JSON.parse(out)).toMatchObject({
      errorCode: "admission_unsupported",
      promptDelivered: false,
    });
    for (const argv of [
      [...monitorReply("not-an-id"), ...route],
      [...monitorReply(id), "--cwd", ".", ...route],
      [...monitorReply(id), "--prompt", "unexpected", ...route],
      [...monitorReply(id), "--permission-mode", "caller", ...route],
      [...monitorReply(id), ...route, "--host", "local"],
    ]) {
      const [code, stdout, stderr] = await f.invoke(argv);
      expect(code).toBe(1);
      expect(stdout + stderr).not.toContain("admission_unsupported");
    }
    const [receiverExit, , receiverError] = await f.invoke(
      [
        "_mux-operation-v1",
        ...monitorReply(id),
        "--alias",
        "alternate",
        "--caller-harness",
        "local-monitor",
        "--caller-session-id",
        "local-operator",
      ],
      "must not run",
    );
    expect(receiverExit).toBe(1);
    expect(receiverError).toContain("Unknown option '--alias'");
    expect(await readFile(f.calls, "utf8")).toBe("");
  } finally {
    await rm(f.home, { recursive: true, force: true });
  }
});

test("admitted receiver queues one multiline reply and creates one continuation from the selected run", async () => {
  const f = await fixture();
  try {
    const seed = await f.cli(
      "dispatch",
      "fixture",
      "--dispatcher",
      "desk",
      "--detach",
      "--output",
      "json",
      "--prompt",
      "hold",
    );
    for (let attempt = 0; attempt < 30; attempt++) {
      const { sessions } = await f.cli(
        "sessions",
        "list",
        "--dispatcher",
        "desk",
        "--output",
        "json",
      );
      if (
        sessions.some(
          (row: { id: string; status: string }) =>
            row.id === seed.sessionId && row.status === "running",
        )
      )
        break;
      await Bun.sleep(50);
    }
    const [queued, queuedOut, queuedErr] = await f.receiver(
      seed.sessionId,
      queuedPrompt,
    );
    expect(queued, queuedOut + queuedErr).toBe(0);
    expect(JSON.parse(queuedOut)).toMatchObject({
      sessionId: seed.sessionId,
      status: "queued",
      messageId: expect.any(String),
    });
    await f.cli(
      "sessions",
      "wait",
      seed.sessionId,
      "--dispatcher",
      "desk",
      "--timeout-ms",
      "12000",
    );
    const [turnCode, turns, turnError] = await f.invoke([
      "sessions",
      "turns",
      seed.sessionId,
      "--dispatcher",
      "desk",
    ]);
    expect(turnCode, turnError).toBe(0);
    const snapshot = JSON.parse(turns);
    expect(
      snapshot.turns.filter(
        (turn: { prompt: string }) => turn.prompt === queuedPrompt,
      ),
    ).toHaveLength(1);

    const [wrong, wrongOut, wrongErr] = await f.receiver(
      seed.sessionId,
      "do not deliver",
      "other",
    );
    expect(wrong).toBe(1);
    expect(wrongOut + wrongErr).toContain("not found in the selected scope");

    const completed = await f.cli(
      "dispatch",
      "resumable",
      "--dispatcher",
      "desk",
      "--output",
      "json",
      "--prompt",
      "original",
    );
    expect(completed.status).toBe("completed");
    const prompt = "continued\nwithout another connection";
    const [code, output, error] = await f.receiver(completed.sessionId, prompt);
    expect(code, output + error).toBe(0);
    const receipt = JSON.parse(output);
    expect(receipt).toMatchObject({
      status: "registered",
      resumedFromSessionId: completed.sessionId,
      dispatcher: "desk",
      target: "resumable",
    });
    const wait = await f.cli(
      "sessions",
      "wait",
      receipt.sessionId,
      "--dispatcher",
      "desk",
      "--include-response",
    );
    expect(wait.sessions[0].response).toContain(prompt);
    const { sessions } = await f.cli(
      "sessions",
      "list",
      "--dispatcher",
      "desk",
      "--output",
      "json",
    );
    expect(
      sessions.find((row: { id: string }) => row.id === receipt.sessionId),
    ).toMatchObject({
      caller: { host: "local-monitor", conversationId: "local-operator" },
    });

    const [stale, staleOut, staleErr] = await f.receiver(
      completed.sessionId,
      "stale",
    );
    expect(stale).toBe(1);
    expect(staleOut + staleErr).toContain("A newer run exists");
    expect(await readFile(f.calls, "utf8")).toBe("");
  } finally {
    await rm(f.home, { recursive: true, force: true });
  }
});
