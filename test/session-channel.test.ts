import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { type AddressInfo, connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  compactSession,
  FollowUpNotAccepted,
  InterruptUnsupported,
  interruptSession,
  openSessionChannel,
  removeSessionEndpoint,
  SessionChannelUnreachable,
  sendSessionMessage,
  stopSession,
} from "../src/session-channel.ts";
import { openTurnJournal } from "../src/turn-journal.ts";
import { scaled } from "./fixtures/timeouts.ts";

let home: string;
let previous: string | undefined;
const id = randomUUID();
const endpoint = () => join(home, "channels", `${id}.json`);
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "taube-channel-"));
  previous = process.env.LOSOFT_TAUBE_HOME;
  process.env.LOSOFT_TAUBE_HOME = home;
});
afterEach(async () => {
  if (previous === undefined) delete process.env.LOSOFT_TAUBE_HOME;
  else process.env.LOSOFT_TAUBE_HOME = previous;
  await rm(home, { recursive: true, force: true });
});

test("private channel acknowledges exact text, enforces byte limits, and reports refusal", async () => {
  const received: string[] = [];
  const channel = await openSessionChannel(id, (request) => {
    if (request.type !== "message") throw new Error("Expected text");
    const { text } = request;
    if (text === "decline") return false;
    received.push(text);
    return true;
  });
  const text = "\uFEFF  first line\n二\u0000 \n";
  const maximum = "é".repeat(512 * 1024);
  try {
    await sendSessionMessage(id, text);
    await sendSessionMessage(id, maximum);
    await expect(sendSessionMessage(id, `${maximum}x`)).rejects.toThrow(
      "at most 1 MiB",
    );
    await expect(sendSessionMessage(id, " \n")).rejects.toThrow("non-empty");
    await expect(sendSessionMessage(id, "decline")).rejects.toBeInstanceOf(
      FollowUpNotAccepted,
    );
    expect(received).toEqual([text, maximum]);
    expect(await readFile(endpoint(), "utf8")).not.toContain("first line");
    if (process.platform !== "win32") {
      expect((await stat(endpoint())).mode & 0o777).toBe(0o600);
      expect((await stat(join(home, "channels"))).mode & 0o777).toBe(0o700);
    }
    await expect(openSessionChannel(id, () => false)).rejects.toMatchObject({
      code: "EEXIST",
    });
    await sendSessionMessage(id, text);
  } finally {
    await Promise.all([channel.close(), channel.close()]);
  }
  expect(await readdir(join(home, "channels"))).toEqual([]);
  await expect(sendSessionMessage(id, text)).rejects.toThrow("not accepting");
  await expect(removeSessionEndpoint("../other")).rejects.toThrow(
    "Taube session ID",
  );
});

test(
  "closing during acceptance flushes the receipt and disconnects idle clients",
  async () => {
    let stopping: Promise<void> | undefined;
    const channel = await openSessionChannel(id, () => {
      stopping = channel.close();
      return true;
    });
    const { port } = JSON.parse(await readFile(endpoint(), "utf8"));
    const idle = connect(port, "127.0.0.1");
    try {
      await once(idle, "connect");
      const ended = once(idle, "close");
      await sendSessionMessage(id, "last message");
      await stopping;
      await ended;
    } finally {
      idle.destroy();
      await channel.close();
    }
  },
  scaled(3_000),
);

test("the legacy endpoint format yields a queue receipt without claiming a tracked ID", async () => {
  const received: string[] = [];
  const channel = await openSessionChannel(id, (request) => {
    if (request.type !== "message") throw new Error("Expected text");
    received.push(request.text);
    return true;
  });
  try {
    const { port, key } = JSON.parse(await readFile(endpoint(), "utf8"));
    await writeFile(endpoint(), JSON.stringify({ port, key }));
    await expect(compactSession(id)).rejects.toThrow(
      "does not support compact",
    );
    expect(await sendSessionMessage(id, "legacy wire format")).toBeUndefined();
    expect(received).toEqual(["legacy wire format"]);
  } finally {
    await channel.close();
  }
});

test("a failed journal sync prevents a successful queue receipt", async () => {
  const journal = await openTurnJournal(id);
  const file = await open(join(home, "turns", `${id}.ndjson`), "r");
  const prototype = Object.getPrototypeOf(file) as typeof file;
  await file.close();
  const channel = await openSessionChannel(id, async (_text, messageId) => {
    await journal.queue(messageId);
    return true;
  });
  const sync = spyOn(prototype, "sync").mockRejectedValue(
    new Error("sync failed"),
  );
  try {
    await expect(sendSessionMessage(id, "cannot persist")).rejects.toThrow(
      "delivery is unknown",
    );
    expect(sync).toHaveBeenCalledTimes(1);
  } finally {
    sync.mockRestore();
    await channel.close();
    await expect(journal.close("failed")).rejects.toThrow("sync failed");
  }
});

