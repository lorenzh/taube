// Exposes non-provisioning repository recovery and fences remote requests to a receiver home.
import { unlink } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  receiverHomeError,
  validReceiverHomeId,
} from "../config/receiver-home.ts";
import { DispatchError } from "../dispatch-error.ts";
import { taubeHome } from "../home.ts";
import { describe } from "../host-status.ts";
import {
  checkHostStatus,
  printRemotePreflight,
  remoteConfig,
} from "../remote/preflight.ts";
import { errorMessage } from "../shared/errors.ts";
import { bindSshHost, prepareRelay } from "../ssh.ts";
import { idPattern } from "../worktrees/repository-record.ts";
import { recoverRepository } from "../worktrees/repository-recovery.ts";

export const recoveryCapability = "repositories-recover";

async function remoteRecovery(host: string, args: string[]) {
  const { hosts } = await remoteConfig();
  const config = hosts && Object.hasOwn(hosts, host) ? hosts[host] : undefined;
  if (!config) throw new Error("Unknown recovery host.");
  const bound = await bindSshHost(config);
  const info = await describe(host, bound);
  checkHostStatus(info);
  if (
    info.receiverHomeError ||
    (info.features !== undefined && !Array.isArray(info.features))
  )
    throw receiverHomeError();
  if (!info.features?.includes(recoveryCapability))
    throw new DispatchError(
      "The receiver does not support repository recovery.",
      { code: "host_too_old" },
    );
  if (!validReceiverHomeId(info.receiverHomeId)) throw receiverHomeError();
  const execute = await prepareRelay(bound, {
    host,
    argv: ["repositories", "recover", ...args],
    env: { TAUBE_RECOVERY_RECEIVER: info.receiverHomeId },
    format: "json",
  });
  const code = await execute();
  if (code === 0 && args.includes("--apply"))
    await unlink(join(taubeHome(), "host-status.json")).catch(() => undefined);
  return code;
}

export async function repositoriesCommand(
  action: string | undefined,
  args: string[],
) {
  try {
    return await executeRecovery(action, args);
  } catch (error) {
    await printRemotePreflight(error);
    // The JSON preflight line is for a machine reader; an operator running
    // this command by hand still needs the message on stderr.
    console.error(`taube: ${errorMessage(error)}`);
    return 1;
  }
}

async function executeRecovery(action: string | undefined, args: string[]) {
  const { values, tokens } = parseRecovery(args);
  const options = recoveryOptions(action, values);
  const receiver = process.env.TAUBE_RECOVERY_RECEIVER;
  if (values.host && values.host !== "local") {
    if (receiver !== undefined) throw receiverHomeError();
    return remoteRecovery(values.host, forwardedArgs(args, tokens));
  }
  const result = await recoverRepository({ ...options, receiver });
  console.log(JSON.stringify(result));
  return 0;
}

function parseRecovery(args: string[]) {
  return parseArgs({
    args,
    tokens: true,
    options: {
      id: { type: "string" },
      adopt: { type: "boolean" },
      "set-aside": { type: "boolean" },
      apply: { type: "boolean" },
      "preserve-result": { type: "string", multiple: true },
      "preview-token": { type: "string" },
      dispatcher: { type: "string" },
      host: { type: "string" },
      // Accepted for symmetry with the other commands. Recovery always
      // reports JSON, so the flag selects the output it already produces.
      json: { type: "boolean" },
    },
  });
}

function recoveryOptions(
  action: string | undefined,
  values: ReturnType<typeof parseRecovery>["values"],
) {
  if (
    action !== "recover" ||
    !values.id ||
    !idPattern.test(values.id) ||
    (values.adopt && values["set-aside"]) ||
    (values.apply && !values.adopt && !values["set-aside"]) ||
    (values["preserve-result"]?.length &&
      (!values.apply || !values["set-aside"]))
  )
    throw new Error(
      "Use repositories recover --id ID [--adopt | --set-aside] [--apply].",
    );

  const mode = values["set-aside"] ? ("set-aside" as const) : undefined;
  return {
    id: values.id,
    action: values.adopt ? ("adopt" as const) : mode,
    apply: values.apply,
    previewToken: values["preview-token"],
    preserve: values["preserve-result"] ?? [],
    dispatcher: values.dispatcher,
  };
}
function forwardedArgs(
  args: string[],
  tokens: ReturnType<typeof parseRecovery>["tokens"],
) {
  const hide = new Set<number>();
  for (const token of tokens) {
    if (token.kind !== "option" || token.name !== "host") continue;
    hide.add(token.index);
    if (!token.inlineValue) hide.add(token.index + 1);
  }
  return args.filter((_, index) => !hide.has(index));
}
