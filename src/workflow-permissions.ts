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
import { permissionWorkerIsGone } from "./sessions.ts";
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

export class WorkflowChannelUnavailable extends Error {
  readonly sessionId: string;
  readonly step: string;
  constructor(sessionId: string, step: string) {
    super(
      "A permission is pending but its local channel is unavailable. Retry workflow permissions on the runner host with access to the same Taube home and loopback network before expiry.",
    );
    this.sessionId = sessionId;
    this.step = step;
  }
}

function inspection(request: {
  action?: { command?: string; truncated?: boolean };
}) {
  const action = request.action;
  if (action?.command && !action.truncated) return { inspection: "complete" };
  return {
    inspection: "unavailable",
    hint: "Do not approve an incomplete operation. Cancel it and request a shorter command with an explicit directory.",
  };
}

export async function liveRequests(
  session: SessionRecord,
  runId: string,
  caller: ResolvedCaller,
  includeAction = false,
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
      action: includeAction ? "list-actions" : "list",
    })) as {
      requests: {
        toolKind?: string;
        action?: { command?: string; truncated?: boolean };
      }[];
    };
    return requests.map((request) => ({
      ...request,
      ...(includeAction &&
        request.toolKind === "execute" &&
        inspection(request)),
      runId,
      sessionId: session.id,
      step,
    }));
  } catch (error) {
    if (error instanceof PermissionWorkerGone) return [];
    if (error instanceof PermissionChannelUnavailable) {
      if (
        !session.permissionPending ||
        (await permissionWorkerIsGone(session.id, caller, runId))
      )
        return [];
      throw new WorkflowChannelUnavailable(session.id, step);
    }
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
      "include-action": { type: "boolean" },
      dispatcher: { type: "string" },
    },
  });
  if (positionals.length !== 1) throw Error("Supply one workflow run ID.");
  if (questions && values["include-action"])
    throw Error("--include-action requires workflow permissions.");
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
            event.sessions.map((s) =>
              liveRequests(s, id, caller, values["include-action"]),
            ),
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
