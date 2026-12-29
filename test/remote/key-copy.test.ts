import { beforeEach, expect, test } from "bun:test";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { host, remoteHostCli } from "../fixtures/remote-host-cli.ts";
import { useCliTestTimeout } from "../fixtures/timeouts.ts";

useCliTestTimeout();
const cli = remoteHostCli();
const file = (...names: string[]) => join(cli.paths.dir, ...names);
const key = (name = "first") => file(".ssh", `${name}.pub`);
const copies = () => Bun.file(file("copies")).exists();
const publicKey = "ssh-ed25519 AAAATEST private-comment\n";
const fingerprint = `SHA256:${"A".repeat(43)}`;

beforeEach(async () => {
  // Restrict PATH to local fixtures, including when a helper is absent.
  for (const name of ["node", "python3"]) {
    const tool = Bun.which(name);
    if (!tool) throw new Error(`Missing ${name}`);
    await symlink(tool, file(name));
  }
  await mkdir(file(".ssh"));
  await writeFile(key(), publicKey);
  await writeFile(
    file("ssh-keygen"),
    `#!/usr/bin/env node
const args=process.argv.slice(2);
if(args.slice(0,4).join(" ")!=="-l -E sha256 -f") process.exit(2);
const id=args.at(-1).endsWith("second.pub")?"B":"A";
console.log("256 SHA256:"+id.repeat(43)+" private-comment (ED25519)");
const fs = require("node:fs");
if(process.env.FAKE_CHANGED_KEY) fs.writeFileSync(args.at(-1),"invalid");
if(process.env.FAKE_LOST_MASTER) fs.rmSync(process.env.FAKE_ROOT+"/master-pi5",{force:true});
`,
    { mode: 0o700 },
  );
  await writeFile(
    file("ssh-copy-id"),
    `#!/usr/bin/env node
require("node:fs").writeFileSync(process.env.FAKE_ROOT+"/copies",JSON.stringify(process.argv.slice(2)));
console.log("private-helper-output");
if(process.env.FAKE_ALREADY) console.error("All keys were skipped because they already exist.");
if(process.env.FAKE_COPY_FAILED) process.exit(1);
`,
    { mode: 0o700 },
  );
});

async function connect(
  flags: string[] = [],
  env: NodeJS.ProcessEnv = {},
  answer?: string,
) {
  const result = await cli.invoke(
    ["hosts", "connect", "a", "--no-check", "--json", ...flags],
    {
      PATH: cli.paths.dir,
      FAKE_METHOD: "password",
      SSH_AUTH_SOCK: undefined,
      ...env,
    },
    undefined,
    answer,
  );
  expect(result.err + result.out).not.toMatch(
    /private-comment|AAAATEST|private-helper-output/,
  );
  expect(result.out, result.err).toBeTruthy();
  return { ...result, ...JSON.parse(result.out) };
}

test.each(["", "n"])(
  "password login requires affirmative consent (%j)",
  async (answer) => {
    const result = await connect([], {}, answer);
    expect(result.err).toContain(fingerprint);
    expect(result.err).toContain("pi5 with ssh-copy-id? [y/N]");
    expect(result.keySetup).toEqual({ status: "skipped" });
    expect(await copies()).toBe(false);
  },
);

test("no terminal or no evidence of an interactive login never selects a default key", async () => {
  for (const flags of [[], ["--copy-key"]]) {
    expect((await connect(flags)).keySetup.status).toBe("skipped");
  }
  expect(await copies()).toBe(false);
});

test("key login does not prompt for copying another key", async () => {
  const result = await connect([], { FAKE_METHOD: "publickey" }, "y");
  expect(result.err).not.toContain("Copy public key");
  expect(await copies()).toBe(false);
});