test("a stale port receives no plaintext and cannot forge a queue receipt", async () => {
  const channel = await openSessionChannel(id, () => true);
  let descriptor: { port: number; key: string };
  try {
    descriptor = JSON.parse(await readFile(endpoint(), "utf8"));
  } finally {
    await channel.close();
  }
  const bytes: Buffer[] = [];
  const listener = createServer((socket) => {
    socket.once("data", (chunk) => {
      bytes.push(Buffer.from(chunk));
      socket.end(
        Buffer.concat([
          Buffer.from([1]),
          Buffer.alloc(16),
          Buffer.from(randomUUID()),
        ]),
      );
    });
  });
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  try {
    descriptor.port = (listener.address() as AddressInfo).port;
    await writeFile(endpoint(), JSON.stringify(descriptor), { mode: 0o600 });
    const text = "private follow-up for original owner";
    const failure = await sendSessionMessage(id, text).catch((error) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(FollowUpNotAccepted);
    expect(failure.message).toContain("delivery is unknown");
    await expect(stopSession(id)).rejects.toThrow("acceptance is unknown");
    const captured = Buffer.concat(bytes);
    expect(captured.length).toBeGreaterThan(Buffer.byteLength(text));
    expect(captured.includes(text)).toBe(false);
    expect(captured.includes(descriptor.key)).toBe(false);
  } finally {
    await new Promise<void>((resolve) => listener.close(() => resolve()));
  }
});

test(
  "oversized frames are rejected and a slow sender has a fixed deadline",
  async () => {
    const received: string[] = [];
    const channel = await openSessionChannel(id, (request) => {
      if (request.type !== "message") throw new Error("Expected text");
      received.push(request.text);
      return true;
    });
    const { port } = JSON.parse(await readFile(endpoint(), "utf8"));
    const oversized = connect(port, "127.0.0.1");
    const slow = connect(port, "127.0.0.1");
    let trickle: ReturnType<typeof setInterval> | undefined;
    try {
      await Promise.all([once(oversized, "connect"), once(slow, "connect")]);
      const bothClosed = Promise.all([
        once(oversized, "close"),
        once(slow, "close"),
      ]);
      oversized.write(Buffer.alloc(4, 0xff));
      const header = Buffer.alloc(4);
      header.writeUInt32BE(4096);
      slow.write(header);
      trickle = setInterval(() => slow.write(Buffer.alloc(1)), 750);
      await bothClosed;
      expect(received).toEqual([]);
      await sendSessionMessage(id, "new client");
      expect(received).toEqual(["new client"]);
    } finally {
      clearInterval(trickle);
      oversized.destroy();
      slow.destroy();
      await channel.close();
    }
  },
  scaled(12_000),
);

test("a closed endpoint port reports the channel unreachable", async () => {
  const channel = await openSessionChannel(id, () => true);
  const published = await readFile(endpoint(), "utf8");
  await channel.close();
  // A stale endpoint file whose listener is gone refuses the connection.
  await writeFile(endpoint(), published, { mode: 0o600 });
  try {
    await expect(sendSessionMessage(id, "hello")).rejects.toBeInstanceOf(
      SessionChannelUnreachable,
    );
  } finally {
    await removeSessionEndpoint(id);
  }
});

const actor = { dispatcher: "lead" };

test(
  "an interrupt waits for the runner's typed receipt past the send deadline",
  async () => {
    const received: unknown[] = [];
    const channel = await openSessionChannel(id, async (request, messageId) => {
      received.push(request);
      // Keep the simulated reply past the ordinary 5s send deadline and within
      // the interrupt cleanup window even on slow test hosts.
      const delay = Math.min(scaled(5_500), 10_000);
      await new Promise((resolve) => setTimeout(resolve, delay));
      return {
        status: "delivered",
        turn: 2,
        interrupted: { turn: 1, at: messageId },
        discarded: [],
      };
    });
    try {
      expect(JSON.parse(await readFile(endpoint(), "utf8"))).toMatchObject({
        interruptRequests: true,
      });
      const text = "next\u0000 step é";
      const result = await interruptSession(id, {
        text,
        discardQueued: true,
        timeoutMs: 1_000,
        actor: { dispatcher: null, caller: { host: "h", conversationId: "c" } },
      });
      expect(result.reply).toEqual({
        status: "delivered",
        turn: 2,
        interrupted: { turn: 1, at: result.messageId },
        discarded: [],
      });
      expect(received).toEqual([
        {
          type: "interrupt",
          text,
          discardQueued: true,
          timeoutMs: 1_000,
          actor: {
            dispatcher: null,
            caller: { host: "h", conversationId: "c" },
          },
        },
      ]);
    } finally {
      await channel.close();
    }
  },
  scaled(15_000),
);

test("an interrupt to a runner without the endpoint flag is unsupported and sends nothing", async () => {
  let connections = 0;
  const server = createServer((socket) => {
    connections++;
    socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as AddressInfo;
    await mkdir(join(home, "channels"), { mode: 0o700 });
    await writeFile(
      endpoint(),
      JSON.stringify({
        port,
        key: "0".repeat(64),
        trackedReceipts: true,
        compactRequests: true,
        stopRequests: true,
      }),
      { mode: 0o600 },
    );
    await expect(
      interruptSession(id, {
        text: "x",
        discardQueued: false,
        timeoutMs: 1_000,
        actor,
      }),
    ).rejects.toBeInstanceOf(InterruptUnsupported);
    expect(connections).toBe(0);
  } finally {
    server.close();
  }
});

test("a declined interrupt and a closed channel are distinguishable", async () => {
  const channel = await openSessionChannel(id, () => false);
  const request = { text: "x", discardQueued: false, timeoutMs: 1_000, actor };
  try {
    expect(await interruptSession(id, request)).toEqual({
      messageId: expect.any(String),
      reply: undefined,
    });
  } finally {
    await channel.close();
  }
  await expect(interruptSession(id, request)).rejects.toBeInstanceOf(
    SessionChannelUnreachable,
  );
});
