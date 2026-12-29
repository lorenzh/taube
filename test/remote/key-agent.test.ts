import { beforeEach, expect, test } from "bun:test";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { authenticatedFingerprint } from "../../src/remote/key-agent.ts";
import { host, remoteHostCli } from "../fixtures/remote-host-cli.ts";
import { useCliTestTimeout } from "../fixtures/timeouts.ts";

useCliTestTimeout();
const cli = remoteHostCli();
const args = ["hosts", "connect", "a", "--no-check", "--json"];
const master = () => readFile(join(cli.paths.dir, "master-pi5"), "utf8");

beforeEach(async () => {
  await writeFile(
    join(cli.paths.dir, "ssh-add"),
    `#!/bin/sh
echo "$*" >>"$FAKE_ROOT/listings"
test "$*" = "-l -E sha256" || exit 3
test "$SSH_AUTH_SOCK" = "$FAKE_ROOT/agent" || exit 2
if [ "$FAKE_KEYS" = "empty" ] && ! test -e "$FAKE_ROOT/master-pi5" && ! test -e "$FAKE_ROOT/managed-options"; then
  echo 'The agent has no identities.'
  exit 1
fi
echo '256 SHA256:${"B".repeat(43)} private-comment (ED25519)'
if [ "$FAKE_KEYS" != "unrelated" ]; then
  echo '256 SHA256:${"A".repeat(43)} private-comment (ED25519)'
fi
`,
    { mode: 0o700 },
  );
});

async function connect(
  flags: string[],
  env: NodeJS.ProcessEnv = {},
  answer?: string,
) {
  const { code, out, err } = await cli.invoke(
    [...args, ...flags],
    {
      SSH_AUTH_SOCK: join(cli.paths.dir, "wrong"),
      FAKE_AGENT_SOCKET: join(cli.paths.dir, "agent"),
      ...env,
    },
    undefined,
    answer,
  );
  expect(code, err + out).toBe(0);
  expect(out + err).not.toMatch(/SHA256:|\.pkm|private-comment|sshconnect/);
  const result = JSON.parse(out);
  return { ...result, err };
}

test("no terminal consent means no agent operation, including with forever", async () => {
  const result = await connect(["--persist", "forever"]);
  expect(result.keyAgent.status).toBe("skipped");
  expect(await master()).toContain("ControlPersist=yes");
  expect(await master()).not.toContain("AddKeysToAgent");
  expect(await Bun.file(join(cli.paths.dir, "listings")).exists()).toBe(false);
});

test.each(["yes", "no", ""])(
  "terminal consent %j asks once even for an empty agent",
  async (answer) => {
    const result = await connect([], { FAKE_KEYS: "empty" }, answer);
    expect(
      result.err.match(/Keep the key for a in the SSH agent\? \[y\/N\]/g),
    ).toHaveLength(1);
    expect((await master()).includes("AddKeysToAgent=yes")).toBe(
      answer === "yes",
    );
    expect(result.keyAgent.status).toBe(answer === "yes" ? "ready" : "skipped");
  },
);

test("consent checks the authenticated fingerprint among multiple agent identities and never forwards", async () => {
  const result = await connect(["--add-key", "--persist", "forever"]);
  expect(result.keyAgent).toEqual({ status: "ready" });
  expect(await master()).toContain("AddKeysToAgent=yes");
  expect(await master()).not.toContain("ForwardAgent");
  const listed = () => readFile(join(cli.paths.dir, "listings"), "utf8");
  expect(await listed()).toBe("-l -E sha256\n-l -E sha256\n");
  const again = await connect(["--add-key"], { FAKE_KEYS: "empty" });
  expect(again.status).toBe("already_connected");
  expect(again.keyAgent.status).toBe("unknown");
  expect(again.keyAgent.hint).toContain("taube hosts connect a --add-key");
  expect(await listed()).toBe("-l -E sha256\n-l -E sha256\n");
  await rm(join(cli.paths.dir, "master-pi5"));
  const replaced = await connect(["--add-key"], { FAKE_KEYS: "unrelated" });
  expect(replaced.status).toBe("connected");
  expect(replaced.keyAgent).toMatchObject({
    status: "unknown",
    errorCode: "key_add_failed",
  });
  expect((await connect([])).status).toBe("already_connected");
});

