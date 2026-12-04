import { deepStrictEqual } from "node:assert";
import { appendFileSync, writeSync } from "node:fs";
import { createInterface } from "node:readline";

const { TAUBE_TEST_AUTH_TRACE: trace, TAUBE_TEST_AUTH_MODE: mode } =
  process.env;
if (mode === "startup-exit") {
  writeSync(2, "Auth provider configuration is missing\n");
  process.exit(17);
}
if (!trace) throw new Error("Missing auth fixture trace");

function send(message: object) {
  writeSync(1, `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
}

const fallback = mode === "session-ready" || mode === "session-auth-required";
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  appendFileSync(trace, `${method}\n`);
  if (method === "initialize") {
    deepStrictEqual(params, { protocolVersion: 1, clientCapabilities: {} });
    send({
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: fallback
          ? { sessionCapabilities: { close: {} } }
          : { auth: { status: {} } },
      },
    });
  } else if (method === "auth/status" && !fallback) {
    deepStrictEqual(params, {});
    if (mode === "timeout") continue;
    if (mode === "update") {
      send({ id, result: { state: "unknown" } });
      setTimeout(
        () =>
          send({
            method: "auth/status_update",
            params: { state: "authenticated" },
          }),
        30,
      );
    } else if (mode === "legacy-update") {
      send({
        method: "_auth/status_update",
        params: { state: "unauthenticated" },
      });
      send({ id, result: { state: "unrecognized" } });
    } else {
      send({
        id,
        result: { state: mode, accounts: [{ label: "private account" }] },
      });
    }
  } else if (
    method === "session/new" &&
    (fallback || mode === "unrecognized")
  ) {
    deepStrictEqual(params, { cwd: process.cwd(), mcpServers: [] });
    if (mode === "session-auth-required")
      send({ id, error: { code: -32000, message: "Authentication required" } });
    else send({ id, result: { sessionId: "auth-probe" } });
  } else if (method === "session/close" && mode === "session-ready") {
    deepStrictEqual(params, { sessionId: "auth-probe" });
    send({ id, result: {} });
  } else {
    throw new Error(`Unexpected ACP method: ${method}`);
  }
}
