import { beforeEach, expect, test } from "bun:test";
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  statfs,
  symlink,
  unlink,
  watch,
  writeFile,
} from "node:fs/promises";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { hostDiagnostic } from "../src/commands/hosts-cli.ts";
import { hostFailure } from "../src/host-status.ts";
import {
  socketCapableFilesystem,
  socketlessFilesystems,
  supportsSockets,
} from "../src/remote/control.ts";
import { currentOwner } from "../src/sessions.ts";
import { fixHint } from "../src/shared/host-fix.ts";
import { probeErrorCode } from "../src/ssh.ts";
import { detectedCallerEnv } from "./fixtures/caller-env.ts";
import { fixtureMuxTransport } from "./fixtures/mux-transport.ts";
import {
  adapter,
  command,
  host,
  json,
  remoteHostCli,
  root,
} from "./fixtures/remote-host-cli.ts";
import {
  ageSessionRecord,
  sessionAgingEnv,
  thirtyDaysMs,
} from "./fixtures/session-aging.ts";
import { scaled, useCliTestTimeout } from "./fixtures/timeouts.ts";

useCliTestTimeout();
const cli = remoteHostCli();
const {
  invoke,
  run,
  call,
  localConfig,
  receiver,
  eligibleReceiver,
  loginFixture,
  npmFixture,
  useHome,
} = cli;
// The harness replaces its paths in its own hook, which runs first.
let dir: string, home: string;
beforeEach(() => {
  ({ dir, home } = cli.paths);
});

test("SSH replays a lost receipt and collapses concurrent detached requests", async () => {
  const starts = join(dir, "starts");
  const preload = join(dir, "count-starts.mjs");
  await writeFile(
    preload,
    `
    import { appendFileSync } from "node:fs";
    appendFileSync(${JSON.stringify(starts)}, "start\\n");
  `,
  );
  await receiver("pi5", {
    maxSessions: 1,
    agents: {
      fixture: { argv: ["node", "--import", preload, ...adapter.slice(1)] },
    },
  });
  const request = [
    "dispatch",
    "fixture",
    "--host",
    "a",
    "--detach",
    "--request-id",
    "lost",
    "--prompt",
    "original SSH prompt",
  ];
  const wait = (requestId: string) =>
    call(
      "sessions",
      "wait",
      "--host",
      "a",
      "--request-id",
      requestId,
      "--include-response",
      "--timeout-ms",
      "10000",
    );
  expect(await run(request, false, { FAKE_DROP_RECEIPT: "1" })).toContain(
    "ssh exited 255",
  );
  const {
    sessions: [record],
  } = await wait("lost");
  const original = await call(...request);
  expect(original).toMatchObject({
    sessionId: record.id,
    host: "a",
    requestId: "lost",
    queue: { pool: "a" },
  });
  expect(record).toMatchObject({
    status: "completed",
    response: "test-acp: original SSH prompt",
  });
  expect(await readFile(starts, "utf8")).toBe("start\n");

  const race = request.map((arg) => (arg === "lost" ? "race" : arg));
  const [left, right] = await Promise.all([call(...race), call(...race)]);
  expect(right).toEqual(left);
  expect(left.sessionId).not.toBe(original.sessionId);
  expect((await wait("race")).sessions).toMatchObject([
    {
      id: left.sessionId,
      status: "completed",
      response: "test-acp: original SSH prompt",
    },
  ]);
  expect(await readFile(starts, "utf8")).toBe("start\nstart\n");
  const conflict = await run([...race, "--allow", "read"], false);
  expect(conflict).toContain('"code":"request_id_conflict"');
  expect(conflict).not.toContain("original SSH prompt");
});

