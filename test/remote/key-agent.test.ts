import { beforeEach, expect, test } from "bun:test";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { remoteHostCli } from "../fixtures/remote-host-cli.ts";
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
if [ "$FAKE_KEYS" = "empty" ] && ! test -e "$FAKE_ROOT/master-pi5"; then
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
  expect(out + err).not.toMatch(/SHA256:|secret\.pkm|private-comment/);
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
