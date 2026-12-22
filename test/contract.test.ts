import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import manifest from "../package.json";
import {
  contractVersion,
  type SessionEvent,
  sessionStatuses,
  type TurnDelta,
  type TurnsSnapshot,
} from "../src/contract.ts";
import { isActive, isTerminal } from "../src/sessions.ts";
import type { TestScenario } from "../src/test-acp.ts";
import { detectedCallerEnv } from "./fixtures/caller-env.ts";
import { unpackCli } from "./fixtures/packed-cli.ts";
import { scaled, useCliTestTimeout } from "./fixtures/timeouts.ts";

useCliTestTimeout();

const root = resolve(import.meta.dir, "..");
const cli = join(root, "src/cli.ts");
const contract = join(root, "src/contract.ts");
const testAcp = join(root, "src/taube-test-acp.ts");
const tsc = join(root, "node_modules/typescript/bin/tsc");
const node = Bun.which("node") ?? "node";
const note =
  "The previous step was interrupted. Check the current state before continuing.\n\n";
const children: ReturnType<typeof Bun.spawn>[] = [];
let home: string;
let workspace: string;

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "taube-contract-")));
  workspace = join(home, "workspace");
  await mkdir(workspace);
});

afterEach(async () => {
  for (const child of children)
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGTERM");
  await Promise.all(children.splice(0).map((child) => child.exited));
  await rm(home, { recursive: true, force: true });
});

// Type-checks the files of a project directory. Returns the compiler output.
async function typeCheck(directory: string, options: object, files: string[]) {
  await writeFile(
    join(directory, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        noEmit: true,
        target: "esnext",
        types: [],
        ...options,
      },
      files,
    }),
  );
  const run = Bun.spawnSync([node, tsc, "--project", directory], {
    cwd: directory,
  });
  return {
    status: run.exitCode,
    output: run.stdout.toString() + run.stderr.toString(),
  };
}

test("the session statuses of the contract split into active and terminal", () => {
  expect(contractVersion).toBe(1);
  expect(sessionStatuses.filter(isActive)).toEqual(["queued", "running"]);
  expect(sessionStatuses.filter(isTerminal)).toEqual([
    "completed",
    "failed",
    "interrupted",
  ]);
});

