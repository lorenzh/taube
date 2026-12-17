// Defines the single generation-bound dispatch form shared with the receiver.
import { parseArgs } from "node:util";
import { callerOptions, parseCallerFlags } from "../caller.ts";
import { uuidPattern } from "../session-channel.ts";

function safeIdentity(value: string) {
  return (
    value !== "" &&
    value.trim() === value &&
    !value.startsWith("-") &&
    [...value].every(
      (character) => character >= " " && character.charCodeAt(0) !== 127,
    )
  );
}

export function parseMuxReply(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: {
      session: { type: "string", multiple: true },
      dispatcher: { type: "string", multiple: true },
      detach: { type: "boolean", multiple: true },
      output: { type: "string", multiple: true },
      "permission-mode": { type: "string", multiple: true },
      ...callerOptions,
    },
  });
  const session = values.session?.[0] ?? "";
  const dispatcher = values.dispatcher?.[0] ?? "";
  const mode = values["permission-mode"];
  if (values.session?.length !== 1 || !uuidPattern.test(session))
    throw new Error(
      "Generation-bound dispatch requires one --session with a Taube session ID.",
    );
  if (values.dispatcher?.length !== 1 || !safeIdentity(dispatcher))
    throw new Error(
      "Generation-bound dispatch requires one explicit --dispatcher ID.",
    );
  if (
    values.detach?.length !== 1 ||
    values.output?.length !== 1 ||
    values.output[0] !== "json" ||
    (mode && (mode.length !== 1 || mode[0] !== "deny"))
  )
    throw new Error(
      "Generation-bound dispatch requires --detach --output json and permits only --permission-mode deny.",
    );
  const caller = parseCallerFlags(values);
  if (caller && !safeIdentity(caller.conversationId))
    throw new Error("Invalid caller conversation ID.");
  return {
    session,
    dispatcher,
    deny: mode !== undefined,
    caller,
  };
}
