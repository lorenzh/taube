// Formats remote setup failures before a command has started.
import { readConfig } from "../dispatch-defaults.ts";
import { DispatchError } from "../dispatch-error.ts";
import { RemotePreflightError } from "../host-status.ts";
import { errorMessage } from "../shared/errors.ts";
import { channelRefusalFix, SshProbeError } from "../ssh.ts";

export async function reportRemotePreflight(
  command: string,
  output: string | undefined,
  error: unknown,
) {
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
