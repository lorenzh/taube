#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { Writable } from "node:stream";
import { ndJsonStream } from "@agentclientprotocol/sdk";
import { parseCommandArgs } from "./commands/parse-args.ts";
import { createTestAgent } from "./test-acp.ts";

const usage = "Usage: taube-test-acp [--scenario <local-json-path>]";

try {
  const { values } = parseCommandArgs({
    options: {
      scenario: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(usage);
  } else {
    const adapter = createTestAgent(
      values.scenario === undefined
        ? undefined
        : JSON.parse(await readFile(values.scenario, "utf8")),
    );
    const bytes = process.stdin[Symbol.asyncIterator]();
    const input = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const next = await bytes.next();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      },
      cancel() {
        process.stdin.destroy();
      },
    });
    const connection = adapter.connect(
      ndJsonStream(Writable.toWeb(process.stdout), input),
    );
    await connection.closed;
  }
} catch (error) {
  console.error(
    `taube-test-acp: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
}
