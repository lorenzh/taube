import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { finished } from "node:stream/promises";

function tag(value: unknown, host: string, turn: boolean): unknown {
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => tag(v, host, false));
  const obj = value as Record<string, unknown>;
  if (turn || "sessionId" in obj || ("id" in obj && "status" in obj))
    obj.host = host;
  if (obj.queue && typeof obj.queue === "object" && "pool" in obj.queue)
    obj.queue.pool = host;
  for (const key of [
    "session",
    "sessions",
    "participants",
    "pending",
    "completed",
    "results",
  ])
    if (obj[key]) obj[key] = tag(obj[key], host, false);
  return obj;
}
export type Receive = (value: unknown) => Promise<unknown>;
// A sink takes the raw payload bytes, for a download that cannot share the
// formatted output of an ordinary relay.
export type RelayFormat =
  | "raw"
  | "json"
  | "lines"
  | { sink: (stdout: Readable) => Promise<void> };
type OutputOptions = {
  format: RelayFormat;
  host: string;
  argv: string[];
  receive?: Receive;
  interrupted: () => boolean;
  writeLine: (line: string) => void;
};

export async function relayOutput(
  stdout: Readable,
  { format, host, argv, receive, interrupted, writeLine }: OutputOptions,
) {
  if (typeof format === "object") return await format.sink(stdout);
  if (format === "raw") {
    if (!interrupted()) stdout.pipe(process.stdout, { end: false });
    else stdout.resume();
    await finished(stdout, { cleanup: true });
    return;
  }
  const emit = async (s: string) => {
    if (interrupted() || !s.trim()) return;
    const tagged = tag(
      JSON.parse(s),
      host,
      argv[0] === "sessions" && argv[1] === "turns",
    );
    const value = receive ? await receive(tagged) : tagged;
    if (!interrupted() && value !== undefined) writeLine(JSON.stringify(value));
  };
  if (format === "json") await emit(await text(stdout));
  else
    for await (const line of createInterface({ input: stdout }))
      await emit(line);
}
