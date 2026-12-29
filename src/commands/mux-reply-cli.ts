// Routes one Monitor full reply through the admitted transport and emits one receipt.
import { resolveCaller } from "../caller.ts";
import { readConfig } from "../dispatch-defaults.ts";
import {
  type AdmissionRequest,
  admissionFailure,
  muxQualification,
} from "../remote/admission.ts";
import { configIdentity } from "../remote/control.ts";
import { parseMuxReply } from "../remote/mux-reply.ts";
import { SshProbeError } from "../remote/ssh-errors.ts";
import { uuidPattern } from "../session-channel.ts";
import { isRecord } from "../shared/record.ts";
import { prepareRelay } from "../ssh.ts";

function reportFailure(
  errorCode: string,
  promptDelivered: false | null,
  error: string,
  fix: object | null = null,
): never {
  console.log(
    JSON.stringify({
      sessionId: null,
      status: "failed",
      errorCode,
      error,
      promptDelivered,
      fix,
    }),
  );
  throw new Error(error);
}

function reportUnavailable(host: string, supported: boolean): never {
  const { errorCode, fix } = admissionFailure(host, supported);
  return reportFailure(errorCode, false, errorCode, fix);
}

function validReply(
  value: unknown,
  {
    session,
    host,
    dispatcher,
  }: { session: string; host: string; dispatcher: string },
  code: number,
) {
  if (!isRecord(value) || value.host !== host) return false;
  if (code !== 0)
    return (
      value.status === "failed" &&
      typeof value.error === "string" &&
      (value.promptDelivered === false || value.promptDelivered === null)
    );
  if (typeof value.sessionId !== "string" || !uuidPattern.test(value.sessionId))
    return false;
  if (value.status === "registered")
    return (
      value.resumedFromSessionId === session &&
      value.sessionId !== session &&
      value.dispatcher === dispatcher
    );
  return (
    value.status === "queued" &&
    value.sessionId === session &&
    typeof value.messageId === "string" &&
    uuidPattern.test(value.messageId)
  );
}

function uncertain(): never {
  return reportFailure(
    "ssh_operation_uncertain",
    null,
    "Reply delivery is unknown. Check the conversation before sending again.",
  );
}

function reportRelayFailure(error: unknown, host: string) {
  if (error instanceof SshProbeError) {
    if (error.errorCode === "connection_lost") reportUnavailable(host, true);
    if (error.errorCode === "ssh_channel_refused")
      reportFailure(error.errorCode, false, error.message);
  }
  if (error instanceof Error && error.message === "mux_request_refused")
    reportFailure(error.message, false, error.message);
  return uncertain();
}

export async function sendMuxReply(
  argv: string[],
  request: Pick<AdmissionRequest, "host" | "generation" | "deadline">,
) {
  const reply = parseMuxReply(argv);
  const { host } = request;
  if (!muxQualification()) reportUnavailable(host, false);
  const { hosts = {} } = await readConfig();
  if (!Object.hasOwn(hosts, host)) reportUnavailable(host, true);
  const config = hosts[host];
  const caller = resolveCaller(process.env, {
    "caller-harness": reply.caller && [reply.caller.host],
    "caller-session-id": reply.caller && [reply.caller.conversationId],
  });
  const command = [
    "dispatch",
    "--session",
    reply.session,
    "--dispatcher",
    reply.dispatcher,
    "--detach",
    "--output",
    "json",
    ...(reply.deny ? ["--permission-mode", "deny"] : []),
    "--caller-harness",
    caller.host,
    "--caller-session-id",
    caller.conversationId,
  ];
  parseMuxReply(command.slice(1));
  let receipt: unknown;
  let code: number;
  try {
    const run = await prepareRelay(config, {
      host,
      argv: command,
      env: {},
      format: "json",
      receive: async (value) => {
        receipt = value;
      },
      admission: {
        ...request,
        destination: config.ssh,
        configIdentity: configIdentity(config),
      },
    });
    code = await run();
  } catch (error) {
    return reportRelayFailure(error, host);
  }
  if (!validReply(receipt, { ...reply, host }, code)) return uncertain();
  console.log(JSON.stringify(receipt));
  return code;
}

export async function receiveMuxReply(argv: string[], entry: string) {
  const reply = parseMuxReply(argv);
  if (!reply.caller)
    throw new Error("A mux reply requires the invoking caller identity.");
  const { dispatchProvenance, dispatchToSession } = await import(
    "../session-cli.ts"
  );
  const provenance = await dispatchProvenance({
    ...reply.caller,
    source: "provided",
  });
  return dispatchToSession(
    reply.session,
    {},
    "json",
    reply.dispatcher,
    provenance,
    {
      byAlias: false,
      exactRun: true,
      remote: true,
      outputSource: "cli",
      permissionMode: reply.deny ? "deny" : undefined,
      detachedEntry: entry,
    },
  );
}
