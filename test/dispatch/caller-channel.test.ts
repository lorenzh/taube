import { expect, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  openSessionChannel,
  questionEndpointPath,
  sendQuestionAnswer,
} from "../../src/session-channel.ts";
import { frameWithAnswerHeader } from "../../src/sessions/answer-header.ts";
import { scaled } from "../fixtures/timeouts.ts";

async function exchange(port: number, header: Buffer) {
  const socket = connect(port, "127.0.0.1");
  socket.setTimeout(scaled(3000), () =>
    socket.destroy(new Error("No header response.")),
  );
  socket.once("connect", () => socket.write(header));
  const chunks: Buffer[] = [];
  for await (const chunk of socket) chunks.push(chunk);
  return Buffer.concat(chunks);
}

test("the private question broker rejects authenticated overflow before reading its body", async () => {
  const home = await mkdtemp(join(tmpdir(), "taube-answer-header-"));
  const prior = process.env.LOSOFT_TAUBE_HOME;
  process.env.LOSOFT_TAUBE_HOME = home;
  try {
    const id = randomUUID();
    const path = questionEndpointPath(id);
    let received = 0;
    const channel = await openSessionChannel(
      id,
      () => {
        received++;
        return true;
      },
      path,
      true,
    );
    try {
      const descriptor = JSON.parse(await readFile(path, "utf8"));
      expect(descriptor.answerHeader).toBe(true);
      const receipt = randomBytes(16);
      const declared = Buffer.alloc(4);
      declared.writeUInt32BE(65_536 + 1 + 44 + 1);
      const prefixOnly = frameWithAnswerHeader(
        Buffer.from(descriptor.key, "hex"),
        declared,
        receipt,
      );
      const reply = await exchange(descriptor.port, prefixOnly);
      expect(reply.length).toBe(53);
      expect(reply[0]).toBe(8);
      expect(reply.subarray(1, 17)).toEqual(receipt);
      expect(received).toBe(0);

      const tampered = Buffer.from(prefixOnly);
      tampered[3] ^= 1;
      expect(await exchange(descriptor.port, tampered)).toHaveLength(0);
      expect(await exchange(descriptor.port, declared)).toHaveLength(0);
      expect(received).toBe(0);

      const request = {
        type: "answer" as const,
        questionId: randomUUID(),
        answerer: "fixture",
        input: { text: "accepted" },
      };
      expect(await sendQuestionAnswer(id, request)).toBeString();
      await writeFile(
        path,
        JSON.stringify({ ...descriptor, answerHeader: false }),
      );
      expect(await sendQuestionAnswer(id, request)).toBeString();
      expect(received).toBe(2);
    } finally {
      await channel.close();
    }
  } finally {
    if (prior === undefined) delete process.env.LOSOFT_TAUBE_HOME;
    else process.env.LOSOFT_TAUBE_HOME = prior;
    await rm(home, { force: true, recursive: true });
  }
});