test("the packed package resolves @losoft/taube/contract for a consumer", async () => {
  await unpackCli(home);
  const installed = join(home, "node_modules", manifest.name);
  await mkdir(dirname(installed), { recursive: true });
  await rename(join(home, "package"), installed);

  // The declarations must stand alone in a package without its dependencies.
  const types = manifest.exports["./contract"].types;
  const declarations = await readFile(join(installed, types), "utf8");
  expect(declarations).not.toMatch(/\bimport\b|\bfrom\s*["']|<reference/);
  expect(declarations).toContain("Since 0.7.0.");

  await writeFile(join(home, "package.json"), '{"type":"module"}');
  await writeFile(
    join(home, "consumer.ts"),
    `import {
  workflowStreamVersion, type WorkflowStreamLine, type RunSummary,
  contractVersion,
  sessionStatuses,
  type ContextWindow,
  type DispatchFailure,
  type ReportedCost,
  type SessionEvent,
  type SessionRecord,
  type SessionStatus,
  type TurnDelta,
  type TurnEvent,
  type TurnsSnapshot,
} from "${manifest.name}/contract";

export const workflowVersion: 1 = workflowStreamVersion;
// @ts-expect-error Version 2 is incompatible with the v1 envelope.
export const incompatible: WorkflowStreamLine = {version:2,type:"snapshot",runs:[]};
const legacyRun: RunSummary = {
  runId: "run", dispatcher: "run", ownerDispatcher: "owner",
  caller: { source: "unknown", host: null, conversationId: null },
  workflow: { name: null, file: null }, status: "completed", stub: false,
  startedAt: "", finishedAt: "", totals: { dispatches: 0, retries: 0, schemaRetries: 0, ms: 0 },
  current: null, limit: null, error: null, worktree: null,
};
export const legacySnapshot: WorkflowStreamLine = {version:1,type:"snapshot",runs:[legacyRun]};
export const detailSummary: WorkflowStreamLine = {
  version: 1, type: "run", run: {
    ...legacyRun, summaryVersion: 1, maxDispatches: 7, runTimeout: 23, concurrency: 2,
    cwd: "/workspace", observedHarnesses: [], journalEpoch: 2,
  },
};
export const version: 1 = contractVersion;
export const statuses: readonly SessionStatus[] = sessionStatuses;
export const usage: ContextWindow = { used: 0, size: 128 };
export const cost: ReportedCost | undefined = usage.cost;
export const billed: ContextWindow = { ...usage, cost: { amount: 0, currency: "credits" } };

type Failure<C extends DispatchFailure["code"]> = Extract<DispatchFailure, { code: C }>;
export const caller: Failure<"caller_invalid"> = { code: "caller_invalid" };
export const base: Failure<"worktree_base_unknown"> = { code: "worktree_base_unknown" };
export const repo: Failure<"repo_wrong_destination"> = { code: "repo_wrong_destination" };
export const setup: Failure<"setup_timeout"> = { code: "setup_timeout" };
export const mcp: Failure<"mcp_registration_failed"> = { code: "mcp_registration_failed" };
export const queued: Failure<"queue_timeout"> = { code: "queue_timeout" };
export const lost: Failure<"owner_lost"> = { code: "owner_lost" };
export const interrupted: Failure<"interrupt_timeout"> = { code: "interrupt_timeout" };

export function lastActivity(record: SessionRecord): string | undefined {
  return record.lastActivityAt;
}

export function records(event: SessionEvent): SessionRecord[] {
  if (event.type === "snapshot") return event.sessions;
  if (event.type === "status") return [event.session];
  return [];
}

// Since 0.9.0 a watch line can also carry a caller event for one session.
export function callerSeq(event: SessionEvent): [string, number] | null {
  if (event.type === "snapshot" || event.type === "status") return null;
  return [event.sessionId, event.seq ?? 0];
}

export function events(line: TurnsSnapshot | TurnDelta): TurnEvent[] {
  if ("type" in line && line.type === "event") return [line.event];
  if ("turns" in line) return line.turns.flatMap((turn) => turn.events ?? []);
  return [];
}

// @ts-expect-error A status outside the contract must not type-check.
export const unknownStatus: SessionStatus = "paused";
`,
  );
  const checked = await typeCheck(
    home,
    { module: "nodenext", skipLibCheck: false },
    ["consumer.ts"],
  );
  expect(checked.output).toBe("");
  expect(checked.status).toBe(0);

  const loaded = Bun.spawnSync(
    [
      node,
      "--input-type=module",
      "--eval",
      `import * as contract from "${manifest.name}/contract"; console.log(JSON.stringify(contract));`,
    ],
    { cwd: home },
  );
  expect(loaded.exitCode, loaded.stderr.toString()).toBe(0);
  expect(JSON.parse(loaded.stdout.toString())).toEqual({
    contractVersion,
    workflowStreamVersion: 1,
    sessionStatuses: [...sessionStatuses],
  });
});

async function scenario(steps: TestScenario["steps"]) {
  const path = join(home, "scenario.json");
  await writeFile(path, JSON.stringify({ steps }));
  await writeFile(
    join(workspace, ".acpxrc.json"),
    JSON.stringify({
      agents: {
        codex: { argv: [process.execPath, testAcp, "--scenario", path] },
      },
    }),
  );
}

// Starts the CLI and collects its stdout lines while it runs.
function start(args: string[]) {
  const child = Bun.spawn(
    [node, "--disable-warning=ExperimentalWarning", cli, ...args],
    {
      cwd: workspace,
      env: {
        ...process.env,
        ...detectedCallerEnv,
        HOME: home,
        LOSOFT_TAUBE_HOME: join(home, "state"),
        TAUBE_DISPATCHER: "lead",
        TAUBE_PROCESS_OWNER: undefined,
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: scaled(60_000),
      killSignal: "SIGKILL",
    },
  );
  children.push(child);
  const lines: string[] = [];
  const read = (async () => {
    let rest = "";
    for await (const chunk of child.stdout.pipeThrough(
      new TextDecoderStream(),
    )) {
      const parts = (rest + chunk).split("\n");
      rest = parts.pop() ?? "";
      lines.push(...parts);
    }
  })();
  const done = Promise.all([
    child.exited,
    new Response(child.stderr).text(),
    read,
  ]).then(([status, err]) => ({ status, err, lines }));
  return { child, done, lines };
}

async function finished(args: string[]) {
  const result = await start(args).done;
  expect(result.status, result.err).toBe(0);
  return result.lines;
}

async function waitFor<T>(probe: () => T | undefined) {
  const deadline = Date.now() + scaled(15_000);
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("Condition not reached.");
    await Bun.sleep(25);
  }
}

// Waits for the first line that satisfies the probe and returns it parsed.
function line<T>(run: { lines: string[] }, probe: (value: T) => boolean) {
  return waitFor(() =>
    run.lines.map((text): T => JSON.parse(text)).find(probe),
  );
}

// Runs one session through an interrupt, a permission request and a queued
// follow-up, and returns every line the two commands printed.
async function recordStreams() {
  await scenario([
    { prompt: "work", text: "never", delayMs: 10_000 },
    { prompt: `${note}new plan`, text: "new answer", permission: true },
    { prompt: "afterwards", chunks: ["queued ", "answer"], delayMs: 500 },
  ]);
  const watch = start(["sessions", "watch", "--all"]);
  await line<SessionEvent>(watch, (event) => event.type === "snapshot");
  const dispatch = start([
    "dispatch",
    "codex",
    "--allow",
    "fetch",
    "--prompt",
    "work",
  ]);
  const { session } = await line<Extract<SessionEvent, { type: "status" }>>(
    watch,
    (event) => event.type === "status" && event.session.status === "running",
  );
  const id = session.id;
  const deltas = start(["sessions", "turns", id, "--watch", "--deltas"]);
  const snapshots = start(["sessions", "turns", id, "--watch"]);
  await line<TurnDelta>(deltas, (delta) => delta.type === "snapshot");
  await line<TurnsSnapshot>(snapshots, (snapshot) => snapshot.available);

  await finished(["sessions", "send", id, "--prompt", "afterwards"]);
  await finished([
    "sessions",
    "send",
    id,
    "--interrupt",
    "--prompt",
    "new plan",
  ]);
  const ran = await dispatch.done;
  expect(ran.status, ran.err).toBe(0);
  await line<SessionEvent>(
    watch,
    (event) => event.type === "status" && event.session.status === "completed",
  );
  watch.child.kill("SIGTERM");
  await watch.done;
  expect((await deltas.done).status).toBe(0);
  expect((await snapshots.done).status).toBe(0);
  return {
    watch: [
      ...watch.lines,
      ...(await finished(["sessions", "watch", "--once", "--id", id])),
    ],
    turns: [...snapshots.lines, ...(await finished(["sessions", "turns", id]))],
    deltas: deltas.lines,
  };
}

function kinds(lines: string[]) {
  return [
    ...new Set(lines.map((text): string => JSON.parse(text).type)),
  ].sort();
}

// One declaration per output line. The compiler reports a field that the
// contract does not know, a missing required field and a value of another type.
function declarations(type: string, lines: string[], expectError = false) {
  return lines
    .map(
      (text, index) =>
        `${expectError ? "// @ts-expect-error This line left the contract.\n" : ""}export const ${type}${index}: contract.${type} = ${text};\n`,
    )
    .join("");
}

function edited(text: string, edit: (value: Record<string, unknown>) => void) {
  const value = JSON.parse(text);
  edit(value);
  return JSON.stringify(value);
}

// Lines that differ from real output in one field each.
function drifted(streams: Awaited<ReturnType<typeof recordStreams>>) {
  const status = streams.watch.find((text) => text.includes('"status"')) ?? "";
  const turns = streams.turns.at(-1) ?? "";
  const end = streams.deltas.find((text) => text.includes('"turn_end"')) ?? "";
  return {
    SessionEvent: [
      edited(status, (event) => {
        Object.assign(event.session as object, { unknownField: 1 });
      }),
      edited(status, (event) => {
        Object.assign(event.session as object, { status: "paused" });
      }),
      edited(status, (event) => {
        delete (event.session as Record<string, unknown>).selection;
      }),
    ],
    TurnsSnapshot: [
      edited(turns, (snapshot) => {
        snapshot.turns = [{ ...(snapshot.turns as object[])[0], extra: true }];
      }),
      edited(turns, (snapshot) => {
        delete snapshot.available;
      }),
    ],
    TurnDelta: [
      edited(end, (delta) => {
        delta.type = "turn_finished";
      }),
      edited(end, (delta) => {
        delta.seq = "1";
      }),
    ],
  };
}

test("real sessions watch and sessions turns output type-checks against the contract", async () => {
  const streams = await recordStreams();
  // The recording must reach every line type; otherwise the check is hollow.
  expect(kinds(streams.watch)).toEqual(["snapshot", "status"]);
  expect(kinds(streams.deltas)).toEqual([
    "event",
    "message",
    "session",
    "snapshot",
    "text",
    "turn",
    "turn_end",
    "turn_update",
  ]);
  const events = (JSON.parse(streams.turns.at(-1) ?? "") as TurnsSnapshot).turns
    .flatMap((turn) => turn.events ?? [])
    .map((event) => event.type);
  expect(new Set(events)).toEqual(new Set(["permission", "text"]));

  const header = `import type * as contract from ${JSON.stringify(contract)};\n`;
  await writeFile(
    join(home, "output.ts"),
    header +
      declarations("SessionEvent", streams.watch) +
      declarations("TurnsSnapshot", streams.turns) +
      declarations("TurnDelta", streams.deltas),
  );
  const drift = drifted(streams);
  await writeFile(
    join(home, "drift.ts"),
    header +
      declarations("SessionEvent", drift.SessionEvent, true) +
      declarations("TurnsSnapshot", drift.TurnsSnapshot, true) +
      declarations("TurnDelta", drift.TurnDelta, true),
  );
  const checked = await typeCheck(
    home,
    {
      module: "preserve",
      moduleResolution: "bundler",
      allowImportingTsExtensions: true,
    },
    ["output.ts", "drift.ts"],
  );
  expect(checked.output).toBe("");
  expect(checked.status).toBe(0);
});
