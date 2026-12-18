// Formats remote setup failures before a command has started, and holds the
// host check that remote dispatch, replay routing and repository recovery
// share. It lives here rather than in remote-cli.ts so that those callers do
// not depend on the whole routing module.
import { readConfig } from "../dispatch-defaults.ts";
import { DispatchError } from "../dispatch-error.ts";
import type { describe, HostTarget } from "../host-status.ts";
import { errorMessage } from "../shared/errors.ts";
import { fixCommand, fixHint } from "../shared/host-fix.ts";
import { hostDiagnostic } from "./host-diagnostic.ts";
import { channelRefusalFix, SshProbeError } from "./ssh-errors.ts";

export class RemotePreflightError extends Error {
  readonly errorCode: string;
  readonly fix?: typeof channelRefusalFix | null;
  constructor(
    message: string,
    errorCode: string,
    fix?: typeof channelRefusalFix | null,
  ) {
    super(message);
    this.errorCode = errorCode;
    this.fix = fix;
  }
}

export function checkHostStatus(
  h: Awaited<ReturnType<typeof describe>>,
  target?: HostTarget,
) {
  const name = h.name;
  if (h.errorCode) {
    const fix = h.fix;
    if (fix && "argv" in fix)
      throw new RemotePreflightError(
        `${h.errorCode}: run ${fixCommand(fix)} in a terminal`,
        h.errorCode,
      );
    throw new RemotePreflightError(hostDiagnostic(h), h.errorCode, fix);
  }
  if (!target) return;
  const adapters = h.status?.adapters ?? [];
  const adapter =
    adapters.find((a) => a.id === target.typedId) ??
    adapters.find((a) => a.id === target.id);
  if (adapter?.errorCode === "adapter_missing") {
    const hint = adapter.fix ? fixHint(adapter.fix, name) : "";
    throw new RemotePreflightError(
      `Adapter ${adapter.id} is missing on ${name}${hint}`,
      adapter.errorCode,
    );
  }
}

export async function reportRemotePreflight(
  command: string,
  output: string | undefined,
  error: unknown,
) {
  const { printPreflightFailure } = await import("../session-cli.ts");
  // A replay or repository failure carries a machine-readable code on every
  // command, so it is reported even outside JSON dispatch output.
  if (error instanceof DispatchError) return printPreflightFailure(error);
  if (command !== "dispatch" || output !== "json") return;
  await printRemotePreflight(error);
}

export async function printRemotePreflight(error: unknown) {
  const { printPreflightFailure } = await import("../session-cli.ts");
  if (error instanceof RemotePreflightError)
    printPreflightFailure(error, error.errorCode, error.fix);
  else if (error instanceof SshProbeError)
    printPreflightFailure(
      error,
      error.errorCode,
      error.errorCode === "ssh_channel_refused" ? channelRefusalFix : null,
    );
  else printPreflightFailure(error);
}

export function dispatchArguments<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof DispatchError) throw error;
    throw new RemotePreflightError(errorMessage(error), "invalid_arguments");
  }
}

export async function remoteConfig() {
  try {
    return await readConfig();
  } catch (error) {
    throw new RemotePreflightError(errorMessage(error), "invalid_config");
  }
}
