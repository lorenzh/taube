import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  readFileSync,
  unlinkSync,
  watch,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const dir = process.argv[2];
if (existsSync(join(dir, "fail-initialize-once"))) {
  unlinkSync(join(dir, "fail-initialize-once"));
  process.exit(23);
}
let native = randomUUID() as string;
let mode = "auto";
let history: string[] = [];
let pending: number | undefined;
const checkedArtifact = "checked.txt";
const traceOrder = (event: string) =>
  appendFileSync(
    join(dir, "acp-order"),
    `${JSON.stringify({ event, native, mode })}\n`,
  );
let questionPrompt: number | undefined;
let callerServer: string | undefined;
const callerQuestion = join(dir, "caller-question.json");
const send = (data: object) =>
  console.log(JSON.stringify({ jsonrpc: "2.0", ...data }));
const modes = () => ({
  currentModeId: mode,
  availableModes: ["default", "auto", "acceptEdits"].map((id) => ({
    id,
    name: id,
  })),
});

async function supervisionReply(
  id: number | undefined,
  gate: "ready" | "decision",
) {
  const release = join(dir, `release-${gate}`);
  // Subscribe before checking the marker so either launch order works.
  await new Promise<void>((resolve) => {
    const watcher = watch(dir, check);
    function check() {
      if (!existsSync(release)) return;
      watcher.close();
      resolve();
    }
    check();
  });
  const result =
    gate === "ready"
      ? { status: "ready", artifact: checkedArtifact }
      : {
          status: "needs_decision",
          decision: "Retain the parser change or the formatter change?",
        };
  if (gate === "ready")
    writeFileSync(join(dir, checkedArtifact), "configuration checked\n");
  send({
    method: "session/update",
    params: {
      sessionId: native,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: JSON.stringify(result) },
      },
    },
  });
  send({ id, result: { stopReason: "end_turn" } });
}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === "permission") {
    appendFileSync(
      join(dir, "decisions"),
      `${JSON.stringify(JSON.parse(line).result)}\n`,
    );
    const approved = JSON.parse(line).result?.outcome?.optionId === "edit";
    if (approved && history.at(-1)?.startsWith("supervision permission\n")) {
      await supervisionReply(pending, "ready");
      continue;
    }
    if (approved)
      send({
        method: "session/update",
        params: {
          sessionId: native,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "fixture approved" },
          },
        },
      });
    send({
      id: pending,
      result: { stopReason: approved ? "end_turn" : "cancelled" },
    });
  }
  if (id === "caller-question") {
    send({ id: questionPrompt, result: { stopReason: "end_turn" } });
    questionPrompt = undefined;
    continue;
  }
  if (method === "initialize")
    send({
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          ...(existsSync(callerQuestion) && { mcpCapabilities: { acp: true } }),
          sessionCapabilities: { resume: {} },
        },
      },
    });
  if (method === "session/new") {
    traceOrder("new");
    callerServer = params.mcpServers.find(
      (server: { name: string }) => server.name === "taube-caller",
    )?.serverId;
    if (callerServer)
      send({
        id: "list-caller-tools",
        method: "mcp/message",
        params: {
          serverId: callerServer,
          requestId: "list-caller-tools",
          method: "tools/list",
        },
      });
    send({ id, result: { sessionId: native, modes: modes() } });
  }
  if (method === "session/load" || method === "session/resume") {
    native = params.sessionId;
    traceOrder("load");
    const fault = join(dir, "load-fault");
    const policy = existsSync(fault) ? readFileSync(fault, "utf8") : "";
    if (policy === "refuse") {
      send({
        id,
        error: { code: -32602, message: "Recorded history unavailable" },
      });
      continue;
    }
    if (policy === "wrong-id") {
      send({ id, result: { sessionId: randomUUID(), modes: modes() } });
      continue;
    }
    history = JSON.parse(readFileSync(join(dir, native), "utf8"));
    send({ id, result: { modes: modes() } });
  }
  if (method === "session/set_mode") {
    if (history.length && existsSync(join(dir, "unconfirmed-mode"))) {
      send({ id, result: {} });
      continue;
    }
    mode = params.modeId;
    traceOrder("mode");
    send({
      method: "session/update",
      params: {
        sessionId: native,
        update: { sessionUpdate: "current_mode_update", currentModeId: mode },
      },
    });
    send({ id, result: {} });
  }
  if (method === "session/prompt") {
    const prompt = params.prompt[0].text;
    if (params.sessionId !== native)
      throw Error("Unexpected native session ID.");
    traceOrder("prompt");
    if (
      callerServer &&
      (prompt === "request caller decision" ||
        prompt.startsWith(
          "request caller decision\n\nReturn JSON matching this schema:\n",
        ))
    ) {
      send({
        method: "session/update",
        params: {
          sessionId: native,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "provisional reply" },
          },
        },
      });
      questionPrompt = id;
      send({
        id: "caller-question",
        method: "mcp/message",
        params: {
          serverId: callerServer,
          requestId: "caller-question",
          method: "tools/call",
          params: {
            name: "ask_caller",
            arguments: JSON.parse(readFileSync(callerQuestion, "utf8")),
          },
        },
      });
      continue;
    }
    if (
      prompt.startsWith("Caller answer for question ") &&
      existsSync(join(dir, "omit-correlated-reply"))
    ) {
      send({ id, result: { stopReason: "end_turn" } });
      continue;
    }
    if (prompt === "hold" || prompt === "fault") {
      const idle = spawn(
        process.execPath,
        ["-e", "setTimeout(() => {}, 25000)"],
        { detached: true, stdio: "ignore" },
      );
      idle.unref();
      appendFileSync(
        join(dir, "pids"),
        `${JSON.stringify({
          dispatch: process.ppid,
          adapter: process.pid,
          descendant: idle.pid,
          owner: process.env.TAUBE_WORKFLOW_PROCESS_OWNER,
          session: process.env.TAUBE_PROCESS_OWNER,
        })}\n`,
      );
      if (prompt === "fault") process.exit(1);
      continue;
    }
    if (prompt === "await sibling") {
      for (let i = 0; i < 200 && !existsSync(join(dir, "pids")); i++)
        await new Promise((resolve) => setTimeout(resolve, 25));
    }
    if (prompt === "write snapshot fixture") {
      writeFileSync("tracked", "edited");
      writeFileSync("added", "new");
      writeFileSync("ignored", "ignored");
    }
    history.push(prompt);
    writeFileSync(join(dir, native), JSON.stringify(history));
    appendFileSync(
      join(dir, "trace"),
      `${JSON.stringify({
        pid: process.pid,
        native,
        mode,
        history,
        cwd: process.cwd(),
        inheritedStep: Object.hasOwn(process.env, "TAUBE_WORKFLOW_STEP"),
        depth: process.env.TAUBE_WORKFLOW_DEPTH,
        owner: process.env.TAUBE_WORKFLOW_PROCESS_OWNER,
        session: process.env.TAUBE_PROCESS_OWNER,
      })}\n`,
    );
    if (
      prompt.startsWith("supervision decision\n") ||
      prompt.startsWith("supervision ready\n")
    ) {
      await supervisionReply(
        id,
        prompt.startsWith("supervision decision\n") ? "decision" : "ready",
      );
      continue;
    }
    if (
      prompt.startsWith("PAUSE_FOCUSED") ||
      prompt.startsWith("unfinished element") ||
      (prompt.startsWith("Correct") &&
        history[0].startsWith("pause correction") &&
        history.length === 2)
    ) {
      send({ id, result: { stopReason: "max_tokens" } });
      continue;
    }
    if (
      prompt.startsWith("git add ") ||
      prompt === "request permission" ||
      prompt.startsWith("supervision permission\n") ||
      (prompt.startsWith("Finish") &&
        history[0] === "unfinished element permission")
    ) {
      pending = id;
      send({
        id: "permission",
        method: "session/request_permission",
        params: {
          sessionId: native,
          toolCall: prompt.startsWith("git add ")
            ? {
                toolCallId: "shell",
                kind: "execute",
                title: prompt,
                rawInput: { command: prompt, cwd: dir },
              }
            : {
                toolCallId: "edit",
                kind: "edit",
                title: "Edit fixture",
                locations: [{ path: join(dir, "example.txt") }],
              },
          options: [
            { optionId: "edit", kind: "allow_once", name: "Allow edit" },
            { optionId: "reject", kind: "reject_once", name: "Reject edit" },
          ],
        },
      });
      continue;
    }
    let text = "fixture text";
    if (
      prompt.startsWith("Correct") ||
      prompt.startsWith("OPEN_SCHEMA") ||
      prompt.startsWith("CHANGED_FINDING") ||
      (prompt.startsWith("Finish") && history[0].startsWith("OPEN_SCHEMA"))
    )
      text = JSON.stringify({ count: history.length });
    if (prompt.startsWith("Independently check the current README.md")) {
      const verifier = join(dir, "review-ownership-reviewed");
      text = JSON.stringify({
        ready: existsSync(verifier),
        instruction: "LINK_FINDING_01",
      });
      writeFileSync(verifier, "");
    }
    send({
      method: "session/update",
      params: {
        sessionId: native,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text },
        },
      },
    });
    send({ id, result: { stopReason: "end_turn" } });
  }
}