test.each(["false", "3600", "confirm"])(
  "OpenSSH retention setting %s wins",
  async (policy) => {
    const result = await connect(["--add-key"], { FAKE_AGENT_POLICY: policy });
    expect(await master()).not.toContain("AddKeysToAgent");
    expect(result.keyAgent.status).toBe(
      policy === "false" ? "skipped" : "ready",
    );
  },
);

test("dead SSH_AUTH_SOCK keeps the master open and reports a platform hint", async () => {
  const result = await connect(["--add-key"], {
    FAKE_AGENT_SOCKET: "SSH_AUTH_SOCK",
  });
  expect(result.keyAgent.status).toBe("unavailable");
  expect(result.keyAgent.hint).toMatch(/keychain|OpenSSH/i);
  expect(await master()).not.toContain("AddKeysToAgent");
  expect((await connect([])).status).toBe("already_connected");
});

test("opaque login and jump host evidence never prove destination identity", async () => {
  for (const env of [{ FAKE_METHOD: "password" }, { FAKE_JUMP: "1" }]) {
    expect((await connect(["--add-key"], env)).keyAgent.status).toBe("unknown");
    await cli.call("hosts", "disconnect", "a", "--json");
  }
});

test("failed addition is visible and leaves a reusable connection", async () => {
  const result = await connect(["--add-key"], { FAKE_AGENT_ERROR: "1" });
  expect(result.keyAgent.errorCode).toBe("key_add_failed");
  expect((await connect([])).status).toBe("already_connected");
});

test.each(["fallback", "partial"])(
  "an accepted, listed key cannot prove readiness after %s authentication",
  async (mode) => {
    const result = await connect(["--add-key"], { FAKE_AGENT_AUTH: mode });
    expect(result.status).toBe("connected");
    expect(result.keyAgent).toEqual({ status: "unknown" });
    expect((await connect([])).status).toBe("already_connected");
  },
);

test("fresh login verification binds acceptance to the final attempt", () => {
  const first = `SHA256:${"A".repeat(43)}`;
  const second = `SHA256:${"B".repeat(43)}`;
  const accepted = `debug1: Server accepts key: first ED25519 ${first} explicit`;
  const success = 'Authenticated to fake using "publickey".';
  const next = "debug1: Offering public key: second";
  for (const boundary of [
    next,
    "debug1: Trying private key: second",
    "sign_and_send_pubkey: signing failed for first",
    "debug1: Authentications that can continue: publickey",
    'Authenticated using "publickey" with partial success.',
  ]) {
    expect(
      authenticatedFingerprint([accepted, boundary, success].join("\n")),
    ).toBeUndefined();
  }
  const retry = `debug1: Server accepts key: second ED25519 ${second} agent`;
  expect(
    authenticatedFingerprint([accepted, next, retry, success].join("\r\n")),
  ).toBe(second);
  expect(authenticatedFingerprint(`${success}\n${accepted}`)).toBeUndefined();
});

test.each([
  "wrong-pid",
  "wrong-function",
  "untagged",
  "embedded",
  "duplicate",
  "oversized",
  "opaque",
])(
  "untrusted or incomplete %s trace cannot establish retention",
  async (mode) => {
    const result = await connect(["--add-key"], { FAKE_AGENT_AUTH: mode });
    expect(result.keyAgent).toEqual({ status: "unknown" });
    expect(await master()).toContain("LogVerbose=");
    await expectTraceRemoved();
  },
);

async function expectTraceRemoved() {
  const files = await readdir(join(cli.paths.home, "ssh"));
  expect(files.filter((file) => file.startsWith("agent-"))).toEqual([]);
}

test("an older client can connect without trace support", async () => {
  const result = await connect(["--add-key"], { FAKE_NO_TRACE: "1" });
  expect(result.status).toBe("connected");
  expect(result.keyAgent).toEqual({ status: "unknown" });
  expect(await master()).not.toContain("LogVerbose=");
});

test("a traced refusal preserves the transport error and removes private evidence", async () => {
  await cli.localConfig({ a: host("denied") });
  const { code, out, err } = await cli.invoke([...args, "--add-key"], {
    FAKE_AGENT_SOCKET: join(cli.paths.dir, "agent"),
  });
  expect(code).toBe(1);
  expect(out).toBe("");
  expect(err).toContain("auth_required: ssh exited 255");
  expect(err).not.toMatch(/SHA256:|\.pkm|private-comment|sshconnect/);
  await expectTraceRemoved();
});

