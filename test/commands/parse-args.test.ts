import { expect, test } from "bun:test";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { dispatchOptions } from "../../src/commands/forwarded-options.ts";
import { parseCommandArgs } from "../../src/commands/parse-args.ts";
import { parseRemoteOptions } from "../../src/commands/remote-options.ts";
import { waitOptions } from "../../src/commands/session-options.ts";
import { permissionModeOptions } from "../../src/permission.ts";
import { adapter, remoteHostCli } from "../fixtures/remote-host-cli.ts";
import { useCliTestTimeout } from "../fixtures/timeouts.ts";

useCliTestTimeout();
const { invoke, paths, localConfig } = remoteHostCli();

test("reports the first repeated canonical name and ignores positional lookalikes", () => {
  const parse = (...args: string[]) =>
    parseCommandArgs({
      args,
      allowPositionals: true,
      options: {
        out: { type: "string", short: "o" },
        group: { type: "string" },
        any: { type: "boolean" },
      },
    });
  expect(() =>
    parse("--group=a", "-ofile", "--out", "file", "--group=b"),
  ).toThrow("Use --out only once.");
  expect(
    parse("--any", "--any", "-o", "file", "--", "--out=file"),
  ).toMatchObject({
    values: { any: true, out: "file" },
    positionals: ["--out=file"],
  });
});

const groupDispatch = [
  "dispatch",
  "--detach",
  "--target",
  "fixture,label=one",
  "--target=fixture,label=two",
  "--prompt",
  "test",
];

test("duplicate groups fail before local registration, wait or stop", async () => {
  await localConfig({}, { agents: { fixture: { argv: adapter } } });
  for (const command of [
    groupDispatch,
    ["sessions", "wait"],
    ["sessions", "stop"],
    ["sessions", "list"],
    ["sessions", "permissions"],
  ]) {
    expect(await invoke([...command, "--group", "a", "--group", "b"])).toEqual({
      code: 1,
      out: "",
      err: "taube: Use --group only once.\n",
    });
  }
  expect(await readdir(paths.home)).toEqual(["config.json"]);
});

test("scalar checks apply across CLI commands and preserve workflow diagnostics", async () => {
  for (const [name, ...args] of [
    ["timeout-ms", "sessions", "wait", "--timeout-ms=10", "--timeout-ms", "20"],
    ["out", "sessions", "attachment", "id", "file", "-ofile", "--out=file"],
    ["max-bytes", "sessions", "prune", "--max-bytes=1", "--max-bytes=1"],
    ["cwd", "surfaces", "--cwd=.", "--cwd", "."],
    ["target", "config", "list", "--target=a", "--target=b"],
    ["persist", "hosts", "connect", "a", "--persist=1h", "--persist=2h"],
    ["copy-key", "hosts", "connect", "a", "--copy-key", "--copy-key=key"],
    ["host", "auth", "check", "fixture", "--host=a", "--host=b"],
    ["host", "repositories", "list", "--host=a", "--host=b"],
    ["ref", "repositories", "check", "url", "--ref=a", "--ref=b"],
    ["id", "repositories", "prune", "--id=a", "--id=b"],
    ["into", "sessions", "fetch", "id", "--into=a", "--into=b"],
    [
      "dispatcher",
      "sessions",
      "push",
      "id",
      "--dispatcher=a",
      "--dispatcher=b",
    ],
    ["cwd", "workflow", "show", "example", "--cwd=.", "--cwd=."],
    [
      "request-id",
      "sessions",
      "release-route",
      "--request-id=a",
      "--request-id=b",
    ],
  ]) {
    const { code, err } = await invoke(args);
    expect(code, err).toBe(1);
    expect(err).toContain(`Use --${name} only once.`);
  }
  for (const [name, ...args] of [
    ["cwd", "run", "--cwd=.", "--cwd=."],
    ["ack", "decision", "run", "--ack=a", "--ack=b"],
  ]) {
    const { code, out } = await invoke(["workflow", ...args]);
    expect(code).toBe(1);
    expect(JSON.parse(out).problems).toMatchObject([
      { message: `Use --${name} only once.` },
    ]);
  }
});

test("dispatch rejects duplicate selectors but keeps the distinct selector conflict", async () => {
  for (const name of ["session", "alias", "request-id"]) {
    const { code, err, out } = await invoke([
      "dispatch",
      `--${name}=a`,
      `--${name}`,
      "b",
      "--output=json",
    ]);
    expect(code, err).toBe(1);
    expect(JSON.parse(out)).toMatchObject({
      errorCode: "invalid_arguments",
      error: `Use --${name} only once.`,
    });
  }
  const conflict = await invoke([
    "dispatch",
    "--session=a",
    "--alias=b",
    "--prompt=test",
  ]);
  expect(conflict.code).toBe(1);
  expect(conflict.err).toContain("Choose one of --session ID or --alias NAME.");
});

