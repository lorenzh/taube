import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// The adapter first inherits its parent's environment. Then the host supplies
// a fresh conversation ID. The successful command uses the parent's scope.
const cli = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
for (const request of ["inherited", "inner"]) {
  const env = { ...process.env };
  if (request === "inner") env.CLAUDE_CODE_SESSION_ID = "inner-conversation";
  const result = spawnSync(
    "node",
    [
      "--experimental-strip-types",
      cli,
      "dispatch",
      "grok",
      "--request-id",
      request,
      "--prompt",
      "hello",
    ],
    { env, encoding: "utf8", timeout: 5000 },
  );
  if (result.error) throw result.error;
  assert.equal(result.status, request === "inherited" ? 1 : 0, result.stderr);
  if (request === "inherited") assert.match(result.stderr, /caller_required/);
}
await import("../../fixtures/agent.ts");