test("an unreadable included policy cannot authorize an override", async () => {
  const result = await connect(["--add-key"], {
    FAKE_SSH_CONFIG: join(cli.paths.dir, "missing-config"),
  });
  expect(result.keyAgent.status).toBe("skipped");
  expect(await master()).not.toContain("AddKeysToAgent");
});

// Keep qualification overrides in a disposable process. The fake driver
// handles config, stop and launch, reporting a distinct SSH child PID.
const admission = new URL("../../src/remote/admission.ts", import.meta.url);
const connection = new URL("./connection.ts", admission);
const fakeAdmission = `
  export * from ${JSON.stringify(`${admission.href}?original`)};
  export const muxSsh = process.env.FAKE_ROOT + "/ssh";
  export const muxPython = muxSsh;
  export const muxSshAdd = process.env.FAKE_ROOT + "/ssh-add";
  export const muxExecutable = () => ({ inode: "fixture", sha256: "fixture" });
  export const muxQualification = () => true;
`;
const managedConnect = `
  import { registerHooks } from "node:module";
  const admission = ${JSON.stringify(admission.href)};
  registerHooks({
    load(url, context, next) {
      if (url !== admission) return next(url, context);
      return { shortCircuit: true, format: "module", source: ${JSON.stringify(fakeAdmission)} };
    },
  });
  const { muxPython } = await import(admission);
  if (muxPython !== process.env.FAKE_ROOT + "/ssh") throw Error("missing fake driver");
  const { sshConnect } = await import(${JSON.stringify(connection.href)});
  const result = await sshConnect(
    { ssh: "ssh://fixture" }, "8h", { name: "a", requested: true },
  );
  console.log(JSON.stringify(result));
`;

test.each([
  ["load", { status: "ready" }],
  ["wrong-pid", { status: "unknown" }],
  ["failure", { status: "unknown", errorCode: "key_add_failed" }],
] as const)(
  "managed master verifies its own %s evidence",
  async (mode, expected) => {
    const { code, out, err } = await cli.invoke(
      [],
      {
        FAKE_AGENT_SOCKET: join(cli.paths.dir, "agent"),
        FAKE_AGENT_AUTH: mode,
        FAKE_AGENT_ERROR: mode === "failure" ? "1" : undefined,
        FAKE_KEYS: mode === "load" ? "empty" : undefined,
      },
      [
        "node",
        "--experimental-strip-types",
        "--input-type=module",
        "-e",
        managedConnect,
      ],
    );
    expect(code, err).toBe(0);
    expect(err + out).not.toMatch(/SHA256:|\.pkm|private-comment|sshconnect/);
    expect(JSON.parse(out)).toEqual({
      status: "connected",
      interactiveLogin: false,
      keyAgent: expected,
    });
    const options = await readFile(
      join(cli.paths.dir, "managed-options"),
      "utf8",
    );
    expect(options).toContain("AddKeysToAgent=yes");
    expect(options).toContain("LogVerbose=");
    expect(options).not.toContain("ForwardAgent");
    const listings = await readFile(join(cli.paths.dir, "listings"), "utf8");
    expect(listings).toBe("-l -E sha256\n-l -E sha256\n");
    await expectTraceRemoved();
  },
);

test("a configured key lifetime neither prompts nor follows the master lifetime", async () => {
  const existing = await connect(
    ["--persist", "forever"],
    { FAKE_AGENT_POLICY: "3600" },
    "yes",
  );
  expect(existing.err).not.toContain("Keep the key");
  expect(await master()).toContain("ControlPersist=yes");
  expect(await master()).not.toContain("AddKeysToAgent");
  await cli.call("hosts", "disconnect", "a", "--json");
  const fresh = await connect(["--add-key", "--persist", "30m"], {
    FAKE_AGENT_POLICY: "3600",
  });
  expect(fresh.keyAgent.status).toBe("ready");
  expect(await master()).toContain("ControlPersist=30m");
  expect(await master()).not.toContain("AddKeysToAgent");
});
