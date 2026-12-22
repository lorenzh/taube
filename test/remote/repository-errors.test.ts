import { expect, test } from "bun:test";
import { symlink } from "node:fs/promises";
import { join } from "node:path";
import { repositoryResponse } from "../../src/commands/remote-relay.ts";
import { host, remoteHostCli } from "../fixtures/remote-host-cli.ts";
import { useCliTestTimeout } from "../fixtures/timeouts.ts";

useCliTestTimeout();
const { paths, invoke, localConfig, receiver } = remoteHostCli();
const secret = "PRIVATE_REPOSITORY_286";

function remoteRequest(url: string, settings = {}) {
  return {
    TAUBE_REMOTE_REQUEST: JSON.stringify({
      defaults: {},
      repository: { url, ref: "main" },
      ...settings,
    }),
  };
}

test("receiver rejects repository URLs with one safe dispatch preflight receipt", async () => {
  for (const [url, code] of [
    [
      `https://user:${secret}@example.invalid/private`,
      "repo_url_has_credentials",
    ],
    [`-${secret}`, "repo_url_invalid"],
    [`ext::${secret}`, "repo_transport_denied"],
  ]) {
    const result = await invoke(
      ["dispatch", "fixture", "--output", "json"],
      remoteRequest(url),
    );
    expect(result.code).toBe(1);
    expect(result.out + result.err).not.toContain(secret);
    expect(result.out + result.err).not.toContain("example.invalid");
    expect(JSON.parse(result.out)).toMatchObject({
      status: "failed",
      exitCode: 1,
      sessionId: null,
      promptDelivered: false,
      errorCode: code,
      failure: { code },
      resultFile: null,
      text: "",
    });
  }
});

test("receiver honors forwarded JSON defaults and explicit text output", async () => {
  const request = remoteRequest(`https://example.invalid/repo?sig=${secret}`, {
    defaults: { output: "json" },
  });
  const json = await invoke(["dispatch", "fixture"], request);
  expect(json.code).toBe(1);
  expect(JSON.parse(json.out).failure.code).toBe("repo_url_has_credentials");
  const text = await invoke(["dispatch", "fixture", "--output=text"], request);
  expect(text.code).toBe(1);
  expect(text.out).toBe("");
  expect(text.err).toContain("taube: repo_url_has_credentials");
  expect(text.err).not.toContain(secret);
});

test("replay dispatch uses the resolved output for receiver preflight", async () => {
  const result = await invoke(
    ["_replay-dispatch", "fixture"],
    remoteRequest(`ext::${secret}`, {
      resolved: { values: { output: "json" } },
    }),
  );
  expect(result.code).toBe(1);
  expect(JSON.parse(result.out).errorCode).toBe("repo_transport_denied");
  expect(result.out + result.err).not.toContain(secret);
});

const name = "build-286";
const destination = "launcher-no-git";
const fix = { argv: ["taube", "hosts", "check", name], runOn: "local" };

test("dispatch takes the repair command from the caller's selection", async () => {
  const result = await repositoryResponse(name)({
    sessionId: null,
    failure: { code: "git_missing" },
    host: "untrusted",
    fix: { argv: ["untrusted"], runOn: "host" },
    error: "Run taube hosts check NAME on the caller.",
  });
  expect(result).toMatchObject({ fix });
  expect(JSON.stringify(result)).not.toContain("check NAME");
});

async function missingGit() {
  // The fake SSH launcher restricts PATH to the receiver directory.
  await receiver(destination);
  const node = Bun.which("node");
  if (!node) throw new Error("Missing test runtime");
  await symlink(node, join(paths.dir, destination, "node"));
  await localConfig({ [name]: host(destination) });
  return [join(paths.dir, "source"), "--ref", "main", "--host", name];
}

test("receiver never turns an invalid host into a Git repair command", async () => {
  const [url] = await missingGit();
  const bin = join(paths.dir, destination);
  const result = await invoke(
    ["dispatch", "fixture", "--prompt", "test", "--output=json"],
    {
      PATH: bin,
      LOSOFT_TAUBE_HOME: bin,
      ...remoteRequest(url, {
        repository: { url, ref: "main", host: `bad;${secret}` },
      }),
    },
  );
  expect(result.code).toBe(1);
  expect(result.out + result.err).not.toContain(secret);
  expect(JSON.parse(result.out)).toMatchObject({
    failure: { code: "git_missing" },
    fix: {
      command: null,
      message: expect.stringContaining("hosts check NAME"),
    },
  });
});

test("repository checks show the caller's host check for missing Git", async () => {
  const args = ["repositories", "check", ...(await missingGit())];
  const result = await invoke([...args, "--json"]);
  expect(result.code, result.err).toBe(1);
  expect(JSON.parse(result.out)).toMatchObject({
    host: name,
    errorCode: "git_missing",
    fix,
  });
  const text = await invoke(args);
  expect(text.code).toBe(1);
  expect(text.err).toContain(fix.argv.join(" "));
  expect(text.err).not.toContain("check NAME");
});

test("repository dispatch reports the configured host check when Git is missing", async () => {
  const args = [
    "dispatch",
    "fixture",
    "--prompt",
    "test",
    "--repo",
    ...(await missingGit()),
  ];
  for (const flags of [[], ["--detach"]]) {
    const result = await invoke([...args, "--output=json", ...flags]);
    expect(result.code, result.err).toBe(1);
    expect(JSON.parse(result.out)).toMatchObject({
      host: name,
      sessionId: null,
      promptDelivered: false,
      failure: { code: "git_missing" },
      fix,
    });
  }
  const text = await invoke(args);
  expect(text.code).toBe(1);
  expect(text.err).toContain(fix.argv.join(" "));
  expect(text.err).not.toContain("check NAME");
});
