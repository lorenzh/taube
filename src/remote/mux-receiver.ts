// Keeps the SSH input channel open as a lifetime signal for one receiver CLI.
import { AsyncLocalStorage } from "node:async_hooks";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { setImmediate } from "node:timers/promises";

import { parseMuxReply } from "./mux-reply.ts";

export const muxReceiverEntry = "_mux-operation-v1";
const prompt = new AsyncLocalStorage<string>();
export const muxPrompt = () => prompt.getStore();

export async function runMuxReceiver(
  argv: string[],
  run: (argv: string[]) => Promise<number>,
) {
  const reply = argv[0] === "dispatch";
  if (reply && !parseMuxReply(argv.slice(1)).caller)
    throw new Error("A mux reply requires the invoking caller identity.");
  if (!reply && !["sessions", "host-info"].includes(argv[0]))
    throw new Error("Unsupported mux receiver operation");
  const input = process.stdin;
  const lines = createInterface({ input, crlfDelay: Infinity });
  const pending = new AbortController();
  let active = false;
  const cancel = () => {
    if (pending.signal.aborted) return;
    pending.abort();
    if (active) process.kill(process.pid, "SIGTERM");
  };
  lines.once("close", cancel);
  lines.once("error", cancel);
  input.once("error", cancel);
  try {
    const [frame] = await once(lines, "line", { signal: pending.signal }).catch(
      (error) => {
        if (pending.signal.aborted) return [];
        throw error;
      },
    );
    if (frame === undefined) return 143;
    const data: unknown = JSON.parse(frame);
    if (typeof data !== "string") throw new Error("Invalid mux input frame");
    // Process an EOF already queued with the opening frame before dispatch.
    await setImmediate();
    if (pending.signal.aborted) return 143;
    active = true;
    return await prompt.run(data, () => run(argv));
  } finally {
    lines.off("close", cancel);
    lines.off("error", cancel);
    input.off("error", cancel);
    lines.close();
    input.pause();
  }
}
