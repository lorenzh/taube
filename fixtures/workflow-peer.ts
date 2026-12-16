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
  if (method === "initialize")
    send({
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {} },
        },
      },
    });
  if (method === "session/new")
    send({ id, result: { sessionId: native, modes: modes() } });
  if (method === "session/load" || method === "session/resume") {
    native = params.sessionId;
    history = JSON.parse(readFileSync(join(dir, native), "utf8"));
    send({ id, result: { modes: modes() } });
  }
  if (method === "session/set_mode") {
    mode = params.modeId;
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
      prompt.startsWith("unfinished element") ||
      (prompt.startsWith("Correct") &&
        history[0].startsWith("pause correction") &&
        history.length === 2)
    ) {
      send({ id, result: { stopReason: "max_tokens" } });
      continue;
    }
    if (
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
          toolCall: {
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
    const text = prompt.startsWith("Correct")
      ? JSON.stringify({ count: history.length })
      : "fixture text";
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
