import { fork } from "node:child_process";
import { once } from "node:events";
import { text } from "node:stream/consumers";
import { taubeChildEnv } from "./home.ts";

export async function detachWorkflow(args: string[], stdin: boolean) {
  const env = taubeChildEnv();
  delete env.TAUBE_PROCESS_OWNER;
  delete env.TAUBE_WORKFLOW_PROCESS_OWNER;
  delete env.TAUBE_WORKFLOW_ATTEMPT_OWNER;
  const worker = fork(process.argv[1], ["_workflow-worker", ...args], {
    detached: true,
    env,
    stdio: [stdin ? "inherit" : "ignore", "pipe", "ignore", "ipc"],
  });
  if (!worker.stdout) throw Error("Missing workflow worker output.");
  const output = text(worker.stdout);
  try {
    const registered = once(worker, "message").then(([receipt]) => ({
      receipt,
    }));
    const closed = once(worker, "exit").then(async ([code]) => ({
      code: Number(code ?? 1),
      out: await output,
    }));
    const result = await Promise.race([registered, closed]);
    if ("receipt" in result) {
      console.error(`${result.receipt.runId} started`);
      console.log(JSON.stringify(result.receipt));
      return 0;
    }
    if (!result.out) throw Error("Workflow worker exited before registration.");
    process.stdout.write(result.out);
    return result.code;
  } finally {
    worker.stdout?.destroy();
    await output.catch(() => {});
    if (worker.connected) worker.disconnect();
    worker.unref();
  }
}
