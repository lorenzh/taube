// Defines the shared result and exit rule for successful hosts connect transport.
import type { KeyAgentResult } from "./key-agent.ts";

export type KeySetupResult = {
  status: "verified" | "unverified" | "skipped" | "failed";
  errorCode?: "copy_id_unavailable" | "key_login_unverified";
};

export type ConnectResult<Check> = {
  host: string;
  status: "connected" | "already_connected";
  persist: string;
  check: Check;
  keyAgent: KeyAgentResult;
  keySetup: KeySetupResult;
};

export function connectExit({
  keyAgent,
  keySetup,
}: Pick<ConnectResult<unknown>, "keyAgent" | "keySetup">) {
  return keyAgent.errorCode === "key_add_failed" ||
    keySetup.status === "failed" ||
    keySetup.status === "unverified"
    ? 1
    : 0;
}