test("classic named dispatch remains collectible and discovery never initializes its receiver", async () => {
  const request = [
    "dispatch",
    "fixture",
    "--host",
    "a",
    "--detach",
    "--request-id",
    "classic",
    "--prompt",
    "classic prompt",
  ];
  const env = { FAKE_REPLAY_PROBE: "classic" };
  const out = await run(request, true, env);
  const receipt = JSON.parse(out);
  const collected = await call(
    "sessions",
    "wait",
    "--host",
    "a",
    "--request-id",
    "classic",
    "--include-response",
    "--timeout-ms",
    "10000",
  );
  expect(collected.sessions).toMatchObject([
    { id: receipt.sessionId, response: "test-acp: classic prompt" },
  ]);
  expect(await run(request, false, env)).toContain(
    "already exists for this dispatcher",
  );
  await run(["hosts", "--json"], true, {
    TAUBE_REPLAY_BOOTSTRAP: JSON.stringify({
      flags: {},
      dispatcher: "fixture",
      requestId: "ambient",
    }),
  });
  await expect(stat(join(home, "receiver-identity"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  await call("hosts", "check", "a", "--json");
  await expect(
    stat(join(dir, "pi5", "receiver-identity")),
  ).rejects.toMatchObject({ code: "ENOENT" });
  expect(
    await run(
      [...request.slice(0, -4), "--request-id", "new", "--prompt", "new"],
      false,
      { FAKE_REPLAY_PROBE: "malformed" },
    ),
  ).toContain("receiver_home_unverified");
  expect(
    await run(
      [...request.slice(0, -4), "--request-id", "missing", "--prompt", "new"],
      false,
      { FAKE_REPLAY_PROBE: "missing" },
    ),
  ).toContain("receiver_home_unverified");
});

test("a classic receiver never fences a request ID for another host", async () => {
  await receiver("pi6");
  await localConfig({ a: host("pi5"), b: host("pi6") });
  const env = { FAKE_REPLAY_PROBE: "classic" };
  const dispatchTo = (name: string) => [
    "dispatch",
    "fixture",
    "--host",
    name,
    "--detach",
    "--request-id",
    "shared",
    "--prompt",
    "classic prompt",
  ];
  const first = JSON.parse(await run(dispatchTo("a"), true, env));
  // The name belongs to each receiver's own store, so host b knows nothing.
  const second = JSON.parse(await run(dispatchTo("b"), true, env));
  expect(second.sessionId).not.toBe(first.sessionId);
  for (const [name, receipt] of [
    ["a", first],
    ["b", second],
  ] as const)
    expect(
      (
        await call(
          "sessions",
          "wait",
          "--host",
          name,
          "--request-id",
          "shared",
          "--include-response",
          "--timeout-ms",
          "10000",
        )
      ).sessions,
    ).toMatchObject([
      { id: receipt.sessionId, response: "test-acp: classic prompt" },
    ]);
  // A classic selection records no route, so nothing can fence the name.
  expect(
    (await readdir(join(home, "request-routes"))).filter((entry) =>
      entry.endsWith(".json"),
    ),
  ).toEqual([]);
});

test("bound dispatch and collection refuse a changed effective receiver home", async () => {
  const request = [
    "dispatch",
    "fixture",
    "--host",
    "a",
    "--detach",
    "--request-id",
    "bound",
    "--prompt",
    "original",
  ];
  const receipt = await call(...request);
  const wait = [
    "sessions",
    "wait",
    "--host",
    "a",
    "--request-id",
    "bound",
    "--timeout-ms",
    "10000",
  ];
  expect((await call(...wait)).sessions[0].id).toBe(receipt.sessionId);
  await receiver("replacement");
  const env = { FAKE_EFFECTIVE_HOME: "replacement" };
  expect(await run(request, false, env)).toContain("receiver_home_unverified");
  expect(await run(wait, false, env)).toContain("receiver_home_unverified");
  await expect(
    stat(join(dir, "replacement", "receiver-identity")),
  ).rejects.toMatchObject({ code: "ENOENT" });
});

test("automatic replay keeps the selected receiver after a lost response and load change", async () => {
  await receiver("vm");
  for (const dest of ["pi5", "vm"])
    await json(join(dir, dest, "auth", "fixture.json"), {
      authenticated: true,
      checkedAt: new Date().toISOString(),
    });
  await localConfig({ a: host("pi5"), b: host("vm") });
  const request = [
    "dispatch",
    "fixture",
    "--host",
    "auto",
    "--host-label",
    "build",
    "--detach",
    "--request-id",
    "auto-retry",
    "--prompt",
    "routed",
  ];
  expect(await run(request, false, { FAKE_DROP_RECEIPT: "1" })).toContain(
    "ssh exited 255",
  );
  const [selected] = (await readdir(join(home, "request-routes"))).filter(
    (name) => name.endsWith(".json"),
  );
  const route = JSON.parse(
    await readFile(join(home, "request-routes", selected), "utf8"),
  );
  const first = await call(
    "sessions",
    "wait",
    "--host",
    route.host,
    "--request-id",
    "auto-retry",
    "--timeout-ms",
    "10000",
  );
  const [left, right] = await Promise.all([call(...request), call(...request)]);
  expect(right).toEqual(left);
  expect(left).toMatchObject({
    host: route.host,
    sessionId: first.sessions[0].id,
  });
  const other = route.host === "a" ? "vm" : "pi5";
  await expect(
    stat(join(dir, other, "receiver-identity")),
  ).rejects.toMatchObject({ code: "ENOENT" });
  await localConfig({
    [route.host]: host("down"),
    [route.host === "a" ? "b" : "a"]: host(other),
  });
  expect(await run(request, false)).toContain("unreachable");
  await expect(stat(join(dir, other, "sessions"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

test("automatic URL dispatch requires replay before contacting a classic receiver", async () => {
  await json(join(dir, "pi5", "auth", "fixture.json"), {
    authenticated: true,
    checkedAt: new Date().toISOString(),
  });
  const args = [
    "dispatch",
    "fixture",
    "--host",
    "auto",
    "--host-label",
    "build",
    "--repo",
    join(dir, "missing"),
    "--ref",
    "main",
    "--detach",
    "--request-id",
    "needs-replay",
    "--prompt",
    "no preparation",
  ];
  expect(await run(args, false, { FAKE_REPLAY_PROBE: "classic" })).toContain(
    "host_too_old",
  );
  await expect(stat(join(dir, "pi5", "repositories"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(await readFile(join(dir, "calls"), "utf8")).not.toContain(
    "'dispatch'",
  );
  const unnamed = args.filter(
    (arg) => arg !== "--request-id" && arg !== "needs-replay",
  );
  expect(
    await run(unnamed, false, { FAKE_REPLAY_PROBE: "classic" }),
  ).not.toContain("host_too_old");
  expect(await readFile(join(dir, "calls"), "utf8")).toContain("'dispatch'");
});

test("authorized bootstrap resumes a durable candidate and never replaces an established identity", async () => {
  const identity = join(dir, "pi5", "receiver-identity");
  const candidate = "64e22667-875a-492a-b4af-98e3404bad52";
  const initial = await call("hosts", "check", "a", "--json");
  expect(initial.features).toEqual(["repositories-recover"]);
  expect(initial.canInitializeReplay).toBe(true);
  await expect(stat(identity)).rejects.toMatchObject({ code: "ENOENT" });
  await mkdir(identity, { mode: 0o700 });
  await writeFile(join(identity, "intent.json"), JSON.stringify(candidate), {
    mode: 0o600,
  });
  const request = [
    "dispatch",
    "fixture",
    "--host",
    "a",
    "--detach",
    "--request-id",
    "bootstrap",
    "--prompt",
    "single identity",
  ];
  const other = request.map((value) =>
    value === "bootstrap" ? "bootstrap-other" : value,
  );
  const [first, second] = await Promise.all([call(...request), call(...other)]);
  expect(second.sessionId).not.toBe(first.sessionId);
  const completed = await call(
    "sessions",
    "wait",
    "--host",
    "a",
    "--request-id",
    "bootstrap",
    "--timeout-ms",
    "10000",
  );
  expect(completed.sessions[0].id).toBe(first.sessionId);
  await call(
    "sessions",
    "wait",
    "--host",
    "a",
    "--request-id",
    "bootstrap-other",
    "--timeout-ms",
    "10000",
  );
  expect(await call("hosts", "check", "a", "--json")).toMatchObject({
    receiverHomeId: candidate,
    features: [
      "request-replay-v1",
      "request-route-fence-v1",
      "repositories-recover",
    ],
  });
  await rm(join(identity, "identity.json"));
  expect(await call("hosts", "check", "a", "--json")).toMatchObject({
    receiverHomeError: "receiver_home_unverified",
    features: [],
  });
  expect(await run(request, false)).toContain("receiver_home_unverified");
  await expect(stat(join(identity, "identity.json"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

test("an incomplete auto route waits for capacity only on its original receiver", async () => {
  await receiver("vm");
  for (const dest of ["pi5", "vm"])
    await json(join(dir, dest, "auth", "fixture.json"), {
      authenticated: true,
      checkedAt: new Date().toISOString(),
    });
  await localConfig({ a: host("pi5"), b: host("vm") });
  const request = [
    "dispatch",
    "fixture",
    "--host",
    "auto",
    "--host-label",
    "build",
    "--detach",
    "--request-id",
    "incomplete",
    "--prompt",
    "once",
  ];
  expect(await run(request, false, { FAKE_SKIP_DISPATCH: "1" })).toContain(
    "ssh exited 255",
  );
  const [selected] = (await readdir(join(home, "request-routes"))).filter(
    (name) => name.endsWith(".json"),
  );
  const route = JSON.parse(
    await readFile(join(home, "request-routes", selected), "utf8"),
  );
  const ssh = route.host === "a" ? "pi5" : "vm";
  expect(
    await run([...request, "--host-wait-ms", "200"], false, {
      FAKE_SATURATE: ssh,
    }),
  ).toContain("No eligible host has free global and target slots");
  const receipt = await call(...request);
  expect(receipt.host).toBe(route.host);
  expect(
    (
      await call(
        "sessions",
        "wait",
        "--host",
        route.host,
        "--request-id",
        "incomplete",
        "--timeout-ms",
        "10000",
      )
    ).sessions[0].id,
  ).toBe(receipt.sessionId);
});

test("identity publication failure withholds replay and leaves no registration", async () => {
  const preload = join(dir, "identity-fault.cjs");
  await writeFile(
    preload,
    `
    if (process.argv.some((arg) => arg === "host-info" || arg === "_inspect-host-v1")) {
      const fs = require("node:fs/promises");
      const link = fs.link;
      fs.link = (source, target) => {
        if (target.endsWith("receiver-identity/complete.json"))
          return Promise.reject(Object.assign(new Error("fixture publication failure"), { code: "EIO" }));
        return link(source, target);
      };
      require("node:module").syncBuiltinESMExports();
    }
  `,
  );
  const request = [
    "dispatch",
    "fixture",
    "--host",
    "a",
    "--detach",
    "--request-id",
    "publication",
    "--prompt",
    "once",
  ];
  expect(
    await run(request, false, { NODE_OPTIONS: `--require "${preload}"` }),
  ).toContain("receiver_home_unverified");
  await expect(stat(join(dir, "pi5", "sessions"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  const uninitialized = await call("hosts", "check", "a", "--json");
  expect(uninitialized.features).toEqual(["repositories-recover"]);
  expect(uninitialized.receiverHomeId).toBeUndefined();
  const identity = join(dir, "pi5", "receiver-identity");
  const candidate = JSON.parse(
    await readFile(join(identity, "intent.json"), "utf8"),
  );
  const receipt = await call(...request);
  expect((await call("hosts", "check", "a", "--json")).receiverHomeId).toBe(
    candidate,
  );
  await call(
    "sessions",
    "wait",
    "--host",
    "a",
    receipt.sessionId,
    "--timeout-ms",
    "10000",
  );
});

test("route release survives a lost proof and fences an in-flight forward before relocation", async () => {
  await receiver("vm");
  await json(join(dir, "pi5", "auth", "fixture.json"), {
    authenticated: true,
    checkedAt: new Date().toISOString(),
  });
  const args = [
    "dispatch",
    "fixture",
    "--host",
    "a",
    "--detach",
    "--request-id",
    "release",
    "--prompt",
    "same prompt",
  ];
  const release = ["sessions", "release-route", "--request-id", "release"];
  const auto = [
    ...args.map((value) => (value === "a" ? "auto" : value)),
    "--host-label",
    "build",
  ];
  expect(await run(auto, false, { FAKE_SKIP_DISPATCH: "1" })).toContain(
    "ssh exited 255",
  );
  const calls = (await readFile(join(dir, "calls"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[]);
  const delayed = calls.find((line) =>
    line.at(-1)?.includes("'_replay-dispatch'"),
  );
  expect(delayed).toBeDefined();
  if (!delayed) throw new Error("Missing delayed forwarding command.");
  await expect(stat(join(dir, "pi5", "sessions"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(await run(release, false, { FAKE_DROP_RELEASE: "1" })).toContain(
    "unreachable",
  );
  expect(
    (await readdir(join(home, "request-routes"))).filter((file) =>
      file.endsWith(".json"),
    ),
  ).toHaveLength(1);
  expect(await call(...release)).toMatchObject({
    status: "cancelled",
    host: "a",
  });
  const late = Bun.spawn([join(dir, "ssh"), ...delayed], {
    env: {
      ...process.env,
      ...detectedCallerEnv,
      TAUBE_DISPATCHER: "fixture",
      HOME: dir,
      FAKE_ROOT: dir,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(late.stdout).text(),
    new Response(late.stderr).text(),
    late.exited,
  ]);
  expect(code, out + err).toBe(1);
  expect(out, err).not.toBe("");
  expect(JSON.parse(out)).toMatchObject({
    failure: { code: "request_id_conflict" },
  });
  await expect(stat(join(dir, "pi5", "sessions"))).rejects.toMatchObject({
    code: "ENOENT",
  });

  await localConfig({ a: host("pi5"), b: host("vm") });
  const replacement = await call(
    ...args.map((value) => (value === "a" ? "b" : value)),
  );
  expect(replacement.host).toBe("b");
  await call(
    "sessions",
    "wait",
    "--host",
    "b",
    replacement.sessionId,
    "--timeout-ms",
    "10000",
  );
});

test("registered route release requires exact prune evidence on the original home", async () => {
  const request = [
    "dispatch",
    "fixture",
    "--host",
    "a",
    "--detach",
    "--request-id",
    "release-pruned",
    "--prompt",
    "original",
  ];
  const release = [
    "sessions",
    "release-route",
    "--request-id",
    "release-pruned",
  ];
  const receipt = await call(...request);
  await call(
    "sessions",
    "wait",
    "--host",
    "a",
    receipt.sessionId,
    "--timeout-ms",
    "10000",
  );
  expect(await run(release, false)).toContain("request_start_uncertain");
  await receiver("replacement");
  expect(
    await run(release, false, { FAKE_EFFECTIVE_HOME: "replacement" }),
  ).toContain("receiver_home_unverified");
  await expect(
    stat(join(dir, "replacement", "receiver-identity")),
  ).rejects.toMatchObject({ code: "ENOENT" });
  const sessions = join(dir, "pi5", "sessions");
  const [name] = await readdir(sessions);
  const path = join(sessions, name);
  const aged = JSON.parse(await readFile(path, "utf8"));
  aged.session.startedAt = "2020-01-01T00:00:00.000Z";
  aged.session.finishedAt = "2020-01-01T00:01:00.000Z";
  await json(path, aged);
  expect(
    await call(
      "sessions",
      "prune",
      "--host",
      "a",
      "--older-than",
      "1d",
      "--apply",
    ),
  ).toMatchObject({ deletedCount: 1 });
  expect(await call(...release)).toMatchObject({ status: "pruned", host: "a" });
  const newReceipt = await call(...request);
  expect(newReceipt.sessionId).not.toBe(receipt.sessionId);
  await call(
    "sessions",
    "wait",
    "--host",
    "a",
    newReceipt.sessionId,
    "--timeout-ms",
    "10000",
  );
});

test.each(["reservation", "unverifiable-lease"])(
  "receiver route release inspects %s evidence after a worker crash",
  async (boundary) => {
    const preload = join(dir, "cancel-crash.cjs");
    await writeFile(
      preload,
      `
      if (process.argv.includes("_dispatch-worker")) {
        const fs = require("node:fs/promises");
        const { dirname } = require("node:path");
        const { link, rename, open } = fs;
        fs.link = async (from, to) => {
          if (process.env.FIXTURE_CUT === "unverifiable-lease" && to.includes("/sessions/request-")) process.exit(88);
          return link(from, to);
        };
        fs.rename = async (from, to) => {
          await rename(from, to);
          if (process.env.FIXTURE_CUT === "reservation" && to.includes("/request-registrations/")) {
            const directory = await open(dirname(to), "r");
            await directory.sync();
            await directory.close();
            process.exit(88);
          }
        };
        require("node:module").syncBuiltinESMExports();
      }
    `,
    );
    const args = [
      "dispatch",
      "fixture",
      "--host",
      "a",
      "--detach",
      "--request-id",
      "uncertain",
      "--prompt",
      "once",
    ];
    expect(
      await run(args, false, {
        NODE_OPTIONS: `--require "${preload}"`,
        FIXTURE_CUT: boundary,
      }),
    ).toContain("Dispatch IPC channel closed");
    const directory = join(dir, "pi5", "request-registrations");
    const [name] = await readdir(directory);
    const release = ["sessions", "release-route", "--request-id", "uncertain"];
    if (boundary === "reservation") {
      expect(await call(...release)).toMatchObject({ status: "cancelled" });
      await expect(stat(join(directory, name))).rejects.toMatchObject({
        code: "ENOENT",
      });
      const receipt = await call(...args);
      await call(
        "sessions",
        "wait",
        "--host",
        "a",
        receipt.sessionId,
        "--timeout-ms",
        "10000",
      );
      return;
    }
    const original = await readFile(join(directory, name), "utf8");
    expect(await run(release, false)).toContain("request_start_uncertain");
    expect(await readFile(join(directory, name), "utf8")).toBe(original);
    expect(
      (await readdir(join(home, "request-routes"))).filter((file) =>
        file.endsWith(".json"),
      ),
    ).toHaveLength(1);
  },
);

test.each(["intent.json", "identity.json", "complete.json"])(
  "identity directory fsync failure after %s withholds replay until durability can be verified",
  async (boundary) => {
    const preload = join(dir, "fsync-fault.cjs");
    await writeFile(
      preload,
      `
    if (process.argv.some((arg) => arg === "host-info" || arg === "_inspect-host-v1")) {
      const fs = require("node:fs/promises");
      const { existsSync } = require("node:fs");
      const open = fs.open;
      fs.open = async (path, ...args) => {
        const handle = await open(path, ...args);
        if (typeof path === "string" && path.endsWith("receiver-identity")) {
          const sync = handle.sync.bind(handle);
          handle.sync = () => existsSync(path + "/" + process.env.FIXTURE_SYNC_BOUNDARY)
            ? Promise.reject(Object.assign(new Error("fixture fsync failure"), { code: "EIO" }))
            : sync();
        }
        return handle;
      };
      require("node:module").syncBuiltinESMExports();
    }
  `,
    );
    const env = {
      NODE_OPTIONS: `--require "${preload}"`,
      FIXTURE_SYNC_BOUNDARY: boundary,
    };
    const request = [
      "dispatch",
      "fixture",
      "--host",
      "a",
      "--detach",
      "--request-id",
      "sync",
      "--prompt",
      "once",
    ];
    expect(await run(request, false, env)).toContain(
      "receiver_home_unverified",
    );
    const withoutReplay = JSON.parse(
      await run(["hosts", "check", "a", "--json"], true, env),
    );
    expect(withoutReplay.features).toEqual(
      boundary === "complete.json" ? [] : ["repositories-recover"],
    );
    expect(withoutReplay.receiverHomeId).toBeUndefined();
    await expect(stat(join(dir, "pi5", "sessions"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    const candidate = JSON.parse(
      await readFile(
        join(dir, "pi5", "receiver-identity", "intent.json"),
        "utf8",
      ),
    );
    const [first, second] = await Promise.all([
      call(...request),
      call(...request),
    ]);
    expect(second).toEqual(first);
    expect((await call("hosts", "check", "a", "--json")).receiverHomeId).toBe(
      candidate,
    );
    await call(
      "sessions",
      "wait",
      "--host",
      "a",
      first.sessionId,
      "--timeout-ms",
      "10000",
    );
  },
);

test("URL checkout recovery uses the winning base after the upstream ref moves", async () => {
  await git(dir, "init", "-b", "main", "source");
  const source = join(dir, "source");
  const commit = (text: string) =>
    git(
      source,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "--allow-empty",
      "--no-gpg-sign",
      "-qm",
      text,
    );
  await commit("initial");
  const base = await git(source, "rev-parse", "HEAD");
  const preload = join(dir, "remote-checkout-crash.cjs");
  await writeFile(
    preload,
    `
    if (process.argv.includes("_dispatch-worker")) {
      const fs = require("node:fs/promises");
      const { dirname } = require("node:path");
      const { link, open } = fs;
      fs.link = async (from, to) => {
        await link(from, to);
        if (to.includes("/sessions/request-")) {
          const directory = await open(dirname(to), "r");
          await directory.sync();
          await directory.close();
          process.exit(88);
        }
      };
      require("node:module").syncBuiltinESMExports();
    }
  `,
  );
  const request = [
    "dispatch",
    "fixture",
    "--host",
    "a",
    "--detach",
    "--repo",
    source,
    "--ref",
    "main",
    "--request-id",
    "checkout-crash",
    "--model",
    "unavailable",
    "--prompt",
    "once",
  ];
  expect(
    await run(request, false, { NODE_OPTIONS: `--require "${preload}"` }),
  ).toContain("Dispatch IPC channel closed");
  const sessions = join(dir, "pi5", "sessions");
  const [name] = await readdir(sessions);
  const { session } = JSON.parse(await readFile(join(sessions, name), "utf8"));
  expect(session.worktree.base).toBe(base);
  await expect(stat(session.worktree.path)).rejects.toMatchObject({
    code: "ENOENT",
  });
  await commit("advanced");
  const [first, second] = await Promise.all([
    call(...request),
    call(...request),
  ]);
  expect(second).toEqual(first);
  expect(first).toMatchObject({ sessionId: session.id, worktree: { base } });
  expect(await git(first.worktree.path, "rev-parse", "HEAD")).toBe(base);
  const waited = await call(
    "sessions",
    "wait",
    "--host",
    "a",
    "--request-id",
    "checkout-crash",
    "--timeout-ms",
    "10000",
  );
  expect(waited.sessions).toMatchObject([
    {
      id: first.sessionId,
      status: "failed",
      failure: { code: "model_unavailable" },
    },
  ]);
});

const groupAutoError =
  "Group dispatch does not support --host auto. Use --host NAME for the whole group, or dispatch each job separately with a positional target and --host auto.";
const groupDispatch = ["dispatch", "--detach", "--prompt", "x"];
const groupTargets = ["--target", "fixture", "--target=fixture"];

test.each([
  ["named with separate flags", ["--group", "pair", "--host", "auto"]],
  [
    "unnamed with inline flags and a wait",
    ["--host=auto", "--host-wait-ms=1500"],
  ],
] as const)(
  "automatic group dispatch rejects %s before placement",
  async (_, flags) => {
    await eligibleReceiver();
    const args = [
      ...groupDispatch,
      ...groupTargets,
      "--host-label",
      "build",
      ...flags,
    ];
    const { out, err, code } = await invoke(args);
    const text = { out, err, code };
    expect(text).toEqual({
      code: 1,
      out: "",
      err: `taube: ${groupAutoError}\n`,
    });
    const { out: structuredOut, code: structuredCode } = await invoke([
      ...args,
      "--output=json",
    ]);
    const structured = { out: structuredOut, code: structuredCode };
    expect(structured.code).toBe(1);
    expect(JSON.parse(structured.out)).toEqual({
      sessionId: null,
      promptDelivered: false,
      resultFile: null,
      resultFileSource: null,
      reportedModelSource: "unavailable",
      status: "failed",
      exitCode: 1,
      error: groupAutoError,
      errorCode: "group_auto_unsupported",
      text: "",
    });
    expect(await readdir(dir)).not.toContain("calls");
    expect(await readdir(home)).toEqual(["config.json"]);
  },
);

test.each([
  [["--target", "fixture"], "Provide at least two --target specifications."],
  [
    ["--target", "fixture,bad=x", "--target", "fixture"],
    "Invalid or duplicate --target field: bad=x.",
  ],
  [[...groupTargets, "--group", "bad/name"], "Invalid --group name."],
] as const)(
  "automatic group dispatch preserves syntax validation for %j",
  async (flags, error) => {
    expect(
      await run([...groupDispatch, "--host=auto", ...flags], false),
    ).toContain(error);
    expect(await readdir(dir)).not.toContain("calls");
  },
);

test("remote groups use a named host and positional dispatches can use automatic placement", async () => {
  await eligibleReceiver();
  const single = await dispatch("--host=auto", "--host-label=build");
  expect(single).toMatchObject({ host: "a", status: "completed" });
  const group = await call(
    ...groupDispatch,
    ...groupTargets,
    "--group",
    "pair",
    "--host",
    "a",
  );
  expect(group).toMatchObject({ group: "pair", status: "registered" });
  const { sessions } = await call(
    "sessions",
    "wait",
    "--group",
    "pair",
    "--host",
    "a",
  );
  expect(sessions).toHaveLength(2);
  for (const session of sessions)
    expect(session).toMatchObject({ host: "a", status: "completed" });
});
test("host config validates atomic edits and labels", async () => {
  const cfg = (...a: string[]) => call("config", ...a, "--output", "json");
  await cfg("add", "hosts.a.labels", "large");
  expect((await cfg("get", "hosts.a.labels")).value).toContain("large");
  await cfg("remove", "hosts.a.labels", "large");
  for (const [key, value] of [
    ["hosts.auto", '{"ssh":"x"}'],
    ["hosts.local", '{"ssh":"x"}'],
    ["hosts.-a", '{"ssh":"x"}'],
    ["hosts.empty", "{}"],
    ["hosts.a.command", "[]"],
    ["hosts.a.bad", "0"],
  ]) {
    const e = JSON.parse(
      await run(["config", "set", key, value, "--output", "json"], false),
    );
    expect(e.error.code).toBe("invalid_config");
    expect(e.error.path).toStartWith(key);
  }
});
test("hosts connect opens, reuses and closes an interactive master connection", async () => {
  const log = async () =>
    (await readFile(join(dir, "calls"), "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as string[]);
  const master = () => readFile(join(dir, "master-pi5"), "utf8");
  expect(await call("hosts", "connect", "a", "--no-check", "--json")).toEqual({
    host: "a",
    status: "connected",
    persist: "8h",
    check: null,
  });
  const open = (await log()).find((args) => args.includes("-f")) ?? [];
  expect(open).not.toContain("BatchMode=yes");
  for (const option of [
    "BatchMode=no",
    "ControlMaster=yes",
    "ControlPersist=8h",
    "ServerAliveInterval=30",
    "ServerAliveCountMax=3",
  ])
    expect(open).toContain(option);
  expect(
    (await call("hosts", "connect", "a", "--no-check", "--json")).status,
  ).toBe("already_connected");
  expect(open.find((o) => o.startsWith("ControlPath="))).toBe(
    (await log()).at(-1)?.find((o) => o.startsWith("ControlPath=")),
  );
  expect((await call("hosts", "disconnect", "a", "--json")).status).toBe(
    "disconnected",
  );
  expect((await log()).at(-1)).toContain("stop");
  expect((await call("hosts", "disconnect", "a", "--json")).status).toBe(
    "not_connected",
  );
  expect(
    await run(["hosts", "connect", "a", "--no-check", "--persist", "30m"]),
  ).toContain("idle for 30m");
  expect(await master()).toContain("ControlPersist=30m");
  expect(
    (await call("hosts", "disconnect", "a", "--force", "--json")).status,
  ).toBe("disconnected");
  expect((await log()).at(-1)).toContain("exit");
  expect(
    await run(["hosts", "connect", "a", "--no-check", "--persist", "forever"]),
  ).toContain("until it closes");
  expect(await master()).toContain("ControlPersist=yes");
  await call("hosts", "disconnect", "a", "--json");
  // A batch probe creates a separate transient master.
  await call("hosts", "--json");
  expect(
    (await call("hosts", "connect", "a", "--no-check", "--json")).status,
  ).toBe("connected");
  expect((await log()).at(-2)).toContain("-f");
  expect(await master()).toContain("ControlPersist=8h");
  for (const bad of ["soon", "0", "0s"])
    expect(
      await run(
        ["hosts", "connect", "a", "--no-check", "--persist", bad],
        false,
      ),
    ).toContain("--persist");
  expect(await run(["hosts", "connect", "nope"], false)).toContain(
    "Unknown host nope",
  );
});
test("a failed disconnect retains the explicit master for a later forced disconnect", async () => {
  await call("hosts", "connect", "a", "--persist", "forever", "--json");
  const failure = join(dir, "fail-disconnect-pi5");
  await writeFile(failure, "");
  const args = ["hosts", "disconnect", "a", "--json"];
  expect((await call(...args)).status).toBe("not_connected");
  expect((await call("hosts", "connect", "a", "--json")).status).toBe(
    "already_connected",
  );
  await rm(failure);
  expect((await call(...args, "--force")).status).toBe("disconnected");
  const calls = (await readFile(join(dir, "calls"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[]);
  const checks = calls.filter(
    (entry) =>
      entry.includes("-N") ||
      (entry.includes("-O") &&
        ["stop", "exit"].some((op) => entry.includes(op))),
  );
  expect(checks).toHaveLength(3);
  const socketOptions = checks.map((entry) =>
    entry.find((arg) => arg.startsWith("ControlPath=")),
  );
  expect(new Set(socketOptions).size).toBe(1);
});

test("reconnecting replaces a dead explicit binding and removes its stale socket", async () => {
  const args = ["hosts", "connect", "a", "--json"];
  await call(...args);
  const socketDir = join(home, "ssh");
  const markerName = (await readdir(socketDir)).find((name) =>
    name.endsWith(".connected"),
  );
  if (!markerName) throw new Error("Missing connected marker");
  const marker = join(socketDir, markerName);
  const dead = JSON.parse(await readFile(marker, "utf8")).socketName;
  await rm(join(dir, "master-pi5"));
  expect((await call(...args)).status).toBe("connected");
  expect(JSON.parse(await readFile(marker, "utf8")).socketName).not.toBe(dead);
  expect(await readdir(socketDir)).not.toContain(dead);
});

test("shared SSH channel refusal stops relays and dispatch after one SSH request", async () => {
  await call("hosts", "connect", "a", "--json");
  const marker = join(dir, "refuse-channel-pi5");
  await writeFile(marker, "");
  const output = await run(["sessions", "list", "--host", "a"], false);
  expect(output).toContain("ssh_channel_refused");
  expect(output).toContain("batch waits");
  const { hosts } = await call("hosts", "--json");
  expect(hosts.find((h: { name: string }) => h.name === "a")).toMatchObject({
    errorCode: "ssh_channel_refused",
    fix: { command: null },
  });
  const dispatch = await invoke([
    "dispatch",
    "fixture",
    "--host",
    "a",
    "--prompt",
    "overflow",
    "--output",
    "json",
  ]);
  expect(dispatch.code).toBe(1);
  expect(dispatch.out.trim().split("\n")).toHaveLength(1);
  expect(JSON.parse(dispatch.out)).toMatchObject({
    sessionId: null,
    status: "failed",
    errorCode: "ssh_channel_refused",
    fix: { message: expect.stringContaining("batch waits"), command: null },
  });
  const placement = await run(
    [
      "dispatch",
      "fixture",
      "--host",
      "auto",
      "--host-label",
      "build",
      "--prompt",
      "overflow",
    ],
    false,
  );
  expect(placement).toContain("a: ssh_channel_refused");
  const calls = (await readFile(join(dir, "calls"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[]);
  const commands = calls.filter((args) => args.at(-2) === "pi5");
  expect(commands).toHaveLength(4);
  for (const args of commands) expect(args).toContain("ProxyCommand=false");
  expect(commands.some((args) => args.at(-1)?.includes("'dispatch'"))).toBe(
    false,
  );
  await writeFile(marker, "dispatch");
  const refusedDispatch = await run(
    ["dispatch", "fixture", "--host", "a", "--prompt", "overflow"],
    false,
  );
  expect(refusedDispatch).toContain("ssh_channel_refused");
  const attempts = (await readFile(join(dir, "calls"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[])
    .filter((args) => args.at(-1)?.includes("'dispatch'"));
  expect(attempts).toHaveLength(1);
  expect(attempts[0]).toContain("ProxyCommand=false");
  await rm(marker);
  expect(
    await run(["dispatch", "fixture", "--host", "a", "--prompt", "recovered"]),
  ).toBe("test-acp: recovered");
});

test("a refused replay-bound SSH channel submits no alternate dispatch", async () => {
  await call("hosts", "connect", "a", "--json");
  await writeFile(join(dir, "refuse-channel-pi5"), "dispatch");
  const output = await run(
    [
      "dispatch",
      "fixture",
      "--host",
      "a",
      "--detach",
      "--request-id",
      "refused-replay",
      "--prompt",
      "once",
    ],
    false,
  );
  expect(output).toContain("ssh_channel_refused");
  const attempts = (await readFile(join(dir, "calls"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[])
    .filter((args) => /'(?:_replay-)?dispatch'/.test(args.at(-1) ?? ""));
  expect(attempts).toHaveLength(1);
  expect(attempts[0]).toContain("ProxyCommand=false");
  await expect(stat(join(dir, "pi5", "sessions"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

test("dispatch keeps its binding when the master changes after preflight", async () => {
  await call("hosts", "connect", "a", "--json");
  const socketDir = join(home, "ssh");
  const markerName = (await readdir(socketDir)).find((name) =>
    name.endsWith(".connected"),
  );
  if (!markerName) throw new Error("Missing connected marker");
  const replaceBinding = `require("fs").writeFileSync(${JSON.stringify(join(socketDir, markerName))},
    JSON.stringify("0123456789abcdef0123"))`;
  await localConfig({
    a: {
      ssh: "pi5",
      command: [
        "sh",
        "-c",
        `node -e '${replaceBinding}' && exec "$@"`,
        "receiver",
        ...command,
      ],
    },
  });
  const output = await run(
    ["dispatch", "fixture", "--host", "a", "--prompt", "once"],
    false,
  );
  expect(output).toContain("connection_lost");
  expect(await readFile(join(dir, "calls"), "utf8")).not.toContain(
    "'dispatch'",
  );
});

test("a lost explicit master cannot fall through to a fresh connection", async () => {
  await call("hosts", "connect", "a", "--json");
  await rm(join(dir, "master-pi5"));
  const output = await run(["sessions", "list", "--host", "a"], false);
  expect(output).toContain("connection_lost");
  const calls = await readFile(join(dir, "calls"), "utf8");
  expect(calls).not.toContain("'sessions'");
  const failure = await dispatchFailure("a");
  expect(failure).toMatchObject({ errorCode: "connection_lost", fix: null });
  expect(await readFile(join(dir, "calls"), "utf8")).not.toContain(
    "'dispatch'",
  );
});

test("an ambiguous SSH exit leaves the remote outcome open without retry", async () => {
  const started = join(dir, "pi5", "started");
  await localConfig({
    a: {
      ssh: "pi5",
      command: ["sh", "-c", `printf 'start\\n' >> "${started}"; exit 255`],
    },
  });
  await call("hosts", "connect", "a", "--json");
  const output = await run(["sessions", "list", "--host", "a"], false);
  expect(output).toContain("unreachable: ssh exited 255");
  expect(output).not.toContain("ssh_channel_refused");
  expect(await readFile(started, "utf8")).toBe("start\n");
});
test("parallel probes, protocol, authentication, cache, deadlines and private control sockets", async () => {
  await localConfig(
    Object.fromEntries(
      ["pi5", "denied", "down", "old", "slow"].map((n) => [n, host(n)]),
    ),
  );
  const { hosts } = await call("hosts", "--json");
  expect(hosts[0].name).toBe("local");
  expect(hosts[1].status.adapters).toContainEqual({
    id: "fixture",
    available: true,
    availability: "installed",
    installedOnlyEligible: true,
    launcherSource: "user-config",
    authenticated: null,
  });
  expect(hosts[1].status.slots).toEqual({ limit: null, free: null, used: 0 });
  expect(hosts[2]).toMatchObject({
    reachable: false,
    error: "auth_required",
    errorCode: "auth_required",
    fix: { argv: ["taube", "hosts", "connect", "denied"], runOn: "local" },
    status: null,
  });
  expect(hosts[3].error).toContain("connection refused");
  expect(hosts[3].errorCode).toBe("unreachable");
  expect(hosts[4].compatible).toBe(false);
  expect(hosts[5].error).toContain("timeout");
  expect(hosts[5].errorCode).toBe("timeout");
  expect(await run(["hosts"])).toContain("run: taube hosts connect denied");
  const calls = (await readFile(join(dir, "calls"), "utf8"))
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as string[]);
  expect(calls).toHaveLength(5);
  expect(calls[0]).toContain("BatchMode=yes");
  expect(calls[0]).toContain("ConnectTimeout=3");
  expect(calls[0]).toContain("ControlMaster=auto");
  expect(
    new Set(calls.map((c) => c.find((o) => o.startsWith("ControlPath=")))).size,
  ).toBe(5);
  expect((await stat(join(home, "ssh"))).mode & 0o777).toBe(0o700);
  expect(
    await run(
      ["dispatch", "fixture", "--host", "denied", "--prompt", "x"],
      false,
    ),
  ).toContain("auth_required");
  const failure = await run(
    [
      "dispatch",
      "fixture",
      "--host",
      "denied",
      "--output",
      "json",
      "--prompt",
      "x",
    ],
    false,
  );
  expect(failure).toContain('"errorCode":"auth_required"');
  expect(failure).not.toContain('"failure":');
  home = useHome(join(dir, "x".repeat(110)));
  await mkdir(home);
  await localConfig({ a: host("pi5") });
  expect(
    (await call("surfaces", "--host", "a")).targets.some(
      (t: { id: string }) => t.id === "fixture",
    ),
  ).toBe(true);
  expect(await readFile(join(dir, "calls"), "utf8")).toContain(
    "ControlMaster=no",
  );
});

test("automatic placement names the fix command of a rejected host", async () => {
  await localConfig({ denied: host("denied") });
  const output = await run(
    ["dispatch", "fixture", "--host", "auto", "--prompt", "x"],
    false,
  );
  expect(output).toContain("No eligible host");
  expect(output).toContain(
    "denied: auth_required (run: taube hosts connect denied)",
  );
});

async function dispatchFailure(
  host: string,
  target = "fixture",
  extra: string[] = [],
) {
  const { out, err, code } = await invoke([
    "dispatch",
    target,
    "--host",
    host,
    "--output",
    "json",
    "--prompt",
    "x",
    ...extra,
  ]);
  expect(code, `${host}: ${err}`).toBe(1);
  expect(err).toContain("taube:");
  expect(out.trim().split("\n"), host).toHaveLength(1);
  const failure = JSON.parse(out);
  expect(failure).toMatchObject({ sessionId: null, status: "failed" });
  return failure;
}

test("host probes classify launcher, protocol and SSH failures", async () => {
  const launcher = async (name: string, script?: string, mode = 0o755) => {
    const path = join(dir, `launcher-${name}`);
    await mkdir(path);
    if (script)
      await writeFile(join(path, "taube"), `#!/bin/sh\n${script}\n`, { mode });
    return { ssh: `launcher-${name}` };
  };
  await localConfig({
    missing: await launcher("missing"),
    wrapper: {
      ...(await launcher("wrapper", "exit 127")),
      command: ["./taube"],
    },
    wrapper126: {
      ...(await launcher("wrapper126", "exit 126")),
      command: ["./taube"],
    },
    explicit: { ...(await launcher("explicit")), command: ["taube"] },
    internal: await launcher(
      "internal",
      "echo 'taube: command not found' >&2; exit 127",
    ),
    nonexec: await launcher("nonexec", "exit 0", 0o644),
    startup: await launcher("startup", "echo 'Node.js is too old' >&2; exit 1"),
    legacy: await launcher(
      "legacy",
      `
      if [ "$1" = "--version" ]; then echo 0.1.0; exit 0; fi
      echo 'taube: Expected command. See taube --help' >&2; exit 1
    `,
    ),
    banner: await launcher(
      "banner",
      `echo welcome; echo '{"protocolVersion":1}'`,
    ),
    malformed: host("malformed"),
    badLimit: {
      ...(await launcher(
        "bad-limit",
        `echo '{"protocolVersion":1,"status":{"slots":{"limit":"2","free":2,"used":0},"targetSlots":{},"targetPools":{},"adapters":[]}}'`,
      )),
      maxSessions: 2,
    },
    unknown: host("unknown"),
    changed: host("changed"),
    unverified: host("unverified"),
    slow: host("slow"),
  });
  const expected = {
    missing: "taube_failed",
    explicit: "remote_command_failed",
    wrapper126: "remote_command_failed",
    wrapper: "remote_command_failed",
    internal: "taube_failed",
    nonexec: "taube_failed",
    startup: "taube_failed",
    legacy: "incompatible_protocol",
    banner: "invalid_host_info",
    malformed: "invalid_host_info",
    badLimit: "invalid_host_info",
    unknown: "host_key_unknown",
    changed: "host_key_changed",
    unverified: "host_key_verification_failed",
    slow: "timeout",
  };
  const { hosts } = await call("hosts", "--json");
  const byName = Object.fromEntries(
    hosts.map((h: { name: string }) => [h.name, h]),
  );
  const destinations = (await readFile(join(dir, "calls"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => (JSON.parse(line) as string[]).at(-2));
  for (const name of ["launcher-missing", "unknown", "changed", "unverified"])
    expect(
      destinations.filter((destination) => destination === name),
    ).toHaveLength(1);
  for (const [name, code] of Object.entries(expected)) {
    expect(byName[name].errorCode, `${name}: ${byName[name].error}`).toBe(code);
    if (name !== "unknown") expect(byName[name].fix).toBeNull();
  }
  expect(byName.legacy).toMatchObject({
    taubeVersion: "0.1.0",
    error: null,
    fix: null,
  });
  expect(byName.unknown).toMatchObject({
    error: "host_key_unknown",
    fix: { argv: ["taube", "hosts", "connect", "unknown"], runOn: "local" },
  });
  expect(byName.changed.error).toBe("host_key_unknown");
  const output = await run(["hosts"]);
  expect(output).toContain("Use a compatible Taube receiver on legacy.");
  expect(output).toContain(
    "invalid_host_info: Check the receiver's host-info output",
  );
  expect(byName.malformed.error).toBe("Invalid host info status");
  expect(byName.badLimit.error).toBe("Invalid host info status");
  expect(output).toContain("verify the host fingerprint independently");
  expect(output).toContain("hosts.wrapper.command");
  await Promise.all(
    Object.entries(expected).map(async ([name, code]) => {
      expect((await dispatchFailure(name)).errorCode).toBe(code);
    }),
  );
});

test("confirmed launcher absence and reserved host errors use synthetic evidence", () => {
  const name = "receiver";
  const evidence = {
    code: 127,
    stderr: "taube: command not found",
    timedOut: false,
  };
  const error = "unreachable: taube: command not found";
  expect(probeErrorCode({ ssh: name }, evidence)).toBe("taube_failed");
  const code = probeErrorCode(
    { ssh: name },
    { ...evidence, defaultLauncher: "absent" },
  );
  expect(code).toBe("taube_missing");
  expect(
    probeErrorCode(
      { ssh: name, command: ["taube"] },
      { ...evidence, defaultLauncher: "absent" },
    ),
  ).toBe("remote_command_failed");
  const result = hostFailure(name, code, error);
  // Confirmed absence is the one failure that offers local setup.
  expect(result).toMatchObject({
    error,
    errorCode: "taube_missing",
    fix: {
      argv: ["taube", "hosts", "check", "receiver", "--install"],
      runOn: "local",
    },
  });
  expect(hostDiagnostic({ name, ...result })).toBe(
    "Taube was not found on receiver. Install it from an explicit check, or configure hosts.receiver.command.",
  );
  expect(hostFailure(name, "remote_command_failed", error).fix).toBeNull();
  for (const reserved of [
    "connection_lost",
    "admission_unsupported",
  ] as const) {
    expect(hostFailure(name, reserved, error)).toMatchObject({
      errorCode: reserved,
      fix: null,
    });
  }
  const local = hostFailure("local", "preflight_failed", "inspection failed");
  expect(hostDiagnostic({ name: "local", ...local })).toContain(
    "preflight_failed: Check the local Taube configuration",
  );
});

test("the troubleshooting table quotes the host lines that the CLI prints", async () => {
  const guide = await Bun.file(
    join(root, "plugins/taube/skills/taube-docs/references/troubleshooting.md"),
  ).text();
  for (const [errorCode, error] of [
    ["auth_required", "auth_required"],
    ["host_key_unknown", "host_key_unknown"],
    ["host_key_changed", "host_key_unknown"],
    ["host_key_verification_failed", "host_key_unknown"],
    ["incompatible_protocol", null],
    ["max_sessions_mismatch", null],
  ] as const) {
    const failure = hostFailure("NAME", errorCode, error ?? "");
    const host = { name: "NAME", ...failure, errorCode, error };
    const line = `${hostDiagnostic(host)}${host.fix && "argv" in host.fix ? fixHint(host.fix, "NAME") : ""}`;
    expect(guide, errorCode).toContain(`\`${line}\``);
  }
});

test("remote dispatch serializes configuration, argument and fallback preflight codes once", async () => {
  expect((await dispatchFailure("unknown")).errorCode).toBe("unknown_host");
  expect((await dispatchFailure("")).errorCode).toBe("invalid_arguments");
  for (const args of [["--repo", "X"], ["--ref", "main"], ["--repo="]]) {
    const failure = await dispatchFailure("local", "fixture", args);
    expect(failure.errorCode).toBe("invalid_arguments");
    expect(failure.error).toContain("Use --repo URL and --ref REF together");
  }
  expect(
    (await dispatchFailure("a", "fixture", ["--prompt-file", "prompt.txt"]))
      .errorCode,
  ).toBe("invalid_arguments");
  expect(
    (await dispatchFailure("a", "fixture", ["--permission-mode", "caller"]))
      .errorCode,
  ).toBe("invalid_arguments");
  expect(
    (
      await dispatchFailure("auto", "fixture", [
        "--host-label",
        "never-matches",
      ])
    ).errorCode,
  ).toBe("preflight_failed");
  const { out, code } = await invoke([
    "dispatch",
    "fixture",
    "--host",
    "a",
    "--output",
    "json",
    "--prompt-file",
    "no-such-prompt",
  ]);
  expect(code).toBe(1);
  expect(out.trim().split("\n")).toHaveLength(1);
  expect(JSON.parse(out)).toMatchObject({
    errorCode: "preflight_failed",
    sessionId: null,
    status: "failed",
  });
  await writeFile(join(home, "config.json"), "{");
  expect((await dispatchFailure("a")).errorCode).toBe("invalid_config");
});

test("dispatch reports an unknown target or invalid local arguments once", async () => {
  const failure = await dispatchFailure("a", "not-a-known-target");
  expect(failure.errorCode).toBe("target_unknown");
  expect(failure.error).toContain("Unknown target not-a-known-target");

  await localConfig(
    { a: host("pi5") },
    { agents: { fixture: { argv: adapter } } },
  );
  const local = await dispatchFailure("local", "fixture", [
    "--prompt-file",
    "also-a-prompt",
  ]);
  expect(local.errorCode).toBe("invalid_arguments");
  expect(local.error).toContain("--prompt-file");
});

test("an unavailable adapter has a host-side fix and leaves other targets usable", async () => {
  await localConfig({
    partial: host("partial"),
    legacy: host("partial-legacy"),
  });
  const { hosts } = await call("hosts", "--json");
  expect(hosts[1]).toMatchObject({
    errorCode: null,
    fix: null,
    status: {
      adapters: [
        {
          id: "codex",
          available: true,
          availability: "installed",
          launcherSource: "path",
          installedOnlyEligible: true,
        },
        {
          id: "claude",
          available: false,
          availability: "install-required",
          launcherSource: "unavailable",
          installedOnlyEligible: false,
          errorCode: "adapter_missing",
          fix: { argv: ["taube", "install", "claude", "npx"], runOn: "host" },
        },
        {
          id: "pi-acp",
          available: false,
          errorCode: "adapter_missing",
          fix: null,
        },
      ],
    },
  });
  expect(hosts[1].status.adapters[0].errorCode).toBeUndefined();
  expect(hosts[2]).toMatchObject({ errorCode: null, fix: null });
  expect(hosts[2].status.adapters).toEqual([
    { id: "codex", available: true, authenticated: true },
    { id: "claude", available: false, authenticated: null },
  ]);
  expect((await call("hosts", "--json")).hosts).toEqual(hosts);
  expect(
    await call(
      "dispatch",
      "claude",
      "--host",
      "legacy",
      "--output",
      "json",
      "--prompt",
      "x",
    ),
  ).toMatchObject({
    host: "legacy",
    status: "completed",
  });
  expect((await dispatchFailure("partial", "claude")).errorCode).toBe(
    "adapter_missing",
  );
  expect(
    (
      await dispatchFailure("partial", "claude", [
        "--detach",
        "--request-id",
        "named-missing-adapter",
      ])
    ).errorCode,
  ).toBe("adapter_missing");
  expect(await run(["hosts"])).toContain("taube install claude npx");
  expect(
    await call(
      "dispatch",
      "codex",
      "--host",
      "partial",
      "--output",
      "json",
      "--prompt",
      "x",
    ),
  ).toMatchObject({
    host: "partial",
    status: "completed",
  });
});

const dispatch = (...args: string[]) =>
  call(
    "dispatch",
    "fixture",
    "--host",
    "a",
    "--prompt",
    "a '$HOME'\nb",
    "--output",
    "json",
    ...args,
  );
test("SSH relays answers, authoritative sessions, turn events and invoking defaults", async () => {
  await receiver("pi5", {
    defaults: { permissionMode: "caller" },
    maxSessions: 2,
  });
  await localConfig({ a: host("pi5") }, { defaults: { interruptNote: false } });
  const result = await dispatch();
  expect(result).toMatchObject({
    host: "a",
    text: "test-acp: a '$HOME'\nb",
    dispatchDefaults: {
      values: { interruptNote: false, permissionMode: "deny" },
    },
  });
  const id = result.sessionId;
  const sessions = (...a: string[]) =>
    call("sessions", ...a, "--host", "a", "--all");
  expect((await sessions("list")).sessions[0]).toMatchObject({ id, host: "a" });
  expect((await sessions("wait", id)).sessions[0].host).toBe("a");
  expect((await sessions("watch", "--id", id, "--once")).session.host).toBe(
    "a",
  );
  const lines = await run([
    "sessions",
    "turns",
    id,
    "--host",
    "a",
    "--all",
    "--watch",
    "--deltas",
  ]);
  for (const line of lines.trim().split("\n"))
    expect(JSON.parse(line).host).toBe("a");
  await cp(join(dir, "pi5"), join(dir, "copy"), { recursive: true });
  await localConfig({ a: host("pi5"), b: host("copy") });
  expect(
    (await call("sessions", "list", "--host", "b", "--all")).sessions[0],
  ).toMatchObject({ id, host: "b" });
  await localConfig({ a: { ...host("pi5"), maxSessions: 1 } });
  const { hosts } = await call("hosts", "--json");
  expect(hosts[1]).toMatchObject({
    error: null,
    errorCode: "max_sessions_mismatch",
    fix: null,
  });
  expect((await dispatchFailure("a")).errorCode).toBe("max_sessions_mismatch");
  expect(await run(["dispatch", "fixture", "--host", "a"], false)).toContain(
    "maxSessions mismatch",
  );
  await localConfig(
    { a: host("pi5") },
    { defaults: { permissionMode: "caller" } },
  );
  expect(await run(["dispatch", "fixture", "--host", "a"], false)).toContain(
    "requires --permission-mode deny",
  );
});
test("SSH stores the sender origin for foreground, detached, group and follow-up runs", async () => {
  await receiver("pi5", {
    agents: {
      fixture: {
        argv: ["node", join(root, "fixtures/resume-agent.ts"), "unique"],
      },
    },
  });
  const origin = { hostname: hostname().split(".")[0] };
  const initial = await dispatch();
  const args = ["sessions", "list", "--host", "a"];
  const hint =
    "1 sessions of other callers; taube sessions list --all shows them.";
  const scoped = await invoke([
    ...args,
    "--dispatcher",
    "other",
    "--output",
    "json",
  ]);
  expect(scoped.code).toBe(0);
  expect(JSON.parse(scoped.out)).toEqual({
    sessions: [],
    outOfScope: { sessions: 1, remote: 1 },
  });
  expect(scoped.err.trim()).toBe(hint);
  const zero = await invoke([
    ...args,
    "--dispatcher",
    "other",
    "--status",
    "failed",
    "--output",
    "json",
  ]);
  expect(zero).toMatchObject({ code: 0, err: "" });
  expect(JSON.parse(zero.out)).toEqual({
    sessions: [],
    outOfScope: { sessions: 0, remote: 0 },
  });
  const scopeText = await run([
    ...args,
    "--dispatcher",
    "other",
    "--output",
    "text",
  ]);
  expect(scopeText).toContain(hint);
  expect(scopeText).not.toContain(initial.sessionId);

  const preload = encodeURIComponent(
    'import os from "node:os"; import { syncBuiltinESMExports } from "node:module"; ' +
      'os.hostname = () => "another-machine.example.org"; syncBuiltinESMExports();',
  );
  const continued = await invoke(
    [
      "dispatch",
      "--session",
      initial.sessionId,
      "--host",
      "a",
      "--prompt",
      "next",
      "--output",
      "json",
    ],
    {},
    [command[0], "--import", `data:text/javascript,${preload}`, command[1]],
  );
  expect(continued.code, continued.err + continued.out).toBe(0);
  const followUp = JSON.parse(continued.out);
  const detached = await dispatch("--detach", "--dispatcher", "different");
  const group = await call(
    "dispatch",
    "--host",
    "a",
    "--detach",
    "--group",
    "origins",
    "--target",
    "fixture",
    "--target",
    "fixture",
    "--prompt",
    "group prompt",
  );
  const groupIds = group.participants.map(
    (p: { sessionId: string }) => p.sessionId,
  );
  const ids = [detached.sessionId, ...groupIds];
  await call("sessions", "wait", ...ids, "--host", "a", "--all");
  const { sessions } = await call(...args, "--all");
  expect(sessions).toHaveLength(5);
  for (const id of [initial.sessionId, ...ids])
    expect(sessions.find((s: { id: string }) => s.id === id)?.origin).toEqual(
      origin,
    );
  expect(
    sessions.find((s: { id: string }) => s.id === followUp.sessionId),
  ).toMatchObject({
    resumedFromSessionId: initial.sessionId,
    origin: { hostname: "another-machine" },
  });
  const watch = [
    "sessions",
    "watch",
    "--id",
    initial.sessionId,
    "--once",
    "--host",
    "a",
  ];
  expect((await call(...watch)).session.origin).toEqual(origin);
  expect(await run([...watch, "--output", "text"])).toContain(origin.hostname);
  expect(await run([...args, "--output", "text"])).toContain(origin.hostname);
});

test("receiver accepts old requests and omits invalid origin fields", async () => {
  for (const origin of [
    undefined,
    null,
    {},
    { hostname: 12 },
    { hostname: "user@machine/path" },
    { hostname: "host\n" },
    { hostname: "x".repeat(65) },
  ]) {
    const { code, out, err } = await invoke(
      ["dispatch", "fixture", "--prompt", "once", "--output", "json"],
      {
        LOSOFT_TAUBE_HOME: join(dir, "pi5"),
        TAUBE_REMOTE_REQUEST: JSON.stringify({ defaults: {}, origin }),
      },
    );
    expect(code, err + out).toBe(0);
    expect(JSON.parse(out).text).toBe("test-acp: once");
  }
  const { sessions } = await call("sessions", "list", "--all", "--host", "a");
  expect(sessions).toHaveLength(7);
  for (const session of sessions) expect(session).not.toHaveProperty("origin");
});

test("auto placement on local has no origin", async () => {
  await receiver("local");
  await localConfig({}, { agents: { fixture: { argv: adapter } } });
  await json(join(home, "auth/fixture.json"), {
    authenticated: true,
    checkedAt: new Date().toISOString(),
  });
  const result = await call(
    "dispatch",
    "fixture",
    "--host",
    "auto",
    "--prompt",
    "local",
    "--output",
    "json",
  );
  const { sessions } = await call("sessions", "list");
  expect(sessions).toHaveLength(1);
  expect(sessions[0].id).toBe(result.sessionId);
  expect(sessions[0]).not.toHaveProperty("origin");
});

async function git(cwd: string, ...args: string[]) {
  const p = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  });
  expect(p.exitCode, p.stderr.toString()).toBe(0);
  return p.stdout.toString().trim();
}

test("concurrent SSH repository retries share the registered checkout", async () => {
  await git(dir, "init", "-b", "main", "source");
  const source = join(dir, "source");
  await git(
    source,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "--allow-empty",
    "--no-gpg-sign",
    "-qm",
    "Fixture",
  );
  const args = [
    "dispatch",
    "fixture",
    "--host",
    "a",
    "--detach",
    "--repo",
    source,
    "--ref",
    "main",
    "--request-id",
    "repo-retry",
    "--model",
    "unavailable",
    "--prompt",
    "one checkout",
  ];
  const [first, second] = await Promise.all([call(...args), call(...args)]);
  expect(second).toEqual(first);
  const waited = await call(
    "sessions",
    "wait",
    "--host",
    "a",
    "--request-id",
    "repo-retry",
    "--timeout-ms",
    "10000",
  );
  expect(waited.sessions).toMatchObject([
    {
      id: first.sessionId,
      status: "failed",
      failure: { code: "model_unavailable" },
    },
  ]);
  expect(
    await git(
      first.worktree.path,
      "branch",
      "--list",
      "taube/*",
      "--format=%(refname:short)",
    ),
  ).toBe(first.worktree.branch);
});

async function commit(cwd: string, message: string) {
  await git(
    cwd,
    "-c",
    "user.name=test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--allow-empty",
    "-m",
    message,
  );
  return git(cwd, "rev-parse", "HEAD");
}

async function pruneFixture() {
  await receiver("vm");
  await localConfig(
    { a: host("pi5"), b: host("vm") },
    { agents: { fixture: { argv: adapter } } },
  );
  await git(dir, "init", "-b", "main", "source");
  const source = join(dir, "source");
  await writeFile(join(source, "tracked.txt"), "base contents");
  await git(source, "add", "tracked.txt");
  await commit(source, "base");
  await git(dir, "clone", "--bare", "source", "origin.git");
  const origin = join(dir, "origin.git");
  const repoArgs = ["--repo", origin, "--ref", "main"];
  const { sessionId: id, worktree: tree } = await dispatch(
    ...repoArgs,
    "--dispatcher",
    "owner",
  );
  const bare = resolve(tree.path, "../..");
  const record = join(dir, "pi5", "sessions", `${id}.json`);
  const file = join(tree.path, "uncommitted.txt");
  const ref = `refs/heads/${tree.branch}`;
  return { id, tree, bare, record, file, ref, origin, source, repoArgs };
}

const pruneOnA = (...args: string[]) => [
  "sessions",
  "prune",
  "--host",
  "a",
  ...args,
];

const agePruneOnA = (...args: string[]) =>
  pruneOnA("--older-than", "30d", "--dispatcher", "owner", ...args);
const callAgePrune = async (...args: string[]) =>
  JSON.parse(await run(agePruneOnA(...args), true, sessionAgingEnv()));

test("remote age prune selects a clean session only past the finish-time threshold", async () => {
  const { id, tree, bare, record, ref, origin } = await pruneFixture();
  for (const age of [thirtyDaysMs - 1, thirtyDaysMs]) {
    await ageSessionRecord(record, age);
    expect(await callAgePrune()).toMatchObject({ selectedIds: [] });
    expect(await callAgePrune("--apply")).toMatchObject({ deletedCount: 0 });
    expect(await Bun.file(record).exists()).toBe(true);
    expect(await git(tree.path, "rev-parse", "HEAD")).toBe(tree.base);
  }
  await ageSessionRecord(record, thirtyDaysMs + 1);
  expect(await callAgePrune()).toMatchObject({
    selectedIds: [id],
    deletedCount: 0,
  });
  expect(await Bun.file(record).exists()).toBe(true);
  expect(await git(bare, "rev-parse", ref)).toBe(tree.base);
  expect(await readFile(join(tree.path, "tracked.txt"), "utf8")).toBe(
    "base contents",
  );
  expect(await callAgePrune("--apply")).toMatchObject({
    selectedIds: [id],
    deletedCount: 1,
  });
  await expect(stat(tree.path)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await Bun.file(record).exists()).toBe(false);
  expect(await git(bare, "for-each-ref", "--format=%(refname)", ref)).toBe("");
  expect(await git(bare, "rev-parse", "--is-bare-repository")).toBe("true");
  expect(await git(origin, "rev-parse", ref)).toBe(tree.base);
});

test.each([
  ["commits only", true, false, false],
  ["dirty only", false, true, false],
  ["commits and dirt", true, true, false],
  ["dirty detached HEAD", false, true, true],
  ["clean detached HEAD", false, false, true],
] as const)(
  "remote age prune preserves %s in preview and apply",
  async (_label, advanced, dirty, detached) => {
    const { id, tree, bare, record, file, ref, origin } = await pruneFixture();
    const tip = advanced ? await commit(tree.path, "unpublished") : tree.base;
    if (detached) await git(tree.path, "checkout", "--detach");
    if (dirty) await writeFile(file, "local edits");
    const stored = await ageSessionRecord(record, thirtyDaysMs + 1);

    for (const apply of [false, true]) {
      expect(await callAgePrune(...(apply ? ["--apply"] : []))).toMatchObject({
        mode: apply ? "applied" : "preview",
        selectedIds: [],
        deletedCount: 0,
        keptWorktrees: [
          {
            sessionId: id,
            path: tree.path,
            branch: tree.branch,
            reason: detached && !dirty ? "detached" : "commits",
          },
        ],
      });
      expect(await git(tree.path, "rev-parse", "HEAD")).toBe(tip);
      expect(await git(bare, "rev-parse", ref)).toBe(tip);
      expect(await git(origin, "rev-parse", ref)).toBe(tree.base);
      expect(await readFile(join(tree.path, "tracked.txt"), "utf8")).toBe(
        "base contents",
      );
      if (dirty) expect(await readFile(file, "utf8")).toBe("local edits");
      expect(JSON.parse(await readFile(record, "utf8"))).toEqual(stored);
    }
  },
);

test.each([
  ["at-base with preview", false, false, true],
  ["advanced with preview", true, false, true],
  ["at-base with direct apply", false, false, false],
  ["advanced with direct apply", true, false, false],
  ["at-base with discard", false, true, true],
  ["advanced with discard", true, true, true],
] as const)(
  "remote explicit prune removes dirty worktree %s",
  async (_label, advanced, discard, previewFirst) => {
    const { id, tree, bare, record, file, ref, origin } = await pruneFixture();
    const tip = advanced ? await commit(tree.path, "unpublished") : tree.base;
    const tracked = join(tree.path, "tracked.txt");
    const stored = await readFile(record, "utf8");
    const merged = advanced ? null : false;
    await writeFile(tracked, "tracked edits");
    await writeFile(file, "local edits");
    const args = pruneOnA(
      "--remove-worktree",
      id,
      "--dispatcher",
      "owner",
      ...(discard ? ["--discard-commits"] : []),
    );
    if (previewFirst) {
      const preview = await call(...args);
      expect(preview).toMatchObject({
        mode: "preview",
        changes: {
          commits: Number(advanced),
          uncommitted: 2,
          merged,
        },
      });
      if (discard)
        expect(preview.commits).toEqual(
          advanced ? [expect.stringContaining("unpublished")] : [],
        );
      expect(await readFile(file, "utf8")).toBe("local edits");
      expect(await readFile(tracked, "utf8")).toBe("tracked edits");
      expect(await git(bare, "rev-parse", ref)).toBe(tip);
      expect(await readFile(record, "utf8")).toBe(stored);
    }

    const applied = await call(...args, "--apply");
    expect(applied.mode).toBe("applied");
    await expect(stat(tree.path)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(tracked)).rejects.toMatchObject({ code: "ENOENT" });
    if (discard) {
      expect(applied.keptBranches).toBeUndefined();
      expect(await git(bare, "for-each-ref", "--format=%(refname)", ref)).toBe(
        "",
      );
    } else {
      expect(applied.keptBranches).toEqual([
        {
          sessionId: id,
          branch: tree.branch,
          reason: advanced ? "moved" : "at-base",
        },
      ]);
      expect(await git(bare, "rev-parse", ref)).toBe(tip);
    }
    expect(await git(bare, "rev-parse", "--is-bare-repository")).toBe("true");
    expect(await git(origin, "rev-parse", ref)).toBe(tree.base);
    expect(await readFile(record, "utf8")).toBe(stored);
  },
);

test("remote explicit prune protects unsaved detached commits and a branch checked out elsewhere", async () => {
  const { id, tree, bare, record, ref, origin } = await pruneFixture();
  const stored = await readFile(record, "utf8");
  await git(tree.path, "checkout", "--detach");
  const detached = await commit(tree.path, "unsaved detached");
  const args = pruneOnA("--remove-worktree", id, "--dispatcher", "owner");
  for (const flags of [[], ["--apply"]]) {
    expect(await run([...args, ...flags], false)).toContain(
      "pass --discard-commits",
    );
    expect(await git(tree.path, "rev-parse", "HEAD")).toBe(detached);
    expect(await git(bare, "rev-parse", ref)).toBe(tree.base);
  }
  const other = join(dir, "checked-out");
  await git(bare, "worktree", "add", other, tree.branch);
  expect(await call(...args, "--discard-commits")).toMatchObject({
    mode: "preview",
    commits: [expect.stringContaining("unsaved detached")],
  });
  expect(await git(tree.path, "rev-parse", "HEAD")).toBe(detached);
  expect(await call(...args, "--discard-commits", "--apply")).toMatchObject({
    mode: "applied",
    keptBranches: [
      { sessionId: id, branch: tree.branch, reason: "checked-out" },
    ],
  });
  await expect(stat(tree.path)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await git(bare, "for-each-ref", "--contains", detached)).toBe("");
  expect(await git(other, "symbolic-ref", "HEAD")).toBe(ref);
  expect(await git(other, "rev-parse", "HEAD")).toBe(tree.base);
  expect(await git(origin, "rev-parse", ref)).toBe(tree.base);
  expect(await readFile(record, "utf8")).toBe(stored);
});

test("remote explicit prune respects host, dispatcher, ownership and active users", async () => {
  const { id, tree, bare, record, file, origin, source, repoArgs } =
    await pruneFixture();
  const b = await call(
    "dispatch",
    "fixture",
    "--host",
    "b",
    ...repoArgs,
    "--prompt",
    "b",
    "--output",
    "json",
  );
  const local = await call(
    "dispatch",
    "fixture",
    "--cwd",
    source,
    "--worktree",
    "local",
    "--prompt",
    "local",
    "--output",
    "json",
  );
  const stores = [
    { home, run: local },
    { home: join(dir, "vm"), run: b },
  ];
  const otherRecords = await Promise.all(
    stores.map(async ({ home, run }) => {
      const path = join(home, "sessions", `${run.sessionId}.json`);
      const file = join(run.worktree.path, "keep.txt");
      await writeFile(file, "other checkout");
      return {
        path,
        file,
        contents: await readFile(path, "utf8"),
        tree: run.worktree,
      };
    }),
  );
  const originRefs = await git(origin, "show-ref");
  const bareRefs = await git(bare, "show-ref");
  const contents = await readFile(record, "utf8");
  await writeFile(file, "local edits");
  const remove = ["--remove-worktree", id, "--discard-commits", "--apply"];
  const scoped = pruneOnA(...remove, "--dispatcher", "owner");
  async function expectRefused(args: string[], error: string) {
    expect(await run(args, false)).toContain(error);
    expect(await readFile(file, "utf8")).toBe("local edits");
    expect(await git(bare, "show-ref")).toBe(bareRefs);
    expect(await git(bare, "rev-parse", "--is-bare-repository")).toBe("true");
    expect(await readFile(record, "utf8")).toBe(contents);
  }
  await expectRefused(
    ["sessions", "prune", "--host", "b", ...remove, "--all"],
    "No worktree for the selected session",
  );
  await expectRefused(
    pruneOnA(...remove, "--dispatcher", "other"),
    "No worktree for the selected session",
  );

  const admin = await git(tree.path, "rev-parse", "--absolute-git-dir");
  const marker = join(admin, "taube.json");
  const original = JSON.parse(await readFile(marker, "utf8"));
  await json(marker, { ...original, rootSessionId: crypto.randomUUID() });
  await expectRefused(scoped, "belongs to another dispatch");
  await expectRefused(
    pruneOnA(...remove, "--all"),
    "belongs to another dispatch",
  );
  await json(marker, original);

  const runId = `wf-${crypto.randomUUID()}`;
  const workflow = join(dir, "pi5", "workflows", runId);
  await mkdir(workflow, { recursive: true });
  const event = { v: 1, runId, epoch: 1, at: "2030-01-01T00:00:00.000Z" };
  await writeFile(
    join(workflow, "events.jsonl"),
    [
      { ...event, seq: 1, type: "run_started", path: null, data: {} },
      {
        ...event,
        seq: 2,
        type: "worktree_claimed",
        path: "step",
        data: { path: tree.path },
      },
    ]
      .map((entry) => `${JSON.stringify(entry)}\n`)
      .join(""),
  );
  await expectRefused(pruneOnA(...remove, "--all"), "claimed by a workflow");
  await rm(workflow, { recursive: true });

  // Use a live owner with a seeded record so the test needs no detached runner.
  const { session } = JSON.parse(contents);
  const activeId = crypto.randomUUID();
  await json(join(dir, "pi5", "sessions", `${activeId}.json`), {
    owner: await currentOwner(),
    session: {
      ...session,
      id: activeId,
      dispatcher: "other",
      worktree: null,
      status: "running",
      finishedAt: null,
      exitCode: null,
    },
  });
  await expectRefused(scoped, `in use by session ${activeId}`);
  await expectRefused(
    pruneOnA(...remove, "--all"),
    `in use by session ${activeId}`,
  );
  await json(join(dir, "pi5", "sessions", `${activeId}.json`), {
    owner: { pid: process.pid, identity: null },
    session: {
      ...session,
      id: activeId,
      dispatcher: "other",
      worktree: null,
      status: "interrupted",
      exitCode: 130,
      failure: { code: "owner_lost" },
      adapterProcess: "starting",
    },
  });
  await expectRefused(
    pruneOnA(...remove, "--all"),
    `in use by session ${activeId}`,
  );
  expect(
    await run(
      pruneOnA("--older-than", "30d", "--discard-commits", "--apply"),
      false,
    ),
  ).toContain("--discard-commits requires --remove-worktree");
  for (const other of otherRecords) {
    expect(await readFile(other.path, "utf8")).toBe(other.contents);
    expect(await readFile(other.file, "utf8")).toBe("other checkout");
    expect(await git(other.tree.path, "rev-parse", "HEAD")).toBe(
      other.tree.base,
    );
    expect(await git(other.tree.path, "rev-parse", other.tree.branch)).toBe(
      other.tree.base,
    );
  }
  expect(await git(origin, "show-ref")).toBe(originRefs);
});

test("repository runs fetch into one bare repo, push fresh branches and report rejection", async () => {
  await git(dir, "init", "-b", "main", "source");
  const src = join(dir, "source");
  await commit(src, "base");
  await git(dir, "clone", "--bare", "source", "origin.git");
  const repo = join(dir, "origin.git");
  const a = await dispatch("--repo", repo, "--ref", "main");
  const b = await dispatch("--repo", repo, "--ref", a.worktree.base);
  expect(a.worktree.dirtyAtStart).toBe(false);
  expect(b.worktree.dirtyAtStart).toBe(false);
  expect(a.worktree.path).not.toBe(b.worktree.path);
  expect(await readdir(join(dir, "pi5/repositories"))).toHaveLength(1);
  expect(await git(repo, "rev-parse", b.worktree.branch)).toBe(a.worktree.base);
  await writeFile(join(repo, "hooks/pre-receive"), "#!/bin/sh\nexit 1\n", {
    mode: 0o755,
  });
  expect(
    await run(
      [
        "dispatch",
        "fixture",
        "--host",
        "a",
        "--repo",
        repo,
        "--ref",
        "main",
        "--prompt",
        "x",
        "--output",
        "json",
      ],
      false,
    ),
  ).toContain("rejected");
});
async function dirtyCheckout() {
  const checkout = join(dir, "checkout");
  await git(dir, "init", "-b", "main", checkout);
  await git(
    checkout,
    "-c",
    "user.name=test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--allow-empty",
    "-m",
    "base",
  );
  await writeFile(join(checkout, "untracked"), "local edit");
  expect(await git(checkout, "status", "--porcelain")).toBe("?? untracked");
  return checkout;
}
test("auto placement on the local host reports a dirty checkout", async () => {
  const checkout = await dirtyCheckout();
  await receiver("local", { hosts: {} });
  await json(join(home, "auth/fixture.json"), {
    authenticated: true,
    checkedAt: new Date().toISOString(),
  });
  const result = await call(
    "dispatch",
    "fixture",
    "--host",
    "auto",
    "--cwd",
    checkout,
    "--worktree=local",
    "--prompt",
    "test",
    "--output",
    "json",
  );
  expect(result.worktree.dirtyAtStart).toBe(true);
});
test("SSH-forwarded worktrees report false from a dirty receiver checkout", async () => {
  const checkout = await dirtyCheckout();
  const base = await git(checkout, "rev-parse", "HEAD");
  const result = await dispatch(
    "--cwd",
    checkout,
    "--worktree=ssh",
    "--worktree-base",
    "main",
  );
  expect(result.worktree).toMatchObject({
    base,
    baseRef: "main",
    dirtyAtStart: false,
  });
  const { sessions: stored } = await call("sessions", "list", "--host", "a");
  expect(
    stored.find((entry: { id: string }) => entry.id === result.sessionId),
  ).toMatchObject({
    origin: { hostname: hostname().split(".")[0] },
    worktree: { base, dirtyAtStart: false },
  });
  const { participants } = await call(
    "dispatch",
    "--host",
    "a",
    "--cwd",
    checkout,
    "--target",
    "fixture",
    "--target",
    "fixture",
    "--detach",
    "--worktree",
    "--prompt",
    "group fixture",
  );
  expect(participants).toHaveLength(2);
  for (const member of participants) {
    expect(member.worktree).toMatchObject({ base, dirtyAtStart: false });
    const { sessions } = await call(
      "sessions",
      "wait",
      member.sessionId,
      "--host",
      "a",
    );
    expect(sessions[0]).toMatchObject({
      status: "completed",
      worktree: { dirtyAtStart: false },
    });
  }
});
test(
  "ten concurrent admissions share two labelled receivers within their target limits",
  async () => {
    const release = join(dir, "release-turns");
    const calls = join(dir, "calls");
    for (const dest of ["pi5", "vm"]) {
      await receiver(dest, {
        maxSessions: 8,
        maxSessionsPerTarget: { fixture: 5 },
        agents: {
          fixture: {
            argv: [
              "env",
              `TAUBE_TEST_SEND_RELEASE=${release}`,
              `TAUBE_TEST_SEND_TRACE=${join(dir, "turns")}`,
              "node",
              join(root, "fixtures/session-send-agent.ts"),
            ],
          },
        },
      });
      await json(join(dir, dest, "auth/fixture.json"), {
        authenticated: true,
        checkedAt: new Date().toISOString(),
      });
    }
    await localConfig({
      a: host("pi5"),
      b: host("vm"),
      ignored: { ...host("down"), labels: ["build"] },
    });
    const args = [
      "dispatch",
      "fixture",
      "--host",
      "auto",
      "--host-label",
      "unix",
      "--host-label",
      "build",
      "--detach",
      "--prompt",
      "hold initial turn",
    ];
    const receipts = await Promise.all(
      Array.from({ length: 10 }, () => call(...args)),
    );
    let waiting: ReturnType<typeof call>;
    try {
      expect(receipts.filter((r) => r.host === "a")).toHaveLength(5);
      expect(receipts.filter((r) => r.host === "b")).toHaveLength(5);
      expect(receipts.every((r) => r.queue?.pool === r.host)).toBe(true);
      expect(await run(args, false)).toContain("No eligible host");
      const previousCalls = (await readFile(calls, "utf8")).length;
      const signal = AbortSignal.timeout(scaled(20000));
      const changes = watch(calls, { signal });
      waiting = call(
        ...args.filter((a) => a !== "--detach"),
        "--host-wait-ms",
        String(scaled(20000)),
        "--output",
        "json",
      );
      // The third probe starts a second placement attempt across the two hosts.
      for await (const _event of changes) {
        const probes = (await readFile(calls, "utf8"))
          .slice(previousCalls)
          .split("\n")
          .filter(
            (line) =>
              line.includes("_inspect-host-v1") || line.includes("host-info"),
          );
        if (probes.length > 2) break;
      }
    } finally {
      await writeFile(release, "");
    }
    for (const name of ["a", "b"]) {
      const ids = receipts
        .filter((r) => r.host === name)
        .map((r) => r.sessionId);
      const result = await call(
        "sessions",
        "wait",
        ...ids,
        "--all",
        "--host",
        name,
      );
      expect(
        result.sessions.every(
          (s: { status: string }) => s.status === "completed",
        ),
      ).toBe(true);
    }
    expect((await waiting).status).toBe("completed");
  },
  scaled(60000),
);

test("receiver selects latest and the advertised mode in its worktree", async () => {
  await receiver("project-only");
  await git(dir, "init", "-b", "main", "project");
  const project = join(dir, "project");
  await json(join(project, ".acpxrc.json"), {
    agents: {
      claude: {
        argv: [
          "node",
          join(root, "fixtures/resume-agent.ts"),
          "mode-from-file",
        ],
      },
    },
  });
  await writeFile(join(project, ".fixture-mode"), "selection-modes");
  await git(project, "add", ".");
  await git(
    project,
    "-c",
    "user.name=test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-m",
    "adapter",
  );
  await git(dir, "clone", "--bare", "project", "fixture.git");
  await localConfig(
    { a: host("project-only") },
    {
      defaults: {
        targets: { claude: { model: "latest", mode: "act", output: "json" } },
      },
    },
  );
  const result = await call(
    "dispatch",
    "claude",
    "--host",
    "a",
    "--prompt",
    "first",
    "--repo",
    join(dir, "fixture.git"),
    "--ref",
    "main",
  );
  expect(result.selection.requested.model).toBe("fixture/default");
  expect(result.sessionMode).toEqual({ requested: "act", applied: "act" });
  expect(result.dispatchDefaults.sources.model).toBe("target");
});
test("typed pool keys, eligibility and unlimited capacity ordering", async () => {
  await receiver("pi5", {
    maxSessions: 20,
    maxSessionsPerTarget: { claude: 4, "claude-acp": 2 },
  });
  await receiver("vm");
  for (const n of ["pi5", "vm"])
    await json(join(dir, n, "auth/fixture.json"), {
      authenticated: true,
      checkedAt: new Date().toISOString(),
    });
  await receiver("unsigned");
  await localConfig({
    finite: host("pi5"),
    unlimited: { ...host("vm"), maxSessions: null },
    unsigned: host("unsigned"),
    old: host("old"),
    down: host("down"),
  });
  const info = await call("hosts", "--json");
  expect(info.hosts[1].status.targetPools).toMatchObject({
    claude: "claude",
    "claude-acp": "claude-acp",
  });
  expect(info.hosts[1].status.targetSlots["claude-acp"]).toEqual({
    limit: 2,
    used: 0,
    free: 2,
  });
  const result = await call(
    "dispatch",
    "fixture",
    "--host",
    "auto",
    "--host-label",
    "unix",
    "--prompt",
    "x",
    "--output",
    "json",
  );
  expect(result.host).toBe("unlimited");
  expect(await readFile(join(dir, "calls"), "utf8")).toContain(
    "TAUBE_TRACK_SESSIONS='[]'",
  );
});

test("prompt-file is read by the invoker and SSH relays its exact text", async () => {
  const prompt = "x".repeat(160000);
  await writeFile(join(dir, "brief.txt"), prompt);
  const result = await run([
    "dispatch",
    "fixture",
    "--host",
    "a",
    "--prompt-file",
    "brief.txt",
  ]);
  expect(result).toBe(`test-acp: ${prompt}`);
});

test("remote dispatch and wait write result files in the caller directory", async () => {
  const result = await dispatch(
    "--result-file=answer.md",
    "--request-id",
    "first",
  );
  expect(await readFile(join(dir, "answer.md"), "utf8")).toBe(result.text);
  expect(result.resultFile).toBe(join(dir, "answer.md"));
  const wait = ["sessions", "wait", result.sessionId, "--host", "a", "--all"];
  const answer = (await call(...wait, "--result-file", "wait.md")).sessions[0];
  expect(await readFile(join(dir, "wait.md"), "utf8")).toBe(result.text);
  expect(answer).toMatchObject({
    resultFile: join(dir, "wait.md"),
    resultFileSource: result.resultFileSource,
  });
  expect(answer).not.toHaveProperty("response");
  expect(answer).not.toHaveProperty("finalResponse");
  const many = await call(
    ...wait,
    "--result-dir",
    "answers",
    "--include-response",
  );
  expect(many.sessions[0].response).toBe(result.text);
  expect(await readFile(join(dir, "answers/first.md"), "utf8")).toBe(
    result.text,
  );
  const second = await dispatch("--request-id", "second");
  expect(
    await run(
      [...wait, second.sessionId, "--any", "--result-file", "one.md"],
      false,
    ),
  ).toContain("Use --result-dir with several sessions");
  const both = await call(...wait, second.sessionId, "--result-dir=answers");
  expect(
    both.sessions
      .map((session: { resultFile: string }) => session.resultFile)
      .sort(),
  ).toEqual([join(dir, "answers/first.md"), join(dir, "answers/second.md")]);
  const files = await readdir(join(dir, "pi5"));
  for (const name of ["answer.md", "wait.md", "answers"])
    expect(files).not.toContain(name);
});

test("remote text dispatch streams the answer and reports local write failures", async () => {
  const args = [
    "dispatch",
    "fixture",
    "--host",
    "a",
    "--prompt",
    "line 1\nline 2",
  ];
  const path = join(dir, "text.md");
  await writeFile(path, "replace me");
  const output = await run([...args, "--result-file", path]);
  expect(output).toBe("test-acp: line 1\nline 2");
  expect(await readFile(path, "utf8")).toBe(output);
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  const failure = await run(
    [...args, "--result-file", "absent/answer", "--output", "json"],
    false,
  );
  expect(failure).toContain('"resultFile":null');
  expect(failure).toContain('"resultFileError":');
  expect(failure).toContain('"exitCode":1');
  expect(
    await run([...args, "--detach", "--result-file", "later"], false),
  ).toContain("Use sessions wait --host");
  expect(
    await run([...args, "--detach", "--result-dir", "later"], false),
  ).toContain("Use sessions wait --host");
  const log = await readFile(join(dir, "calls"), "utf8");
  expect(log).not.toContain("--result-file");
  expect(log).not.toContain("--result-dir");
});

test("automatic placement skips a receiver holding its only slot for a caller question", async () => {
  const ask = join(dir, "ask.json");
  const other = join(dir, "other.json");
  await json(ask, {
    steps: [
      {
        prompt: "ask",
        text: "waiting",
        toolCalls: [
          {
            name: "ask_caller",
            contains: "pending",
            arguments: {
              context: "Checking placement",
              finding: "The receiver has one slot",
              question: "Proceed?",
              kind: "text",
              recommendation: { text: "yes", why: "Continue the fixture" },
            },
          },
        ],
      },
      {
        prompt: "Caller answer for question ",
        promptPrefix: true,
        text: "answer accepted",
      },
    ],
  });
  await json(other, {
    steps: [{ prompt: "ordinary", text: "other receiver" }],
  });
  for (const [ssh, scenario] of [
    ["pi5", ask],
    ["vm", other],
  ]) {
    await receiver(ssh, {
      maxSessions: 1,
      maxSessionsPerTarget: { fixture: 1 },
      agents: { fixture: { argv: [...adapter, "--scenario", scenario] } },
    });
    await json(join(dir, ssh, "auth", "fixture.json"), {
      authenticated: true,
      checkedAt: new Date().toISOString(),
    });
  }
  await localConfig({ a: host("pi5"), b: host("vm") });
  const held = JSON.parse(
    await run(
      [
        "dispatch",
        "fixture",
        "--host",
        "a",
        "--detach",
        "--prompt",
        "ask",
        "--require-tool",
        "ask_caller",
      ],
      true,
      { TAUBE_TEST_CALLER_TOOLS: "1" },
    ),
  );
  const pending = await call(
    "sessions",
    "wait",
    held.sessionId,
    "--host",
    "a",
    "--until-question",
    "--timeout-ms",
    "5000",
  );
  expect(pending.sessions[0].questionPending).toBe(true);
  const placed = await call(
    "dispatch",
    "fixture",
    "--host",
    "auto",
    "--host-label",
    "build",
    "--prompt",
    "ordinary",
    "--output",
    "json",
  );
  expect(placed.host).toBe("b");
  await call(
    "sessions",
    "answer",
    held.sessionId,
    "--host",
    "a",
    "--question-id",
    pending.sessions[0].questionId,
    "--text",
    "yes",
  );
  const settled = await call(
    "sessions",
    "wait",
    held.sessionId,
    "--host",
    "a",
    "--include-final-response",
  );
  expect(settled.sessions[0].finalResponse).toBe("answer accepted");
});

test("remote wait rejects question and result-file flags before SSH or destination writes", async () => {
  const dst = join(dir, "results");
  const output = await run(
    [
      "sessions",
      "wait",
      "3aaad00d-0000-4000-8000-000000000000",
      "--until-question",
      "--include-attachments",
      "--result-dir",
      dst,
      "--host",
      "a",
    ],
    false,
  );
  expect(output).toContain("--until-question cannot be combined");
  expect(await Bun.file(join(dir, "calls")).exists()).toBe(false);
  await expect(stat(dst)).rejects.toMatchObject({ code: "ENOENT" });
});

test("watch replay gives the same session and sequence separate host identities across reconnects", async () => {
  await receiver("vm");
  await localConfig({ a: host("pi5"), b: host("vm") });
  const sessionId = "3aaad00d-0000-4000-8000-000000000000";
  const questionId = "a8beac39-f719-48fd-b6ec-9f7d8c218132";
  const at = new Date().toISOString();
  for (const ssh of ["pi5", "vm"]) {
    const home = join(dir, ssh);
    await mkdir(join(home, "sessions"), { recursive: true });
    await mkdir(join(home, "turns"), { recursive: true });
    await json(join(home, "sessions", `${sessionId}.json`), {
      session: {
        id: sessionId,
        status: "completed",
        dispatcher: "fixture",
        eventWatermark: 3,
        origin: { hostname: `origin-${ssh}` },
        worktree: {
          path: join(home, "worktree"),
          branch: "fixture",
          base: "head",
          changesSeq: 0,
          dirtyAtStart: ssh === "pi5",
        },
        target: "fixture",
        cwd: home,
        startedAt: at,
        finishedAt: at,
      },
    });
    const journal = [
      { type: "question_asked", questionId, at, number: 0, seq: 1 },
      {
        type: "future_caller_detail",
        detail: "private-future",
        at,
        number: 0,
        seq: 2,
      },
      {
        type: "question_closed",
        questionId,
        reason: "cancelled",
        at,
        number: 0,
        seq: 3,
      },
    ];
    await writeFile(
      join(home, "turns", `${sessionId}.ndjson`),
      `${journal.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
    );
  }
  const collected = [];
  for (const hostAlias of ["a", "b", "a"]) {
    const output = await run([
      "sessions",
      "watch",
      "--id",
      sessionId,
      "--host",
      hostAlias,
    ]);
    expect(output).not.toContain("private-future");
    const records = output
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(records[0]).toMatchObject({
      type: "snapshot",
      sessions: [
        {
          id: sessionId,
          host: hostAlias,
          eventWatermark: 3,
          origin: { hostname: hostAlias === "a" ? "origin-pi5" : "origin-vm" },
          worktree: { dirtyAtStart: hostAlias === "a" },
        },
      ],
    });
    const events = records.filter((entry) => Number.isSafeInteger(entry.seq));
    expect(events).toMatchObject([
      { type: "question_asked", host: hostAlias, sessionId, seq: 1 },
      { type: "question_closed", host: hostAlias, sessionId, seq: 3 },
    ]);
    collected.push(
      ...events.map(({ host, sessionId, seq }) =>
        [host, sessionId, seq].join("/"),
      ),
    );
  }
  expect(collected).toHaveLength(6);
  expect(new Set(collected).size).toBe(4);
});

const preOriginCli = process.env.TAUBE_TEST_PRE_ORIGIN_CLI;
test.skipIf(!preOriginCli)(
  "mixed-version SSH dispatch registers once in both directions",
  async () => {
    const oldCommand = ["node", preOriginCli ?? ""];
    await receiver("previous");
    await localConfig({
      a: host("pi5"),
      old: { ...host("previous"), command: oldCommand },
    });
    const newSender = await dispatch("--host", "old");
    expect(newSender.text).toBe("test-acp: a '$HOME'\nb");
    const oldSender = await invoke(
      [
        "dispatch",
        "fixture",
        "--host",
        "a",
        "--prompt",
        "once",
        "--output",
        "json",
      ],
      {},
      oldCommand,
    );
    expect(oldSender.code, oldSender.err + oldSender.out).toBe(0);
    expect(JSON.parse(oldSender.out).text).toBe("test-acp: once");
    const destinations = (await readFile(join(dir, "calls"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[])
      .filter((args) => args.at(-1)?.includes("'dispatch'"))
      .map((args) => args.at(-2));
    expect(destinations).toEqual(["previous", "pi5"]);
    for (const [name, id] of [
      ["a", JSON.parse(oldSender.out).sessionId],
      ["old", newSender.sessionId],
    ]) {
      const { sessions } = await call(
        "sessions",
        "list",
        "--host",
        name,
        "--all",
      );
      expect(sessions).toHaveLength(1);
      expect(sessions[0].id).toBe(id);
      expect(sessions[0]).not.toHaveProperty("origin");
    }
  },
);

test("protocol 1 inventory retains legacy flags but automatic placement needs launch evidence", async () => {
  const legacy = JSON.parse(
    await readFile(join(root, "test/fixtures/host-info-v1.json"), "utf8"),
  );
  const slots = { limit: null, free: null, used: 0 };
  Object.assign(legacy.status, {
    slots,
    targetPools: { codex: "codex" },
    targetSlots: { codex: slots },
    freeMemoryBytes: 1,
  });
  await localConfig({
    legacy: {
      ...host("pi5"),
      command: [
        "node",
        "-e",
        `console.log(${JSON.stringify(JSON.stringify(legacy))})`,
        "--",
      ],
    },
  });
  for (let i = 0; i < 2; i++) {
    const info = await call("hosts", "--json");
    expect(info.hosts[1].compatible).toBe(true);
    expect(info.hosts[1].status.adapters).toEqual(legacy.status.adapters);
  }
  expect(await run(["hosts"])).toContain("claude login");
  expect(
    await run(
      [
        "dispatch",
        "codex",
        "--host",
        "auto",
        "--host-label",
        "unix",
        "--prompt",
        "x",
      ],
      false,
    ),
  ).toContain("No eligible host");
});

async function repositoryFixture() {
  const path = join(dir, "repository-fixture");
  await git(dir, "init", "-b", "main", path);
  await git(
    path,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "--allow-empty",
    "--no-gpg-sign",
    "-qm",
    "Base",
  );
  return path;
}

const repositoryDispatch = (url: string, ...args: string[]) => [
  "dispatch",
  "fixture",
  "--host",
  "a",
  "--repo",
  url,
  "--ref",
  "main",
  "--prompt",
  "repository fixture",
  "--output",
  "json",
  ...args,
];

test("repository URL rejection is typed before SSH and at receiver ingress; cached legacy URLs are rewritten", async () => {
  const token = "TAUBE_SECRET_286_GUARD";
  for (const [url, code] of [
    ["-repository", "repo_url_invalid"],
    ["bad\npath", "repo_url_invalid"],
    [`https://${token}@example.invalid/repo`, "repo_url_has_credentials"],
    [`ssh://git:${token}@example.invalid/repo`, "repo_url_has_credentials"],
    [
      `https://example.invalid/repo?X-Amz-Signature=${token}`,
      "repo_url_has_credentials",
    ],
    [`git@fixture:/repo?signature=${token}`, "repo_url_has_credentials"],
    [`fixture:${token}@example.invalid:/repo`, "repo_url_has_credentials"],
    [`git@fixture:${token}@example.invalid/repo`, "repo_url_has_credentials"],
    [`ext::${token}`, "repo_transport_denied"],
  ]) {
    const { out, err, code: status } = await invoke(repositoryDispatch(url));
    expect(status).toBe(1);
    expect(JSON.parse(out).failure.code).toBe(code);
    expect(out + err).not.toContain(token);
  }
  await expect(stat(join(dir, "calls"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  const receiverHome = join(dir, "pi5");
  const {
    out,
    err,
    code: status,
  } = await invoke(
    ["dispatch", "fixture", "--output", "json", "--prompt", "receiver ingress"],
    {
      LOSOFT_TAUBE_HOME: receiverHome,
      TAUBE_REMOTE_REQUEST: JSON.stringify({
        defaults: {},
        repository: {
          url: `https://git:${token}@example.invalid/repo`,
          ref: "main",
        },
      }),
    },
  );
  expect(status).toBe(1);
  expect(JSON.parse(out).failure.code).toBe("repo_url_has_credentials");
  expect(out + err).not.toContain(token);
  await expect(stat(join(receiverHome, "repositories"))).rejects.toMatchObject({
    code: "ENOENT",
  });

  await call("hosts", "--json");
  const file = join(home, "host-status.json");
  const prior = JSON.parse(await readFile(file, "utf8"));
  const row = prior.rows.find(
    (entry: { observation: { name: string } }) =>
      entry.observation.name === "a",
  );
  row.observedAt = Date.now();
  row.observation.status.repositories = [
    `https://git:${token}@example.invalid/repo?sig=${token}`,
    `fixture:${token}@example.invalid:/repo`,
  ];
  await json(file, prior);
  const calls = await readFile(join(dir, "calls"), "utf8");
  const cached = await call("hosts", "--json");
  expect(cached.hosts[1].status.repositories).toEqual([
    "https://example.invalid/repo",
    "[redacted]",
  ]);
  expect(await readFile(file, "utf8")).not.toContain(token);
  expect(await readFile(join(dir, "calls"), "utf8")).toBe(calls);
  await expect(
    stat(join(receiverHome, "receiver-identity")),
  ).rejects.toMatchObject({ code: "ENOENT" });
});

test("repository inventory and failed checkout registration have no remote URL or worktree leaks", async () => {
  const path = await repositoryFixture();
  const url = `file://${path}`;
  const result = await call(...repositoryDispatch(url));
  const remoteHome = join(dir, "pi5");
  const cache = join(
    remoteHome,
    "repositories",
    (await readdir(join(remoteHome, "repositories")))[0],
  );
  expect(await git(cache, "remote")).toBe("");
  // The first listing probes the host, the second reads its cached row, so the
  // inventory URL is asserted on both paths.
  const probed = await call("hosts", "--json");
  expect(probed.hosts[1].status.repositories).toEqual([url]);
  const hosts = await call("hosts", "--json");
  expect(hosts.hosts[1].status.repositories).toEqual([url]);
  expect(await readFile(join(home, "host-status.json"), "utf8")).not.toContain(
    '"destination"',
  );
  expect(JSON.stringify(result)).not.toContain('"destination"');
  await receiver("pi5", {
    agents: { fixture: { argv: [join(dir, "no-adapter")] } },
  });
  const {
    out,
    err,
    code: status,
  } = await invoke(
    repositoryDispatch(url, "--detach", "--request-id", "missing-adapter"),
  );
  expect(status, err + out).toBe(1);
  expect(await readdir(join(cache, ".worktrees"))).toEqual([
    result.worktree.path.split("/").at(-1),
  ]);
  expect(
    await git(
      cache,
      "for-each-ref",
      "--format=%(refname:short)",
      "refs/heads/taube",
    ),
  ).toBe(result.worktree.branch);
});

test("repository timeouts come from receiver configuration and config mutations validate the keys", async () => {
  const repo = await repositoryFixture();
  const actualGit = Bun.which("git");
  await writeFile(
    join(dir, "git"),
    `#!/bin/sh
for arg do
  if [ "$arg" = fetch ]; then sleep 0.4; fi
done
exec "${actualGit}" "$@"
`,
    { mode: 0o700 },
  );
  await localConfig(
    { a: host("pi5") },
    { repositoryTransfer: { idleTimeoutMs: 5, totalTimeoutMs: 5 } },
  );
  await receiver("pi5", {
    repositoryTransfer: { idleTimeoutMs: 2000, totalTimeoutMs: 2000 },
  });
  expect((await call(...repositoryDispatch(repo))).status).toBe("completed");
  await receiver("pi5", {
    repositoryTransfer: { idleTimeoutMs: 90, totalTimeoutMs: 10000 },
  });
  const { out, err, code } = await invoke(repositoryDispatch(repo));
  expect(code, out + err).toBe(1);
  expect(JSON.parse(out).failure.code).toBe("repo_transfer_timeout");
  expect(
    (
      await call(
        "config",
        "set",
        "repositoryTransfer.idleTimeoutMs",
        "100",
        "--output",
        "json",
      )
    ).value,
  ).toBe(100);
  expect(
    (
      await call(
        "config",
        "unset",
        "repositoryTransfer.idleTimeoutMs",
        "--output",
        "json",
      )
    ).value,
  ).toBe(null);
  for (const [action, path, value] of [
    ["set", "repositoryTransfer", '{"unknown":1}'],
    ["set", "repositoryTransfer.idleTimeoutMs", "0"],
    ["set", "repositoryTransfer.idleTimeoutMs", '"500"'],
    ["set", "repositoryTransfer.totalTimeoutMs", "9007199254740992"],
    ["add", "repositoryTransfer.totalTimeoutMs", "100"],
    ["set", "repositoryTransfer", "[]"],
  ]) {
    const {
      out: invalid,
      err: diagnostic,
      code: exit,
    } = await invoke(["config", action, path, value, "--output", "json"]);
    expect(exit, invalid + diagnostic).toBe(1);
    expect(JSON.parse(invalid).error.code).toBe("invalid_config");
  }
  await receiver("pi5", { repositoryTransfer: { idleTimeoutMs: -1 } });
  expect(await run(repositoryDispatch(repo), false)).toContain(
    "repositoryTransfer.idleTimeoutMs",
  );
});

test.each(["allocation", "directory", "marker-temp", "marker", "commit"])(
  "repository creation preserves the durable boundary after fsync fault at %s",
  async (boundary) => {
    const repo = await repositoryFixture();
    const actualGit = Bun.which("git");
    await writeFile(
      join(dir, "git"),
      `#!/bin/sh
for arg do
  if [ "$arg" = fetch ]; then touch "${dir}/transferred"; fi
done
exec "${actualGit}" "$@"
`,
      { mode: 0o700 },
    );
    const preload = join(dir, "repository-fsync-fault.cjs");
    await writeFile(
      preload,
      `
const fs = require("node:fs/promises");
const syncFs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const home = process.env.LOSOFT_TAUBE_HOME;
const id = crypto.createHash("sha256").update(process.env.REPO_FAULT_URL || "").digest("hex");
const stateDir = path.join(home, "repository-state");
const root = path.join(home, "repositories");
const cache = path.join(root, id);
const marker = path.join(cache, "taube-generation");
const stateFile = path.join(stateDir, id + ".json");
const open = fs.open;
fs.open = async (file, ...args) => {
  const handle = await open(file, ...args);
  const sync = handle.sync.bind(handle);
  handle.sync = async () => {
    const stage = process.env.REPO_FAULT_STAGE;
    const state = syncFs.existsSync(stateFile) && JSON.parse(syncFs.readFileSync(stateFile, "utf8"));
    const fail =
      (stage === "allocation" && file === stateDir && state?.pending?.cacheIdentity.directory === null) ||
      (stage === "directory" && file === root && syncFs.existsSync(cache) && state?.pending?.cacheIdentity.directory === null) ||
      (stage === "marker-temp" && typeof file === "string" && file.startsWith(marker + ".") && state?.pending) ||
      (stage === "marker" && file === cache && syncFs.existsSync(marker) && state?.pending) ||
      (stage === "commit" && file === stateDir && state?.committed);
    if (fail) throw Object.assign(new Error("Fixture fsync failure"), { code: "EIO" });
    return sync();
  };
  return handle;
};
require("node:module").syncBuiltinESMExports();
`,
    );
    const args = repositoryDispatch(repo);
    const {
      out,
      err,
      code: status,
    } = await invoke(args, {
      NODE_OPTIONS: `--require "${preload}"`,
      REPO_FAULT_URL: repo,
      REPO_FAULT_STAGE: boundary,
    });
    expect(status, err + out).toBe(1);
    expect(JSON.parse(out).failure.code).toBe("repo_prepare_failed");
    await expect(stat(join(dir, "transferred"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    const directory = join(dir, "pi5", "repository-state");
    const file = (await readdir(directory)).find((name) =>
      name.endsWith(".json"),
    );
    const raw = await readFile(join(directory, file ?? "missing"), "utf8");
    const before = JSON.parse(raw);
    if (boundary === "directory") {
      const { out: again, err: diagnostic, code: exit } = await invoke(args);
      expect(exit, diagnostic + again).toBe(1);
      expect(JSON.parse(again).failure.code).toBe("repo_prepare_failed");
      await expect(stat(join(dir, "transferred"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(await readFile(join(directory, file ?? "missing"), "utf8")).toBe(
        raw,
      );
    } else {
      expect((await call(...args)).status).toBe("completed");
      const after = JSON.parse(
        await readFile(join(directory, file ?? "missing"), "utf8"),
      );
      expect(after.committed.continuityToken).toBe(
        (before.committed ?? before.pending).continuityToken,
      );
      expect(after.lastAllocatedGeneration).toBe(1);
    }
  },
);

test("a classic request on an upgraded receiver blocks replay bootstrap and remains collectible", async () => {
  const args = [
    "dispatch",
    "fixture",
    "--host",
    "a",
    "--detach",
    "--request-id",
    "old-classic",
    "--prompt",
    "classic",
  ];
  const receipt = JSON.parse(
    await run(args, true, { FAKE_REPLAY_PROBE: "classic" }),
  );
  // A classic receiver owns the whole request ID, so no local route fences
  // it and a retry reaches the receiver's own duplicate rejection.
  expect(
    (await readdir(join(home, "request-routes")).catch(() => [])).filter(
      (name) => name.endsWith(".json"),
    ),
  ).toEqual([]);
  const retry = await invoke(args, { FAKE_REPLAY_PROBE: "classic" });
  expect(retry.code).toBe(1);
  expect(retry.err + retry.out).toContain("already exists for this dispatcher");
  await expect(
    stat(join(dir, "pi5", "receiver-identity")),
  ).rejects.toMatchObject({ code: "ENOENT" });
  const response = await call(
    "sessions",
    "wait",
    "--host",
    "a",
    "--request-id",
    "old-classic",
    "--timeout-ms",
    "10000",
  );
  expect(response.sessions).toMatchObject([
    { id: receipt.sessionId, status: "completed" },
  ]);
});

test("sessions stop cancels a running repository push and its descendants", async () => {
  const repo = await repositoryFixture();
  const actualGit = Bun.which("git");
  await writeFile(
    join(dir, "git"),
    `#!/bin/sh
for arg do
  if [ "$arg" = push ]; then
    (
      for tick in $(seq 1 100); do
        if [ -f "${dir}/push-release" ]; then touch "${dir}/escaped-push"; exit; fi
        sleep 0.1
      done
    ) &
    touch "${dir}/pushing"
    wait
  fi
done
exec "${actualGit}" "$@"
`,
    { mode: 0o700 },
  );
  const receipt = await call(
    ...repositoryDispatch(repo, "--detach", "--request-id", "stop-push"),
  );
  for (let i = 0; i < 100; i++) {
    if (await stat(join(dir, "pushing")).catch(() => undefined)) break;
    await Bun.sleep(20);
  }
  expect((await stat(join(dir, "pushing"))).isFile()).toBe(true);
  await run(["sessions", "stop", "--host", "a", receipt.sessionId]);
  const stopped = await call(
    "sessions",
    "wait",
    "--host",
    "a",
    receipt.sessionId,
    "--all",
    "--timeout-ms",
    "10000",
  );
  expect(stopped.sessions).toMatchObject([{ status: "interrupted" }]);
  await writeFile(join(dir, "push-release"), "");
  await Bun.sleep(400);
  await expect(stat(join(dir, "escaped-push"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(await git(repo, "for-each-ref", "refs/heads/taube")).toBe("");
});

test.each(["registered", "marked"])(
  "repository replay respects checkout ownership after a worker crash at %s",
  async (boundary) => {
    const repo = await repositoryFixture();
    const preload = join(dir, "repository-crash.cjs");
    await writeFile(
      preload,
      `
const fs = require("node:fs/promises");
const { basename, dirname, join } = require("node:path");
const home = process.env.LOSOFT_TAUBE_HOME;
const link = fs.link;
fs.link = async (from, to) => {
  await link(from, to);
  const phase = process.env.REPO_CRASH_BOUNDARY;
  if ((phase === "registered" && dirname(to) === join(home, "sessions")) ||
      (phase === "marked" && basename(to) === "taube.json" && to.startsWith(join(home, "repositories") + "/"))) {
    process.kill(process.pid, "SIGKILL");
  }
};
require("node:module").syncBuiltinESMExports();
`,
    );
    const args = repositoryDispatch(
      repo,
      "--detach",
      "--request-id",
      "repo-crash",
    );
    const { code } = await invoke(args, {
      NODE_OPTIONS: `--require "${preload}"`,
      REPO_CRASH_BOUNDARY: boundary,
    });
    expect(code).toBe(1);
    const root = join(dir, "pi5", "repositories");
    const [id] = await readdir(root);
    const stateFile = join(dir, "pi5", "repository-state", `${id}.json`);
    const raw = await readFile(stateFile, "utf8");
    const state = JSON.parse(raw);
    const [claim] = Object.values(state.claims) as {
      phase: string;
      owner: { sessionId: string };
    }[];
    expect(claim.phase).toBe("preparing");
    const branch = `taube/run-${claim.owner.sessionId}`;
    const common = join(root, id);
    if (boundary === "marked") {
      const { out, err, code: status } = await invoke(args);
      expect(status, err + out).toBe(1);
      expect(JSON.parse(out).failure.code).toBe("repo_prepare_failed");
      expect(await readFile(stateFile, "utf8")).toBe(raw);
      expect(
        await git(
          common,
          "for-each-ref",
          "--format=%(refname:short)",
          "refs/heads/taube",
        ),
      ).toBe(branch);
    } else {
      const receipt = await call(...args);
      expect(receipt.sessionId).toBe(claim.owner.sessionId);
      expect(receipt.worktree.branch).toBe(branch);
      const waited = await call(
        "sessions",
        "wait",
        "--host",
        "a",
        receipt.sessionId,
        "--all",
        "--timeout-ms",
        "10000",
      );
      expect(waited.sessions).toMatchObject([{ status: "completed" }]);
      const after = JSON.parse(await readFile(stateFile, "utf8"));
      expect(Object.keys(after.claims)).toEqual(Object.keys(state.claims));
      expect(after.committed.continuityToken).toBe(
        state.committed.continuityToken,
      );
    }
  },
);

async function recoveryFixture() {
  const repo = await repositoryFixture();
  const run = await call(...repositoryDispatch(repo));
  const receiver = join(dir, "pi5");
  const { createHash } = await import("node:crypto");
  const hash = (value: string) =>
    createHash("sha256").update(value).digest("hex");
  const id = hash(repo);
  const common = join(receiver, "repositories", id);
  const stateFile = join(receiver, "repository-state", `${id}.json`);
  const state = JSON.parse(await readFile(stateFile, "utf8"));
  const ref = `refs/taube/results/${run.sessionId}`;
  const pin = run.worktree.base;
  await git(common, "update-ref", ref, pin);
  const bindingDir = join(receiver, "repository-delivery");
  await mkdir(bindingDir, { mode: 0o700 });
  const bindingFile = join(bindingDir, `${hash(run.sessionId)}.json`);
  const binding = {
    sessionId: run.sessionId,
    dispatcher: "fixture",
    receiverHomeId: null,
    repositoryId: id,
    source: "url",
    generation: state.committed.generation,
    continuityToken: state.committed.continuityToken,
    destinationId: id,
    rootSessionId: run.worktree.rootSessionId,
    branch: run.worktree.branch,
    ref,
    base: pin,
    pin,
    objectFormat: "sha1",
    evidence: {
      status: "pushed",
      ref,
      oid: pin,
      updatedAt: new Date().toISOString(),
    },
  };
  await writeFile(bindingFile, JSON.stringify(binding), { mode: 0o600 });
  const recovery = (args: string[] = [], env: NodeJS.ProcessEnv = {}) =>
    invoke(
      [
        "repositories",
        "recover",
        "--id",
        id,
        "--dispatcher",
        "fixture",
        ...args,
      ],
      { LOSOFT_TAUBE_HOME: receiver, ...env },
    );
  return {
    repo,
    id,
    receiver,
    common,
    stateFile,
    bindingFile,
    binding,
    recovery,
  };
}

test("repository recovery verifies a binding, migrates it and archives the exact unresolved result", async () => {
  const fixture = await recoveryFixture();
  const { recovery, binding, bindingFile, common, receiver, stateFile } =
    fixture;
  const { out: preview, code: previewCode } = await recovery();
  expect(previewCode).toBe(0);
  expect(JSON.parse(preview).bindings).toEqual([
    { sessionId: binding.sessionId, canMigrate: true, unresolved: false },
  ]);
  const adopt = [
    "--adopt",
    "--apply",
    "--preview-token",
    JSON.parse(preview).previewToken,
  ];
  const {
    out: adopted,
    err: adoptionError,
    code: adoptedCode,
  } = await recovery(adopt);
  expect(adoptedCode, adoptionError + adopted).toBe(0);
  expect(JSON.parse(adopted).generation).toBe(binding.generation + 1);
  const migrated = JSON.parse(await readFile(bindingFile, "utf8"));
  expect(migrated).toMatchObject({
    generation: binding.generation + 1,
    pin: binding.pin,
    rootSessionId: binding.rootSessionId,
  });
  expect(migrated.evidence).toBeUndefined();
  expect(await git(common, "rev-parse", binding.ref)).toBe(binding.pin);
  expect((await recovery(adopt)).out).toBe(adopted);
  const { out: archivePreview } = await recovery();
  const token = JSON.parse(archivePreview).previewToken;
  expect(JSON.parse(archivePreview).bindings).toEqual([
    { sessionId: binding.sessionId, canMigrate: true, unresolved: true },
  ]);
  const before = await readFile(stateFile, "utf8");
  const archive = ["--set-aside", "--apply", "--preview-token", token];
  const { out: refused, code: refusedCode } = await recovery(archive);
  expect(refusedCode).toBe(1);
  expect(JSON.parse(refused).failure.code).toBe("repo_generation_changed");
  expect(await readFile(stateFile, "utf8")).toBe(before);
  const {
    out: archived,
    err: archiveError,
    code: archiveCode,
  } = await recovery([...archive, "--preserve-result", binding.sessionId]);
  expect(archiveCode, archiveError + archived).toBe(0);
  const target = join(
    receiver,
    "repositories",
    ".quarantine",
    `${fixture.id}-${JSON.parse(archived).operation}`,
  );
  expect(await git(target, "rev-parse", binding.ref)).toBe(binding.pin);
  expect(await readFile(bindingFile, "utf8")).toBe(JSON.stringify(migrated));
  await expect(stat(common)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(stat(join(receiver, "receiver-identity"))).rejects.toMatchObject(
    { code: "ENOENT" },
  );
});

test("repository recovery refuses changed pins and leaves the binding, state and marker byte-for-byte unchanged", async () => {
  const { recovery, binding, common, bindingFile, stateFile } =
    await recoveryFixture();
  await git(common, "update-ref", "-d", binding.ref, binding.pin);
  const files = [bindingFile, stateFile, join(common, "taube-generation")];
  const before = await Promise.all(files.map((file) => readFile(file, "utf8")));
  const { out: preview } = await recovery();
  expect(JSON.parse(preview).bindings[0].canMigrate).toBe(false);
  const { out, code } = await recovery(["--adopt", "--apply"]);
  expect(code).toBe(1);
  expect(JSON.parse(out).failure.code).toBe("repo_generation_changed");
  expect(
    await Promise.all(files.map((file) => readFile(file, "utf8"))),
  ).toEqual(before);
});

test("a repository adoption interrupted after the marker fences fetch and resumes the same migration", async () => {
  const { recovery, binding, bindingFile, common, repo } =
    await recoveryFixture();
  const preload = join(dir, "adoption-crash.cjs");
  await writeFile(
    preload,
    `
const fs = require("node:fs/promises");
const rename = fs.rename;
fs.rename = async (from, to) => {
  await rename(from, to);
  if (to.endsWith("/taube-generation")) process.kill(process.pid, "SIGKILL");
};
require("node:module").syncBuiltinESMExports();
`,
  );
  const args = ["--adopt", "--apply"];
  expect(
    (await recovery(args, { NODE_OPTIONS: `--require "${preload}"` })).code,
  ).not.toBe(0);
  expect(JSON.parse(await readFile(bindingFile, "utf8")).generation).toBe(
    binding.generation,
  );
  const marker = await readFile(join(common, "taube-generation"), "utf8");
  expect(JSON.parse(marker).generation).toBe(binding.generation + 1);
  const { out, code } = await invoke(repositoryDispatch(repo));
  expect(code).toBe(1);
  expect(JSON.parse(out).failure.code).toBe("repo_prepare_failed");
  const { out: receipt, err, code: resumed } = await recovery(args);
  expect(resumed, err + receipt).toBe(0);
  expect(await readFile(join(common, "taube-generation"), "utf8")).toBe(marker);
  expect(JSON.parse(await readFile(bindingFile, "utf8")).generation).toBe(
    binding.generation + 1,
  );
});

test("remote repository recovery refuses a cold identity and previews with the original receiver after authorized bootstrap", async () => {
  const { id, receiver, binding } = await recoveryFixture();
  const args = [
    "repositories",
    "recover",
    "--host",
    "a",
    "--id",
    id,
    "--dispatcher",
    "fixture",
  ];
  const { out, code } = await invoke(args);
  expect(code).toBe(1);
  expect(JSON.parse(out).failure.code).toBe("receiver_home_unverified");
  await expect(stat(join(receiver, "receiver-identity"))).rejects.toMatchObject(
    { code: "ENOENT" },
  );
  const launched = await call(
    "dispatch",
    "fixture",
    "--host",
    "a",
    "--detach",
    "--request-id",
    "recovery-bootstrap",
    "--prompt",
    "warm",
  );
  await call(
    "sessions",
    "wait",
    launched.sessionId,
    "--host",
    "a",
    "--all",
    "--timeout-ms",
    "10000",
  );
  const bootstrapped = await readFile(
    join(receiver, "receiver-identity", "identity.json"),
    "utf8",
  );
  expect((await call(...args)).bindings).toEqual([
    { sessionId: binding.sessionId, canMigrate: true, unresolved: false },
  ]);
  expect(
    await readFile(
      join(receiver, "receiver-identity", "identity.json"),
      "utf8",
    ),
  ).toBe(bootstrapped);
});

test("recovery proofs release only the exact archived generation after a crash", async () => {
  const fixture = await recoveryFixture();
  const { recovery, binding, bindingFile, stateFile, receiver, id, common } =
    fixture;
  const result = await recovery(["--adopt", "--apply"]);
  expect(result.code, result.err).toBe(0);
  const generation = JSON.parse(result.out).generation;
  const restored = process.env.LOSOFT_TAUBE_HOME;
  process.env.LOSOFT_TAUBE_HOME = receiver;
  try {
    const { migratedRepositoryBinding, archivedRepositoryBinding } =
      await import("../src/worktrees/repository-recovery-proof.ts");
    expect(
      await migratedRepositoryBinding(id, binding.sessionId, binding),
    ).toMatchObject({
      action: "adopt",
      generation,
      oid: binding.pin,
      previous: binding.generation,
    });
    const { out: preview } = await recovery();
    const args = [
      "--set-aside",
      "--apply",
      "--preserve-result",
      binding.sessionId,
      "--preview-token",
      JSON.parse(preview).previewToken,
    ];
    const preload = join(dir, "archive-crash.cjs");
    await writeFile(
      preload,
      `
const fs = require("node:fs/promises");
const rename = fs.rename;
fs.rename = async (from, to) => {
  await rename(from, to);
  if (to.includes("/repositories/.quarantine/")) process.kill(process.pid, "SIGKILL");
};
require("node:module").syncBuiltinESMExports();
`,
    );
    const before = await Promise.all(
      [stateFile, bindingFile].map((file) => readFile(file, "utf8")),
    );
    expect(
      (await recovery(args, { NODE_OPTIONS: `--require "${preload}"` })).code,
    ).not.toBe(0);
    await expect(stat(common)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(
      archivedRepositoryBinding(id, binding.sessionId, generation),
    ).rejects.toMatchObject({
      failure: { code: "repo_prepare_failed" },
    });
    expect(
      await Promise.all(
        [stateFile, bindingFile].map((file) => readFile(file, "utf8")),
      ),
    ).toEqual(before);
    const { out, err, code: resumed } = await recovery(args);
    expect(resumed, err + out).toBe(0);
    expect(
      await archivedRepositoryBinding(id, binding.sessionId, generation),
    ).toMatchObject({
      action: "set-aside",
      previous: generation,
      oid: binding.pin,
      unresolved: true,
    });
    expect(
      await archivedRepositoryBinding(
        id,
        binding.sessionId,
        binding.generation,
      ),
    ).toBeUndefined();
  } finally {
    if (restored === undefined) delete process.env.LOSOFT_TAUBE_HOME;
    else process.env.LOSOFT_TAUBE_HOME = restored;
  }
});
test("passive inventory is read-only on a cold home and never uses a transient master", async () => {
  const cold = join(dir, "absent", "local");
  const { out, err, code } = await invoke(["hosts", "--passive", "--json"], {
    LOSOFT_TAUBE_HOME: cold,
  });
  expect(code, err).toBe(0);
  expect(JSON.parse(out)).toMatchObject({
    schemaVersion: 1,
    capabilities: { generationBoundSessions: false },
    hosts: [{ name: "local", connection: null, probeStatus: "not_probed" }],
  });
  expect(await readdir(dir)).not.toContain("absent");
  const result = await call("hosts", "--passive", "--json");
  expect(result.hosts[1]).toMatchObject({
    name: "a",
    connection: "none",
    masterGeneration: null,
    probeStatus: "not_probed",
    reachable: null,
    compatible: null,
    taubeVersion: null,
    status: null,
    error: null,
    errorCode: null,
    fix: null,
  });
  expect(await readdir(home)).toEqual(["config.json"]);
  expect(await readdir(dir)).not.toContain("calls");
  // The old publisher could cache a speculative install fix.
  await json(join(home, "host-status.json"), {
    key: JSON.stringify([3, { a: host("pi5") }]),
    rows: [
      {
        observation: {
          name: "a",
          errorCode: "taube_missing",
          fix: { argv: ["npm", "install", "-g", "taube"], runOn: "host" },
        },
        generationAtProbe: null,
        observedAt: Date.now(),
      },
    ],
  });
  expect((await call("hosts", "--json")).hosts[1]).toMatchObject({
    connection: "none",
    errorCode: null,
    fix: null,
  });
  expect(await readFile(join(dir, "events"), "utf8")).toContain(
    "fresh pi5\nauth pi5\ncommand pi5",
  );
  expect(
    (await call("hosts", "--passive", "--json")).hosts.map(
      (h: { probeStatus: string }) => h.probeStatus,
    ),
  ).toEqual(["probed", "not_probed"]);
  expect((await call("hosts", "--connected", "--json")).hosts).toEqual([]);
  expect(await run(["hosts", "--connected"])).toBe("");
  expect(await run(["hosts", "--passive", "--connected"])).toBe("");
});

test("passive filtering only checks local mux and preserves the active cache", async () => {
  await localConfig({ a: host("partial"), b: host("down") });
  const a = async (...flags: string[]) =>
    (await call("hosts", "--json", ...flags)).hosts.find(
      (row: { name: string }) => row.name === "a",
    );
  expect((await a()).connection).toBe("none");
  await call("hosts", "connect", "a", "--json");
  const open = await a();
  expect(open).toMatchObject({
    connection: "open",
    probeStatus: "probed",
    status: {
      slots: { used: 0, free: null, limit: null },
      adapters: [
        { id: "codex", authenticated: true },
        expect.anything(),
        expect.anything(),
      ],
    },
  });
  expect(open.masterGeneration).toMatch(/^[A-Za-z0-9][A-Za-z0-9_-]*$/);
  const cacheFile = join(home, "host-status.json");
  const saved = await readFile(cacheFile, "utf8");
  const priorEvents = await readFile(join(dir, "events"), "utf8");
  await writeFile(join(dir, "calls"), "");
  for (const flags of [["--connected"], ["--passive", "--connected"]]) {
    const result = await call("hosts", ...flags, "--json");
    expect(result.hosts).toEqual([
      expect.objectContaining({
        name: "a",
        connection: "open",
        masterGeneration: open.masterGeneration,
        probeStatus: "not_probed",
        status: null,
      }),
    ]);
    expect(await run(["hosts", ...flags])).toBe("a  open  not probed\n");
  }
  expect(await readFile(join(dir, "events"), "utf8")).toBe(priorEvents);
  expect(await readFile(cacheFile, "utf8")).toBe(saved);
  // The receiver volunteers private tracking fields. Neither the published
  // row nor the inventory cache may carry them.
  for (const field of [
    "runningSessions",
    "poolSessions",
    "placementAuth",
    "operationConfirmation",
  ]) {
    expect(saved).not.toContain(field);
    expect(JSON.stringify(open)).not.toContain(field);
  }
  const calls = (await readFile(join(dir, "calls"), "utf8")).trim().split("\n");
  expect(calls).toHaveLength(4);
  expect(
    calls.every((line) => (JSON.parse(line) as string[]).includes("check")),
  ).toBe(true);
  await call("hosts", "disconnect", "a", "--json");
  expect((await call("hosts", "--passive", "--json")).hosts[1]).toMatchObject({
    connection: "none",
    masterGeneration: null,
    probeStatus: "not_probed",
    status: null,
  });
  await call("hosts", "connect", "a", "--json");
  const reconnected = await a("--passive");
  expect(reconnected.masterGeneration).not.toBe(open.masterGeneration);
  expect(reconnected).toMatchObject({
    connection: "open",
    probeStatus: "not_probed",
    status: null,
  });
});

test("every JSON inventory mode carries the envelope and admission capability", async () => {
  await call("hosts", "connect", "a", "--json");
  for (const flags of [
    [],
    ["--passive"],
    ["--connected"],
    ["--passive", "--connected"],
  ]) {
    const result = await call("hosts", "--json", ...flags);
    expect(Number.isFinite(Date.parse(result.checkedAt)), flags.join(" ")).toBe(
      true,
    );
    expect(result, flags.join(" ")).toMatchObject({
      schemaVersion: 1,
      capabilities: { generationBoundSessions: false },
    });
  }
});

test("a filesystem without usable sockets cannot hold a control socket", async () => {
  expect(socketCapableFilesystem((await statfs(dir)).type)).toBe(true);
  for (const type of Object.values(socketlessFilesystems))
    expect(socketCapableFilesystem(type)).toBe(false);
  // A home below a directory that does not exist yet answers from its parent.
  expect(await supportsSockets(join(dir, "absent", "ssh"))).toBe(true);
});

test("passive inventory rejects socket replacement, malformed mux replies and changed config", async () => {
  await call("hosts", "connect", "a", "--json");
  for (const overrides of [
    { FAKE_MUX_RESPONSE: "Master running (pid=0)" },
    { FAKE_MUX_RESPONSE: "failed" },
    { FAKE_REPLACE_ON_CHECK: "1" },
  ]) {
    const { out, err, code } = await invoke(
      ["hosts", "--passive", "--json"],
      overrides,
    );
    expect(code, err).toBe(0);
    expect(JSON.parse(out).hosts[1]).toMatchObject({
      connection: null,
      connectionErrorCode: "connection_check_failed",
      masterGeneration: null,
    });
  }
  expect((await call("hosts", "--passive", "--json")).hosts[1].connection).toBe(
    "none",
  );
  await call("hosts", "connect", "a", "--json");
  await localConfig({ a: { ...host("pi5"), labels: ["changed"] } });
  expect((await call("hosts", "--passive", "--json")).hosts[1].connection).toBe(
    "none",
  );
});

test("overlong control paths are reported without creating a socket directory", async () => {
  home = useHome(join(dir, "x".repeat(90)));
  await mkdir(home);
  await localConfig({ a: host("pi5") });
  const result = await call("hosts", "--passive", "--json");
  expect(result.hosts[1]).toMatchObject({
    connection: null,
    connectionErrorCode: "multiplexing_unsupported",
    masterGeneration: null,
  });
  expect(await readdir(home)).toEqual(["config.json"]);
  expect(await run(["hosts", "connect", "a"], false)).toContain(
    "multiplexing_unsupported",
  );
});

test("generation-bound flags fail closed on each remote sessions surface", async () => {
  await call("hosts", "connect", "a", "--json");
  const { hosts } = await call("hosts", "--connected", "--json");
  const paired = [
    "--connected-only",
    "--master-generation",
    hosts[0].masterGeneration,
  ];
  await writeFile(join(dir, "calls"), "");
  for (const subcommand of [
    "list",
    "watch",
    "turns",
    "permissions",
    "permission",
    "wait",
    "resume",
    "continue",
    "send",
    "compact",
    "stop",
    "prune",
  ]) {
    const { out, err, code } = await invoke([
      "sessions",
      subcommand,
      "--host",
      "a",
      ...paired,
      "--output",
      "json",
    ]);
    expect(code, err).toBe(1);
    expect(JSON.parse(out)).toEqual({
      errorCode: "admission_unsupported",
      fix: null,
    });
  }
  for (const flags of [
    paired,
    [...paired, "--host", "auto"],
    [...paired, "--host", "local"],
    ["--connected-only", "--host", "a"],
    ["--connected-only", "--master-generation", "bad!", "--host", "a"],
    [...paired, "--host", "a", "--repo", "."],
    ["--master-generation", "bad!", "--host", "a"],
  ]) {
    expect(await run(["sessions", "watch", ...flags], false)).not.toContain(
      "admission_unsupported",
    );
  }
  expect(
    await run(["dispatch", "codex", "--host", "a", ...paired], false),
  ).toContain("Unexpected argument");
  expect(
    await run(["sessions", "unknown", "--host", "a", ...paired], false),
  ).toContain("Unsupported generation-bound sessions subcommand");
  expect(await readFile(join(dir, "calls"), "utf8")).toBe("");
});

test("host setup requires consent and persists the actual versioned npm launcher", async () => {
  const { check, base, version, npmEnv } = await npmFixture();
  for (const flags of [[], ["--no-install"]]) {
    expect(await check(flags)).toMatchObject({
      code: 1,
      result: {
        errorCode: "taube_missing",
        fix: {
          argv: ["taube", "hosts", "check", "a", "--install"],
          runOn: "local",
        },
        setup: { method: null, status: "skipped", errorCode: null },
      },
    });
  }
  await expect(stat(base)).rejects.toMatchObject({ code: "ENOENT" });
  await localConfig({ a: { ssh: "pi5", command: ["taube"] } });
  expect(await check(["--install"])).toMatchObject({
    code: 1,
    result: {
      errorCode: "remote_command_failed",
      fix: null,
      setup: { status: "skipped" },
    },
  });
  await expect(stat(join(dir, "npm-calls"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  await localConfig({ a: { ssh: "pi5" } });
  const result = await check(["--install"]);
  const launcher = join(base, version, "node_modules/.bin/taube");
  expect(result).toMatchObject({
    code: 0,
    result: {
      errorCode: null,
      taube: { command: [launcher], source: "versioned", version },
      setup: { method: "npm", status: "installed", errorCode: null },
    },
  });
  const call = JSON.parse(
    (await readFile(join(dir, "npm-calls"), "utf8")).trim(),
  );
  expect(call).toEqual([
    "install",
    "--prefix",
    expect.stringContaining(join(base, `.staging-${version}-`)),
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    npmEnv.FAKE_NPM_SPEC,
  ]);
  const planPath = join(home, "hosts/a.json");
  expect(JSON.parse(await readFile(planPath, "utf8"))).toMatchObject({
    command: [launcher],
    source: "versioned",
    loginPath: npmEnv.CHECK_LOGIN_PATH,
  });
  expect((await stat(planPath)).mode & 0o777).toBe(0o600);
  expect(await check(["--install"])).toMatchObject({
    code: 0,
    result: { setup: { status: "skipped" } },
  });
  expect(
    (await readFile(join(dir, "npm-calls"), "utf8")).trim().split("\n"),
  ).toHaveLength(1);
  expect((await readdir(join(dir, "pi5"))).sort()).toEqual([
    ".taube",
    "auth",
    "config.json",
  ]);
  expect((await invoke(["sessions", "list", "--host", "a"], npmEnv)).code).toBe(
    0,
  );
});

test("host setup checks Node and npm and validates both flag conflicts before SSH", async () => {
  const { check, path, npmEnv, base } = await npmFixture();
  const before = await stat(join(dir, "calls")).catch(() => undefined);
  for (const args of [
    ["check", "a", "--install", "--no-install"],
    ["connect", "a", "--install", "--no-check"],
  ]) {
    const { err: error, code } = await invoke(["hosts", ...args], npmEnv);
    expect(code).toBe(1);
    expect(error).toContain("invalid_arguments");
  }
  expect(await stat(join(dir, "calls")).catch(() => undefined)).toEqual(before);
  await unlink(join(path, "node"));
  await writeFile(
    join(path, "node"),
    '#!/bin/sh\nprintf "v18.0.0\n"\n[ "$1" = --version ]\n',
    { mode: 0o700 },
  );
  expect(await check(["--install"])).toMatchObject({
    code: 1,
    result: { setup: { status: "failed", errorCode: "node_too_old" } },
  });
  await unlink(join(path, "node"));
  await symlink(Bun.which("node") ?? process.execPath, join(path, "node"));
  await unlink(join(path, "npm"));
  expect(await check(["--install"])).toMatchObject({
    code: 1,
    result: { setup: { status: "failed", errorCode: "npm_missing" } },
  });
  await expect(stat(base)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(stat(join(dir, "npm-calls"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

test("host setup shows the exact npm command on the terminal and defaults to no", async () => {
  const ssh = "pi5 night shift";
  const { npmEnv, base, version } = await npmFixture(ssh);
  const args = ["hosts", "check", "a", "--json"];
  const {
    out: refused,
    err: prompt,
    code: refusedCode,
  } = await invoke(args, npmEnv, command, "");
  expect(refusedCode).toBe(1);
  expect(JSON.parse(refused).setup.status).toBe("skipped");
  expect(prompt).toContain(
    `Install Taube ${version} on "${ssh}" in '${join(base, version)}'?`,
  );
  await expect(stat(base)).rejects.toMatchObject({ code: "ENOENT" });
  const { err: suppressed, code: suppressedCode } = await invoke(
    [...args, "--no-install"],
    npmEnv,
    command,
    "yes",
  );
  expect(suppressedCode).toBe(1);
  expect(suppressed).toBe("");
  const {
    out: accepted,
    err: confirmed,
    code: acceptedCode,
  } = await invoke(args, npmEnv, command, "yes");
  expect(acceptedCode, confirmed).toBe(0);
  expect(JSON.parse(accepted).setup.status).toBe("installed");
  const argv = JSON.parse(
    (await readFile(join(dir, "npm-calls"), "utf8")).trim(),
  ) as string[];
  const shown = confirmed
    .split("\n")
    .find((line) => line.startsWith("npm install "));
  expect(shown).toBeDefined();
  const displayed = Bun.spawnSync(["/bin/sh", "-c", `printf '%s\\0' ${shown}`]);
  expect(displayed.stdout.toString().split("\0")).toEqual(["npm", ...argv, ""]);
});

test("host setup requires new interactive consent after a staging collision", async () => {
  const { npmEnv } = await npmFixture();
  const args = ["hosts", "check", "a", "--json"];
  const {
    out: collision,
    err: prompt,
    code,
  } = await invoke(
    args,
    { ...npmEnv, FAKE_SETUP_COLLISION: "yes" },
    command,
    "y",
  );
  expect(code).toBe(1);
  expect(JSON.parse(collision).setup).toMatchObject({
    status: "failed",
    errorCode: "install_failed",
  });
  const collided = await readFile(join(dir, "pi5/collision-once"), "utf8");
  expect(prompt).toContain(collided);
  expect(prompt.match(/Install\? /g)).toHaveLength(1);
  await expect(stat(join(dir, "npm-calls"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  const {
    out: retried,
    err: nextPrompt,
    code: nextCode,
  } = await invoke(args, npmEnv, command, "y");
  expect(nextCode, nextPrompt).toBe(0);
  expect(JSON.parse(retried).setup.status).toBe("installed");
  expect(nextPrompt).not.toContain(collided);
});

async function qualificationFixture(outdir: string) {
  const shim = join(dir, "python3");
  const source = await readFile(
    join(root, "test/fixtures/fake-setup-mux.py"),
    "utf8",
  );
  await writeFile(shim, `#!${Bun.which("python3")}\n${source}`, {
    mode: 0o700,
  });
  const built = await Bun.build({
    entrypoints: [join(root, "src/cli.ts")],
    outdir,
    target: "node",
    packages: "external",
    plugins: [fixtureMuxTransport(shim)],
    define: { TAUBE_MUX_QUALIFICATION: "true" },
  });
  expect(built.success).toBe(true);
  return {
    FAKE_CANDIDATE_CLI: join(outdir, "cli.js"),
    FAKE_NPM_DIST: outdir,
    TAUBE_OBSERVED: "observed",
  };
}

test.skipIf(process.platform !== "linux")(
  "host setup opens a separate qualified operation and rejects a probe frame",
  async () => {
    const { npmEnv, base, version } = await npmFixture();
    await localConfig({ a: { ssh: "ssh://pi5" } });
    const outdir = await mkdtemp(join(root, "dist", "setup-mux-"));
    const args = ["hosts", "check", "a", "--connected-only", "--json"];
    const calls = join(dir, "mux-calls");
    try {
      const env = { ...npmEnv, ...(await qualificationFixture(outdir)) };
      const { out: regular, code: unsupported } = await invoke(
        [...args, "--master-generation", "observed", "--install"],
        npmEnv,
      );
      expect(unsupported).toBe(1);
      expect(JSON.parse(regular)).toMatchObject({
        errorCode: "admission_unsupported",
        setup: { status: "skipped" },
      });
      const { out: obsolete, code: obsoleteCode } = await invoke(
        [...args, "--master-generation", "obsolete", "--install"],
        env,
      );
      expect(obsoleteCode).toBe(1);
      expect(JSON.parse(obsolete)).toMatchObject({
        errorCode: "connection_lost",
        setup: { status: "skipped" },
      });
      await expect(stat(calls)).rejects.toMatchObject({ code: "ENOENT" });
      const approved = [...args, "--master-generation", "observed"];
      const { out: missing, code: missingCode } = await invoke(
        [...approved, "--no-install"],
        env,
      );
      expect(missingCode).toBe(1);
      expect(JSON.parse(missing)).toMatchObject({
        errorCode: "taube_missing",
        setup: { status: "skipped" },
      });
      const { out: badFrame, code: badFrameCode } = await invoke(
        [...approved, "--install"],
        { ...env, FAKE_SETUP_FRAME: "probe" },
      );
      expect(badFrameCode).toBe(1);
      expect(JSON.parse(badFrame)).toMatchObject({
        setup: { status: "failed" },
      });
      await expect(stat(base)).rejects.toMatchObject({ code: "ENOENT" });
      const {
        out: installed,
        err,
        code,
      } = await invoke([...approved, "--install"], env);
      expect(code, err + installed).toBe(0);
      expect(JSON.parse(installed)).toMatchObject({
        connection: "open",
        masterGeneration: "observed",
        setup: { status: "installed" },
        taube: {
          source: "versioned",
          command: [join(base, version, "node_modules/.bin/taube")],
        },
      });
      const {
        out: reused,
        err: reuseError,
        code: reuseCode,
      } = await invoke(["hosts", "connect", "a", "--install", "--json"], env);
      expect(reuseCode, reuseError).toBe(0);
      expect(JSON.parse(reused)).toMatchObject({
        status: "already_connected",
        check: {
          masterGeneration: "observed",
          setup: { status: "skipped" },
        },
      });
      const operations = (await readFile(calls, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(operations).toEqual([
        ["taube-probe", ""],
        ["taube-probe", ""],
        ["taube-setup-v1", expect.stringMatching(/^taube-setup-v1:/)],
        ["taube-probe", ""],
        ["taube-setup-v1", expect.stringMatching(/^taube-setup-v1:/)],
        ["taube-probe", ""],
        ["taube-probe", ""],
      ]);
      expect(operations[2][1]).not.toBe(operations[4][1]);
      expect(
        (await readFile(join(dir, "npm-calls"), "utf8")).trim().split("\n"),
      ).toHaveLength(1);
    } finally {
      await rm(outdir, { recursive: true, force: true });
    }
  },
);

test("host setup rejects standalone and conflicting admission flags before SSH", async () => {
  for (const flags of [
    ["--connected-only"],
    ["--master-generation", "test"],
    ["--connected-only=false"],
    ["--connected-only", "--master-generation", "test", "--no-install"],
  ]) {
    const { err: error, code } = await invoke([
      "hosts",
      "check",
      "a",
      "--install",
      ...flags,
    ]);
    expect(code).toBe(1);
    expect(error).toMatch(/invalid_arguments|does not take an argument/);
  }
  await expect(stat(join(dir, "calls"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

test("hosts check discovers a banner-framed login PATH and relays its exact command and environment", async () => {
  const { path, env } = await loginFixture();
  const executable = join(path, "taube");
  await symlink(command[1], executable);
  const launcher = join(path, "login-acp");
  await writeFile(launcher, `#!/bin/sh\nexec node "${adapter[1]}"\n`, {
    mode: 0o700,
  });
  await receiver("pi5", { agents: { fixture: { argv: ["login-acp"] } } });
  await localConfig({ a: { ssh: "pi5" } });
  const reply = await invoke(["hosts", "check", "a", "--json"], env);
  expect(reply.code, reply.out + reply.err).toBe(0);
  expect(JSON.parse(reply.out)).toMatchObject({
    host: "a",
    connection: "none",
    masterGeneration: null,
    errorCode: null,
    taube: {
      status: "ready",
      command: [executable],
      protocolVersion: 1,
      source: "login-path",
    },
  });
  const planPath = join(home, "hosts/a.json");
  expect((await stat(planPath)).mode & 0o777).toBe(0o600);
  expect(JSON.parse(await readFile(planPath, "utf8"))).toMatchObject({
    schemaVersion: 1,
    ssh: "pi5",
    loginPath: path,
    command: [executable],
  });
  expect(
    (await call("hosts", "--json")).hosts[1].status.adapters,
  ).toContainEqual(expect.objectContaining({ id: "fixture", available: true }));
  expect((await dispatch()).text).toBe("test-acp: a '$HOME'\nb");
});

test("hosts check distinguishes an omitted command, an explicit default and incidental npx cache launchers", async () => {
  const { path, env } = await loginFixture();
  const cache = join(dir, "_npx/random/bin");
  await mkdir(cache, { recursive: true });
  const script = join(cache, "taube");
  await writeFile(script, '#!/bin/sh\necho side-effect >"$HOME/invoked"\n', {
    mode: 0o700,
  });
  await symlink(script, join(path, "taube"));
  const invokeCheck = () => invoke(["hosts", "check", "a", "--json"], env);
  await localConfig({ a: { ssh: "pi5" } });
  expect(JSON.parse((await invokeCheck()).out).errorCode).toBe("taube_missing");
  await localConfig({ a: { ssh: "pi5", command: ["taube"] } });
  expect(JSON.parse((await invokeCheck()).out).errorCode).toBe(
    "remote_command_failed",
  );
  await expect(stat(join(dir, "pi5/invoked"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(
    (await readFile(join(dir, "events"), "utf8")).match(/^command pi5$/gm),
  ).toHaveLength(2);
  const explicit = join(dir, "taube");
  await symlink(command[1], explicit);
  expect(JSON.parse((await invokeCheck()).out).taube).toMatchObject({
    status: "ready",
    command: [explicit],
    source: "configured",
  });
});

test("exact managed install wins, explicit wrappers preserve argv, and failed rechecks invalidate durably", async () => {
  const { path, env } = await loginFixture();
  const version = (await run(["--version"])).trim();
  const managed = join(dir, "pi5/.taube/cli", version, "bin");
  await mkdir(managed, { recursive: true });
  await symlink(command[1], join(managed, "taube"));
  await symlink(command[1], join(path, "taube"));
  const check = () => invoke(["hosts", "check", "a", "--json"], env);
  await localConfig({ a: { ssh: "pi5" } });
  expect(JSON.parse((await check()).out).taube).toMatchObject({
    command: [join(managed, "taube")],
    source: "versioned",
  });
  const wrapper = join(dir, "wrapper");
  const writeWrapper = (body: string) =>
    writeFile(wrapper, `#!/bin/sh\n${body}\n`, { mode: 0o700 });
  await writeWrapper(`[ "$1" = "argument with spaces" ] || exit 8
shift
exec node "${command[1]}" "$@"`);
  await localConfig({
    a: { ssh: "pi5", command: ["wrapper", "argument with spaces"] },
  });
  expect(JSON.parse((await check()).out).taube).toMatchObject({
    status: "ready",
    command: [wrapper, "argument with spaces"],
    source: "configured",
  });
  await chmod(wrapper, 0o600);
  expect(JSON.parse((await check()).out).errorCode).toBe(
    "remote_command_failed",
  );
  expect(
    JSON.parse(await readFile(join(home, "hosts/a.json"), "utf8")),
  ).toMatchObject({ invalid: true });
  const failed = await invoke(["sessions", "list", "--host", "a"], env);
  expect(failed.code).toBe(1);
  expect(failed.err).toContain("remote_command_failed");
  await chmod(wrapper, 0o700);
  expect(JSON.parse((await check()).out).taube.status).toBe("ready");
  expect((await invoke(["sessions", "list", "--host", "a"], env)).code).toBe(0);
});

test("connect retains transport success when admission is disabled and no-check skips all adjuncts", async () => {
  for (const status of ["connected", "already_connected"]) {
    expect(await call("hosts", "connect", "a", "--json")).toMatchObject({
      host: "a",
      status,
      persist: "8h",
      check: {
        connection: "open",
        errorCode: "admission_unsupported",
        taube: { status: "failed" },
      },
    });
  }
  expect(
    await call("hosts", "connect", "a", "--no-check", "--json"),
  ).toMatchObject({ check: null });
  const before = await readFile(join(dir, "calls"), "utf8");
  expect(
    await run(["hosts", "connect", "a", "--no-check", "--install"], false),
  ).toContain("cannot be combined");
  expect(await readFile(join(dir, "calls"), "utf8")).toBe(before);
  expect(await readFile(join(dir, "events"), "utf8")).toBe(
    "fresh pi5\nauth pi5\n",
  );
  expect(
    (await call("sessions", "list", "--host", "a", "--all", "--output", "json"))
      .sessions,
  ).toEqual([]);
  expect(await readFile(join(dir, "events"), "utf8")).toBe(
    "fresh pi5\nauth pi5\ncommand pi5\n",
  );
});

test("opaque compatible launchers are available explicitly and never auto-invoked for placement", async () => {
  const { env } = await loginFixture();
  const launcher = join(dir, "older");
  const info = JSON.parse(
    await readFile(join(root, "test/fixtures/host-info-v1.json"), "utf8"),
  );
  Object.assign(info.status, {
    slots: { used: 0, limit: null, free: null },
    targetSlots: {},
    targetPools: {},
  });
  await writeFile(
    launcher,
    `#!/bin/sh
echo invoked >>"$HOME/legacy-invocations"
case "$1" in
  --version) echo 0.7.9 ;;
  host-info) printf '%s\\n' '${JSON.stringify(info)}' ;;
  *) exit 2 ;;
esac
`,
    { mode: 0o700 },
  );
  await localConfig({ a: { ...host("pi5"), command: [launcher] } });
  const check = await invoke(["hosts", "check", "a", "--json"], env);
  expect(JSON.parse(check.out)).toMatchObject({
    taube: { status: "ready", version: "0.7.9" },
  });
  const invocations = join(dir, "pi5/legacy-invocations");
  const before = await readFile(invocations, "utf8");
  const args = [
    "dispatch",
    "fixture",
    "--host",
    "auto",
    "--host-label",
    "unix",
    "--prompt",
    "x",
  ];
  expect((await invoke(args, env)).code).toBe(1);
  expect(await readFile(invocations, "utf8")).toBe(before);
});

test("a checked older receiver keeps active discovery and repairs an invalid plan", async () => {
  const { env } = await loginFixture();
  const launcher = join(dir, "older");
  const info = JSON.parse(
    await readFile(join(root, "test/fixtures/host-info-v1.json"), "utf8"),
  );
  Object.assign(info.status, {
    slots: { used: 0, limit: null, free: null },
    targetSlots: {},
    targetPools: {},
  });
  await writeFile(
    launcher,
    `#!/bin/sh
case "$1" in
  --version) echo 0.7.9 ;;
  host-info) printf '%s\\n' '${JSON.stringify(info)}' ;;
  *) exit 2 ;;
esac
`,
    { mode: 0o700 },
  );
  await localConfig({ a: { ...host("pi5"), command: [launcher] } });
  const row = async () => (await call("hosts", "--json")).hosts[1];
  expect(await row()).toMatchObject({ probeStatus: "probed", errorCode: null });
  const checked = JSON.parse(
    (await invoke(["hosts", "check", "a", "--json"], env)).out,
  );
  expect(checked).toMatchObject({
    errorCode: null,
    taube: { status: "ready", version: "0.7.9", inspection: "legacy" },
  });
  // An explicit check must never leave a working listing worse than before.
  expect(await row()).toMatchObject({ probeStatus: "probed", errorCode: null });
  const plan = join(home, "hosts/a.json");
  await json(plan, { schemaVersion: 1, invalid: true, generation: null });
  expect(await row()).toMatchObject({
    errorCode: "inspection_unsupported",
    fix: { argv: ["taube", "hosts", "check", "a"], runOn: "local" },
  });
  expect(
    JSON.parse((await invoke(["hosts", "check", "a", "--json"], env)).out).taube
      .status,
  ).toBe("ready");
  expect(await row()).toMatchObject({ probeStatus: "probed", errorCode: null });
});

test("failed timeout is durable and bounded recovery validates the new destination in the caller's home", async () => {
  const { path, env } = await loginFixture();
  const executable = join(path, "taube");
  await symlink(command[1], executable);
  await localConfig({ a: { ssh: "pi5" } });
  const check = (overrides: NodeJS.ProcessEnv = env) =>
    invoke(["hosts", "check", "a", "--json"], overrides);
  expect((await check()).code).toBe(0);
  const scope = join(home, "hosts/a.json");
  const ready = await readFile(scope, "utf8");

  const other = join(dir, "other");
  await mkdir(other);
  await json(join(other, "config.json"), { hosts: { a: { ssh: "pi5" } } });
  const slow = join(dir, "slow-login");
  await writeFile(slow, "#!/bin/sh\nexec /bin/sleep 8\n", { mode: 0o700 });
  const start = Date.now();
  const failed = await check({ ...env, SHELL: slow });
  expect(JSON.parse(failed.out).errorCode).toBe("timeout");
  expect(Date.now() - start).toBeLessThan(7500);
  expect(JSON.parse(await readFile(scope, "utf8"))).toMatchObject({
    invalid: true,
  });

  expect((await check({ ...env, LOSOFT_TAUBE_HOME: other })).code).toBe(0);
  expect(
    JSON.parse(await readFile(join(other, "hosts/a.json"), "utf8")).ssh,
  ).toBe("pi5");
  expect(await readFile(scope, "utf8")).not.toBe(ready);

  await receiver("replacement");
  await localConfig({ a: { ssh: "replacement" } });
  const { out, err, code } = await invoke(
    ["sessions", "list", "--host", "a", "--output", "json"],
    env,
  );
  expect(code, out + err).toBe(0);
  expect(JSON.parse(await readFile(scope, "utf8"))).toMatchObject({
    ssh: "replacement",
    command: [executable],
  });
});

test("incompatible exact managed installation yields to a verified login candidate", async () => {
  const { path, env } = await loginFixture();
  await symlink(command[1], join(path, "taube"));
  const version = (await run(["--version"])).trim();
  const base = join(dir, "pi5/.taube/cli");
  const managed = join(base, version);
  await mkdir(managed, { recursive: true });
  await mkdir(join(base, "99.0.0"));
  await writeFile(
    join(managed, "taube"),
    `#!/bin/sh
case "$1" in
  --version) echo 0.7.9 ;;
  host-info) echo '{"protocolVersion":0,"taubeVersion":"0.7.9"}' ;;
esac
`,
    { mode: 0o700 },
  );
  await writeFile(
    join(base, "99.0.0/taube"),
    '#!/bin/sh\necho invoked >"$HOME/unrelated-version"\n',
    { mode: 0o700 },
  );
  await localConfig({ a: { ssh: "pi5" } });
  const { out, err, code } = await invoke(
    ["hosts", "check", "a", "--json"],
    env,
  );
  expect(code, out + err).toBe(0);
  expect(JSON.parse(out).taube.source).toBe("login-path");
  await expect(stat(join(dir, "pi5/unrelated-version"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

test("known read-only inspection keeps a cold receiver home empty", async () => {
  const { path, env } = await loginFixture();
  await symlink(command[1], join(path, "taube"));
  await mkdir(join(dir, "cold"));
  await localConfig({ a: { ssh: "cold" } });
  const { out, err, code } = await invoke(
    ["hosts", "check", "a", "--json"],
    env,
  );
  expect(code, out + err).toBe(0);
  expect(await readdir(join(dir, "cold"))).toEqual([]);
  expect((await call("hosts", "--json")).hosts[1].errorCode).toBeNull();
  expect(await readdir(join(dir, "cold"))).toEqual([]);
});

test("environment diagnostics identify missing Node, old Node and an unsupported remote platform", async () => {
  const { path, env } = await loginFixture();
  await symlink(command[1], join(path, "taube"));
  await localConfig({ a: { ssh: "pi5" } });
  const check = () => invoke(["hosts", "check", "a", "--json"], env);
  await unlink(join(path, "node"));
  expect(JSON.parse((await check()).out).errorCode).toBe("node_missing");
  await writeFile(
    join(path, "node"),
    `#!/bin/sh
[ "$1" = --version ] || exit 1
echo v20.0.0
`,
    { mode: 0o700 },
  );
  expect(JSON.parse((await check()).out)).toMatchObject({
    errorCode: "node_too_old",
    node: "v20.0.0",
  });
  await writeFile(join(dir, "uname"), "#!/bin/sh\necho Plan9\n", {
    mode: 0o700,
  });
  expect(JSON.parse((await check()).out)).toMatchObject({
    errorCode: "unsupported_remote_platform",
    platform: "Plan9",
  });
});

test("a missing checked relay launcher invalidates the plan before any receiver command starts", async () => {
  const { path, env } = await loginFixture();
  const executable = join(path, "taube");
  await symlink(command[1], executable);
  await localConfig({ a: { ssh: "pi5" } });
  expect((await invoke(["hosts", "check", "a", "--json"], env)).code).toBe(0);
  await unlink(executable);
  const { out, err, code } = await invoke(
    ["sessions", "list", "--host", "a", "--output", "json"],
    env,
  );
  expect(out).toBe("");
  expect(err).toContain("taube_failed");
  expect(code).toBe(1);
  expect(
    JSON.parse(await readFile(join(home, "hosts/a.json"), "utf8")),
  ).toMatchObject({ invalid: true });
  await symlink(command[1], executable);
  expect(
    (await invoke(["sessions", "list", "--host", "a", "--output", "json"], env))
      .code,
  ).toBe(0);
});

test("a stale launch plan keeps revalidation environment-only and still releases the route", async () => {
  await json(join(dir, "pi5", "auth", "fixture.json"), {
    authenticated: true,
    checkedAt: new Date().toISOString(),
  });
  const request = [
    "dispatch",
    "fixture",
    "--host",
    "a",
    "--detach",
    "--request-id",
    "release",
    "--prompt",
    "same prompt",
  ];
  expect(await run(request, false, { FAKE_SKIP_DISPATCH: "1" })).toContain(
    "ssh exited 255",
  );
  expect(
    JSON.parse(await run(["hosts", "check", "a", "--json"])),
  ).toMatchObject({ errorCode: null, taube: { status: "ready" } });
  // A configuration edit makes the published launch plan stale, so the next
  // command revalidates the environment before it reaches the receiver.
  await localConfig({ a: { ...host("pi5"), description: "Rebuilt" } });
  await writeFile(join(dir, "calls"), "");
  expect(
    await call("sessions", "release-route", "--request-id", "release"),
  ).toMatchObject({ requestId: "release", host: "a", status: "cancelled" });
  const calls = (await readFile(join(dir, "calls"), "utf8"))
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => (JSON.parse(line) as string[]).at(-1) ?? "");
  const probes = calls.filter((line) => line.includes("'taube-check'"));
  const releases = calls.filter((line) =>
    line.includes("TAUBE_REPLAY_RELEASE="),
  );
  expect(probes).toHaveLength(1);
  // The implicit environment probe must not ask the receiver to act.
  expect(probes[0]).not.toContain("TAUBE_REPLAY_RELEASE=");
  expect(releases).toHaveLength(1);
  expect(releases[0]).not.toContain("'taube-check'");
  expect(
    (await readdir(join(home, "request-routes"))).filter((file) =>
      file.endsWith(".json"),
    ),
  ).toHaveLength(0);
});