test("select a fingerprint and retain the user's SSH alias, port and jump configuration", async () => {
  const alias = "build-via-jump";
  await cli.localConfig({ a: host(alias) });
  await writeFile(
    file(".ssh", "config"),
    `Host ${alias}\n  Port 2222\n  User dev\n  ProxyJump relay\n`,
  );
  await writeFile(key("second"), publicKey);
  const result = await connect(["--copy-key"], { FAKE_JUMP: "1" }, "2\nyes");
  expect(result.err).toContain(fingerprint);
  expect(result.err).toContain(`SHA256:${"B".repeat(43)}`);
  expect(result.err).toContain(alias);
  expect(result.keySetup).toEqual({ status: "verified" });
  const argv = JSON.parse(await readFile(file("copies"), "utf8"));
  expect(argv.slice(0, 2)).toEqual(["-i", key("second")]);
  expect(argv.at(-1)).toBe(alias);
  expect(argv.join(" ")).toContain("ControlPath=");
  expect(argv).not.toContain("-F");
  const calls = (await readFile(file("calls"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const verify = calls.at(-1);
  expect(verify.slice(-3)).toEqual(["--", alias, "true"]);
  expect(verify).toContain("ControlPath=none");
  expect(verify).toContain("BatchMode=yes");
  expect(verify).toContain("IdentitiesOnly=yes");
  expect(verify).toContain("PreferredAuthentications=publickey");
  expect(verify).not.toContain("-F");
});
test("an explicitly named existing key still needs fresh verification", async () => {
  const result = await connect(["--copy-key", key()], { FAKE_ALREADY: "1" });
  expect(result.code).toBe(0);
  expect(result.keySetup).toEqual({ status: "verified" });
  expect(JSON.parse(await readFile(file("copies"), "utf8"))).toContain(
    "BatchMode=yes",
  );
});
test.each(["mfa", "different", "ambiguous"])(
  "fail closed on inconclusive key evidence (%s)",
  async (mode) => {
    const result = await connect(["--copy-key", key()], { FAKE_VERIFY: mode });
    expect(result.status).toBe("connected");
    expect(result.keySetup).toMatchObject({
      status: "unverified",
      errorCode: "key_login_unverified",
    });
  },
);
test("missing helper names the selected public key and a manual alternative", async () => {
  await rm(file("ssh-copy-id"));
  const result = await connect(["--copy-key", key()]);
  expect(result.keySetup).toMatchObject({
    status: "failed",
    errorCode: "copy_id_unavailable",
  });
  expect(result.keySetup.hint).toContain(key());
  expect(result.keySetup.hint).toContain("administrator");
});
test("refuse a multi-key file without invoking ssh-copy-id", async () => {
  await writeFile(key(), publicKey.repeat(2));
  const result = await connect(["--copy-key", key()]);
  expect(result.keySetup.status).toBe("failed");
  expect(await copies()).toBe(false);
});

test.each(["FAKE_CHANGED_KEY", "FAKE_LOST_MASTER"])(
  "a changed prerequisite prevents the copy (%s)",
  async (env) => {
    const result = await connect(["--copy-key", key()], { [env]: "1" }, "yes");
    expect(result.keySetup.status).toBe("failed");
    expect(await copies()).toBe(false);
  },
);
test("a failed copy keeps transport success separate and skips verification", async () => {
  const result = await connect(["--copy-key", key()], {
    FAKE_COPY_FAILED: "1",
  });
  expect(result.code).toBe(1);
  expect(result.status).toBe("connected");
  expect(result.keySetup).toEqual({
    status: "failed",
    errorCode: "key_copy_failed",
  });
  expect(await readFile(file("calls"), "utf8")).not.toContain(
    "PreferredAuthentications",
  );
});

test("helper receives no shell expansions or multiple choices", async () => {
  const unsafe = key("bad$name");
  await writeFile(unsafe, publicKey);
  const result = await connect(["--copy-key", unsafe]);
  expect(result.keySetup.status).toBe("failed");
  expect(await copies()).toBe(false);
});
