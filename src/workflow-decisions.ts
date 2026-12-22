import { mkdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { callerOptions } from "./caller.ts";
import { parseCommandArgs } from "./commands/parse-args.ts";
import { isRecord } from "./shared/record.ts";
import {
  checkedHistory,
  lockedRun,
  readManifest,
  runDirectory,
} from "./workflow-journal.ts";
import { authorizedCaller } from "./workflow-permissions.ts";
import { terminalResult, waitResult } from "./workflow-result.ts";

function signal(output: unknown) {
  if (
    !isRecord(output) ||
    output.status !== "needs_decision" ||
    !isRecord(output.decision)
  )
    return;
  const { step, question } = output.decision;
  if (
    typeof step !== "string" ||
    !step ||
    typeof question !== "string" ||
    !question.trim()
  )
    throw Error("Supply a decision step and question.");
  return { step, question };
}

async function acknowledged(path: string, ack: boolean) {
  if (ack) {
    try {
      await mkdir(path, { mode: 0o700 });
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  try {
    if (!(await stat(path)).isDirectory())
      throw Error("Invalid decision acknowledgement.");
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export async function workflowDecision(args: string[]) {
  const { values, positionals } = parseCommandArgs({
    args,
    allowPositionals: true,
    options: {
      ...callerOptions,
      dispatcher: { type: "string" },
      wait: { type: "boolean" },
      ack: { type: "string" },
    },
  });
  if (
    positionals.length !== 1 ||
    (!values.wait && !values.ack) ||
    (values.wait && values.ack !== undefined)
  )
    throw Error("Use workflow decision RUN --wait or --ack ID.");
  const [runId] = positionals;
  authorizedCaller(await readManifest(runId), values);
  if (values.wait) await waitResult(runId);
  return lockedRun(
    runId,
    async () => {
      const manifest = await readManifest(runId);
      authorizedCaller(manifest, values);
      const { last, history } = checkedHistory(manifest);
      const result = terminalResult(manifest, history.events);
      const decision = signal(result?.output);
      const id = `${runId}-${last.epoch}-${last.seq}`;
      if (values.ack && (!decision || values.ack !== id))
        throw Error("No matching workflow decision.");
      const info = { runId, status: result?.status ?? "interrupted" };
      if (!decision) return { ...info, decision: null };
      if (
        !history.events.some(
          (e) => e.type === "step_started" && e.path === decision.step,
        )
      )
        throw Error("Unknown workflow decision step.");
      const saved = await acknowledged(
        join(runDirectory(runId), `decision-${id}.ack`),
        !!values.ack,
      );
      if (values.ack) return { ...info, id, acknowledged: !saved };
      return { ...info, decision: saved ? null : { id, ...decision } };
    },
    5000,
  );
}
