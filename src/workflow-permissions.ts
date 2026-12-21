import {
  type CallerFlags,
  callerOptions,
  currentDispatcher,
  resolveCaller,
} from "./caller.ts";
import { parseCommandArgs } from "./commands/parse-args.ts";
import type { ResolvedCaller, SessionRecord } from "./contract.ts";
import {
  PermissionChannelUnavailable,
  PermissionWorkerGone,
  permissionCommand,
} from "./permission-channel.ts";
import { watchSessions } from "./session-watch.ts";
import { type Manifest, readManifest } from "./workflow-journal.ts";

export function authorizedCaller(
  m: Manifest,
  flags: CallerFlags & { dispatcher?: string },
) {
  const caller = resolveCaller(process.env, flags);
  const scope = currentDispatcher(flags.dispatcher, caller);
  const authorized =
    scope === m.runId ||
    (flags.dispatcher === undefined && scope === m.ownerDispatcher);
  if (
    !authorized ||
    caller.host !== m.caller.host ||
    caller.conversationId !== m.caller.conversationId
  )
    throw Error(
      "Workflow permissions require the initiating caller and dispatcher.",
    );
  return caller;
}

export async function liveRequests(
  session: SessionRecord,
  runId: string,
  caller: ResolvedCaller,
) {
  if (
    session.workflow?.runId !== runId ||
    session.permissionMode !== "caller" ||
    session.status !== "running" ||
    session.caller?.host !== caller.host ||
    session.caller.conversationId !== caller.conversationId
  )
    return [];
  const { step } = session.workflow;
  try {
    const { requests } = (await permissionCommand(session.id, caller, runId, {
      action: "list",
    })) as { requests: object[] };
    return requests.map((request) => ({
      ...request,
      sessionId: session.id,
      step,
    }));
  } catch (error) {
    if (
      error instanceof PermissionChannelUnavailable ||
      error instanceof PermissionWorkerGone
    )
      return [];
    throw error;
  }
}

function liveQuestions(
  session: SessionRecord & {
    questions?: import("./sessions.ts").SessionWithQuestions["questions"];
  },
  runId: string,
) {
  if (
    session.workflow?.runId !== runId ||
    session.status !== "running" ||
    !session.questionPending
  )
    return [];
  const question = session.questions?.at(-1)?.question;
  return question
    ? [{ sessionId: session.id, step: session.workflow.step, question }]
    : [];
}

export async function workflowPermissions(args: string[], questions = false) {
  const { values, positionals } = parseCommandArgs({
    args,
    allowPositionals: true,
    options: {
      ...callerOptions,
      wait: { type: "boolean" },
      dispatcher: { type: "string" },
    },
  });
  if (positionals.length !== 1) throw Error("Supply one workflow run ID.");
  const [id] = positionals;
  const manifest = await readManifest(id);
  const caller = authorizedCaller(manifest, values);
  const key = questions ? "questions" : "requests";
  const signal = AbortSignal.timeout(15000);
  for await (const event of watchSessions({
    dispatcher: id,
    snapshots: true,
    signal,
  })) {
    if (event.type !== "snapshot") continue;
    const requests = questions
      ? event.sessions.flatMap((session) => liveQuestions(session, id))
      : (
          await Promise.all(
            event.sessions.map((s) => liveRequests(s, id, caller)),
          )
        ).flat();
    if (
      requests.length ||
      !values.wait ||
      (await readManifest(id)).status !== "running"
    )
      return { [key]: requests };
  }
  return { [key]: [] };
}
