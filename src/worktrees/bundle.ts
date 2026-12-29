// Bundle only a pinned commit. A disposable ref namespace keeps caller refs
// and FETCH_HEAD untouched even if the transfer fails.
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { DispatchError } from "../dispatch-error.ts";
import { repositoryGit } from "./repository-git.ts";
import { repositoryId } from "./repository-owner.ts";

const messages = {
  repo_local_ref_missing: "Choose a repository and an existing commit.",
  repo_source_incomplete:
    "Fetch the full history locally (git fetch --unshallow) and check for missing objects.",
  repo_object_format_unsupported: "Git object formats do not match.",
  repo_transfer_incomplete:
    "Incomplete repository transfer. Retry with the same request ID.",
  repo_result_unavailable:
    "No pinned result available in the selected session scope.",
  repo_result_ref_conflict:
    "The destination result ref already names a different object.",
  repo_wrong_destination: "Choose a repository containing the dispatch base.",
};
export function fail(
  code: keyof typeof messages = "repo_transfer_incomplete",
): never {
  throw new DispatchError(`${code}: ${messages[code]}`, { code });
}
export type Commit = { oid: string; objectFormat: "sha1" | "sha256" };
export type Source = Commit & { id: string; sourceDirty: boolean };
export function validateCommit(commit: Commit) {
  if (!["sha1", "sha256"].includes(commit.objectFormat))
    fail("repo_object_format_unsupported");
  if (
    typeof commit.oid !== "string" ||
    !/^[a-f0-9]+$/.test(commit.oid) ||
    commit.oid.length !== (commit.objectFormat === "sha1" ? 40 : 64)
  )
    fail();
}
export async function git(cwd: string, ...args: string[]) {
  return (await repositoryGit(cwd, args, { transfer: true })).trim();
}
export async function format(cwd: string) {
  const value = await git(cwd, "rev-parse", "--show-object-format");
  if (value !== "sha1" && value !== "sha256")
    fail("repo_object_format_unsupported");
  return value;
}
export async function cacheId(cwd: string, oid: string) {
  const root = (await git(cwd, "rev-list", "--max-parents=0", oid))
    .split("\n")
    .sort()[0];
  if (!root) fail();
  return repositoryId(root);
}
export async function source(cwd: string, ref: string): Promise<Source> {
  const oid = await git(
    cwd,
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${ref}^{commit}`,
  ).catch(() => fail("repo_local_ref_missing"));
  const objectFormat = await format(cwd);
  validateCommit({ oid, objectFormat });
  if (
    (await git(cwd, "rev-parse", "--is-shallow-repository")) === "true" ||
    (await git(
      cwd,
      "config",
      "--get-regexp",
      "^(extensions.partialclone|remote\\..*\\.promisor)$",
    ).catch(() => ""))
  )
    fail("repo_source_incomplete");
  const id = await cacheId(cwd, oid).catch(() =>
    fail("repo_source_incomplete"),
  );
  const sourceDirty =
    (await git(cwd, "rev-parse", "--is-bare-repository")) === "false" &&
    !!(await git(
      cwd,
      "--no-optional-locks",
      "status",
      "--porcelain",
      "--untracked-files=normal",
    ));
  return { id, oid, objectFormat, sourceDirty };
}
export async function scratch<T>(fn: (path: string) => Promise<T>) {
  const dir = await mkdtemp(join(tmpdir(), "taube-bundle-"));
  try {
    return await fn(join(dir, "objects.bundle"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
const bundleRef = "refs/taube/transfer";
export async function bundle(
  cwd: string,
  file: string,
  commit: Commit,
  known: string[],
) {
  validateCommit(commit);
  const temp = `${file}.git`;
  const objects = await git(
    cwd,
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    "objects",
  );
  if (/[\r\n]/.test(objects)) fail();
  await git(
    cwd,
    "init",
    "--bare",
    "--template=",
    `--object-format=${commit.objectFormat}`,
    temp,
  );
  await writeFile(join(temp, "objects/info/alternates"), `${objects}\n`);
  await git(temp, "update-ref", bundleRef, commit.oid);
  const exclude: string[] = [];
  for (const oid of known.slice(0, 32)) {
    validateCommit({ ...commit, oid });
    if (
      oid !== commit.oid &&
      (await git(temp, "merge-base", "--is-ancestor", oid, commit.oid).then(
        () => true,
        () => false,
      ))
    )
      exclude.push(`^${oid}`);
  }
  await git(temp, "bundle", "create", file, bundleRef, ...exclude).catch(() =>
    fail("repo_source_incomplete"),
  );
}
export async function importBundle(cwd: string, file: string, commit: Commit) {
  validateCommit(commit);
  if ((await format(cwd)) !== commit.objectFormat)
    fail("repo_object_format_unsupported");
  try {
    const heads = await git(cwd, "bundle", "list-heads", file);
    if (heads !== `${commit.oid} ${bundleRef}`) fail();
    await git(cwd, "bundle", "verify", file);
    await git(
      cwd,
      "fetch",
      "--no-write-fetch-head",
      "--no-tags",
      "--no-recurse-submodules",
      "--",
      file,
      bundleRef,
    );
    if ((await git(cwd, "cat-file", "-t", commit.oid)) !== "commit") fail();
  } catch {
    fail();
  }
}
export async function receive(stream: Readable, path: string) {
  let size = 0;
  const limit = new Transform({
    transform(chunk: Buffer, _encoding, next) {
      size += chunk.length;
      if (size > 4 * 1024 ** 3) return next(new Error("Bundle too large"));
      next(null, chunk);
    },
  });
  await pipeline(
    stream,
    limit,
    createWriteStream(path, { mode: 0o600, flags: "wx" }),
    { signal: AbortSignal.timeout(600000) },
  ).catch(() => fail());
}
export async function send(file: string) {
  await pipeline(createReadStream(file), process.stdout, {
    end: false,
    signal: AbortSignal.timeout(600000),
  });
}
