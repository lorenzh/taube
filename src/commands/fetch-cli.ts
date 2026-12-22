import { resolve } from "node:path";
import { readConfig } from "../dispatch-defaults.ts";
import { DispatchError } from "../dispatch-error.ts";
import { describe } from "../host-status.ts";
import {
  claimFrom,
  type Destination,
  exchange,
  release,
} from "../remote/bundle-relay.ts";
import { bindSshHost } from "../ssh.ts";
import {
  type Commit,
  fail,
  format,
  git,
  importBundle,
  scratch,
  validateCommit,
} from "../worktrees/bundle.ts";
import { parseCommandArgs } from "./parse-args.ts";

async function install(
  cwd: string,
  ref: string,
  commit: Commit,
  download: (file: string) => Promise<unknown>,
) {
  if (await git(cwd, "symbolic-ref", "-q", ref).catch(() => ""))
    fail("repo_result_ref_conflict");
  const current = () => git(cwd, "rev-parse", "--verify", ref).catch(() => "");
  const existing = await current();
  if (existing && existing !== commit.oid) fail("repo_result_ref_conflict");
  if (
    !existing ||
    (await git(cwd, "cat-file", "-t", commit.oid).catch(() => "")) !== "commit"
  ) {
    await scratch(async (file) => {
      await download(file);
      await importBundle(cwd, file, commit);
    });
    await git(
      cwd,
      "update-ref",
      "--no-deref",
      ref,
      commit.oid,
      "0".repeat(commit.oid.length),
    ).catch(async () => {
      if ((await current()) !== commit.oid) fail("repo_result_ref_conflict");
    });
  }
  if ((await current()) !== commit.oid) fail("repo_result_ref_conflict");
}
async function collect(
  dest: Destination,
  sessionId: string,
  cwd: string,
  dispatcher?: string,
) {
  const request = { sessionId, dispatcher };
  const metadata = await exchange(dest, "result", request);
  const claim = claimFrom(metadata);
  try {
    const { oid, objectFormat, base } = metadata;
    if (
      typeof oid !== "string" ||
      typeof base !== "string" ||
      (objectFormat !== "sha1" && objectFormat !== "sha256")
    )
      fail();
    validateCommit({ oid, objectFormat });
    validateCommit({ oid: base, objectFormat });
    if (
      (await format(cwd).catch(() => fail("repo_wrong_destination"))) !==
      objectFormat
    )
      fail("repo_object_format_unsupported");
    if ((await git(cwd, "cat-file", "-t", base).catch(() => "")) !== "commit")
      fail("repo_wrong_destination");
    const localRef = `refs/taube/results/${sessionId}`;
    const pinned = { ...request, claim, oid };
    await install(cwd, localRef, { oid, objectFormat }, (file) =>
      exchange(dest, "download", pinned, file),
    );
    const ack = await exchange(dest, "ack", pinned);
    if (!ack.ok) fail();
    return { host: dest.host, sessionId, oid, localRef };
  } catch (error) {
    await release(dest, claim);
    throw error;
  }
}
export async function fetchCommand(args: string[]) {
  const { values, positionals } = parseCommandArgs({
    args,
    allowPositionals: true,
    options: {
      host: { type: "string" },
      into: { type: "string" },
      json: { type: "boolean" },
      dispatcher: { type: "string" },
    },
  });
  const { host, into, json, dispatcher } = values;
  const { hosts = {} } = await readConfig();
  if (
    !host ||
    !Object.hasOwn(hosts, host) ||
    positionals.length !== 1 ||
    !/^[-\w]+$/.test(positionals[0])
  )
    throw new Error(
      "Usage: taube sessions fetch ID --host NAME [--into DIR] [--json]",
    );
  try {
    const config = await bindSshHost(hosts[host]);
    const info = await describe(host, config);
    if (!("repoLocal" in info && info.repoLocal))
      throw new DispatchError("host_too_old", { code: "host_too_old" });
    const receipt = await collect(
      { host, config },
      positionals[0],
      resolve(into ?? "."),
      dispatcher,
    );
    console.log(
      json
        ? JSON.stringify(receipt)
        : `Fetched ${receipt.oid}. To merge, run git merge ${receipt.localRef}`,
    );
    return 0;
  } catch (error) {
    if (!json || !(error instanceof DispatchError)) throw error;
    console.log(
      JSON.stringify({
        host,
        sessionId: positionals[0],
        errorCode: error.failure.code,
        error: error.message,
      }),
    );
    return 1;
  }
}