test("remote duplicates fail before generation admission, file handling or SSH", async () => {
  const calls = join(paths.dir, "calls");
  await writeFile(calls, "");
  for (const [name, ...args] of [
    ["host", "dispatch", "fixture", "--host=other"],
    ["host", "dispatch", "fixture", "--host=other", "--connected-only"],
    ["group", ...groupDispatch, "--group=a", "--group=b"],
    ["request-id", "dispatch", "fixture", "--request-id=a", "--request-id=b"],
    ["repo-local", "dispatch", "fixture", "--repo-local=a", "--repo-local=b"],
    ["setup", "dispatch", "--setup=a", "fixture", "--setup=b"],
    [
      "dispatcher",
      "sessions",
      "push",
      "id",
      "--dispatcher=a",
      "--dispatcher=b",
    ],
    ["alias", "dispatch", "--alias=a", "--alias=b"],
    [
      "prompt-file",
      "dispatch",
      "fixture",
      "--prompt-file=a",
      "--prompt-file=b",
    ],
    ["group", "sessions", "wait", "--group=a", "--group=b"],
    ["group", "sessions", "stop", "--group=a", "--group=b"],
    ["request-id", "sessions", "watch", "--request-id=a", "--request-id=b"],
    ["max-bytes", "sessions", "prune", "--max-bytes=1", "--max-bytes", "2"],
    [
      "out",
      "sessions",
      "attachment",
      "id",
      "file",
      "-o",
      "first",
      "--out=second",
    ],
  ]) {
    const dispatch = args[0] === "dispatch";
    const { code, err, out } = await invoke([
      ...args,
      "--host",
      "a",
      ...(dispatch ? ["--output", "json"] : []),
    ]);
    expect(code, err).toBe(1);
    expect(err).toContain(`Use --${name} only once.`);
    if (dispatch) {
      expect(out.trim().split("\n")).toHaveLength(1);
      expect(JSON.parse(out)).toMatchObject({
        errorCode: "invalid_arguments",
        error: `Use --${name} only once.`,
        sessionId: null,
        promptDelivered: false,
      });
    } else expect(out).toBe("");
  }
  expect(await readFile(calls, "utf8")).toBe("");
  expect(await readdir(paths.home)).toEqual(["config.json"]);
});

test("transport and destination repeatables keep their values and forwarding order", () => {
  const group = parseRemoteOptions("dispatch", [
    ...groupDispatch.slice(1),
    "--host=auto",
    "--host-label=build",
    "--host-label",
    "unix",
  ]);
  expect(group.values.get("host-label")).toEqual(["build", "unix"]);
  expect(group.forwarded).toEqual(groupDispatch.slice(1));
  const dispatch = parseCommandArgs({
    args: group.forwarded,
    options: dispatchOptions(permissionModeOptions),
  });
  expect(dispatch.values.target).toEqual([
    "fixture,label=one",
    "fixture,label=two",
  ]);
  const servers = parseCommandArgs({
    args: ["--mcp-server=one", "--mcp-server", "two"],
    options: dispatchOptions(permissionModeOptions),
  });
  expect(servers.values["mcp-server"]).toEqual(["one", "two"]);
  const wait = [
    "wait",
    "--request-id=a",
    "--request-id",
    "b",
    "--alias=c",
    "--alias",
    "d",
    "--any",
    "--any",
  ];
  const { forwarded } = parseRemoteOptions("sessions", [
    "--host",
    "a",
    ...wait,
  ]);
  expect(forwarded).toEqual(wait);
  expect(
    parseCommandArgs({ args: forwarded.slice(1), options: waitOptions }).values,
  ).toMatchObject({
    "request-id": ["a", "b"],
    alias: ["c", "d"],
    any: true,
  });
  const answer = parseRemoteOptions("sessions", [
    "answer",
    "id",
    "--host=a",
    "--attach=x",
    "--attach",
    "y",
  ]);
  expect(answer.values.get("attach")).toEqual(["x", "y"]);
  expect(answer.forwarded).toEqual(["answer", "id"]);
});

test("managed dispatch reorders consent and strips caller paths by original token index", () => {
  const parsed = parseRemoteOptions("dispatch", [
    "--host",
    "remote",
    "--repo-local",
    "private",
    "--prompt-file=brief",
    "--setup",
    "build",
    "--allow-project-launcher",
    "fixture",
    "--ref=main",
  ]);
  expect(parsed.positionals).toEqual(["fixture"]);
  expect(parsed.get("repo-local")).toBe("private");
  expect(parsed.args).toEqual([
    "fixture",
    "--prompt-file=brief",
    "--setup",
    "build",
    "--allow-project-launcher",
  ]);
  expect(parsed.forwarded).toEqual([
    "fixture",
    "--setup",
    "build",
    "--allow-project-launcher",
  ]);
});
