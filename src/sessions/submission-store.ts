import {
  type BigIntStats,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { taubeHome } from "../home.ts";

const digest = /^[a-f0-9]{64}$/;
type Directory = { path: string; identity: BigIntStats };

function identify(path: string, relative = path): Directory {
  const identity = lstatSync(relative, { bigint: true });
  if (!identity.isDirectory()) throw new Error("Unsafe submission directory.");
  return { path, identity };
}

// Node does not expose openat. Use only synchronous relative operations while
// the process is in the checked directory so a parent swap cannot redirect I/O.
function inDirectory<T>(
  { path, identity: expected }: Directory,
  operation: () => T,
): T {
  const previous = process.cwd();
  process.chdir(path);
  try {
    const actual = lstatSync(".", { bigint: true });
    if (
      actual.dev !== expected.dev ||
      actual.ino !== expected.ino ||
      realpathSync.native(".") !== path
    )
      throw new Error("Submission directory changed.");
    return operation();
  } finally {
    process.chdir(previous);
  }
}

function createDirectory(name: string) {
  try {
    mkdirSync(name, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

function submissionParent(session: string, create: boolean) {
  if (create) mkdirSync(taubeHome(), { recursive: true, mode: 0o700 });
  const home = identify(realpathSync.native(taubeHome()));
  const submissions = inDirectory(home, () => {
    if (create) createDirectory("submissions");
    return identify(join(home.path, "submissions"), "submissions");
  });
  return inDirectory(submissions, () => {
    if (create) createDirectory(session);
    return identify(join(submissions.path, session), session);
  });
}

function removeFiles() {
  const entries = readdirSync(".");
  if (entries.some((name) => name !== "manifest.json" && !digest.test(name)))
    throw new Error("Unexpected attachment submission entry.");
  for (const name of entries) if (name !== "manifest.json") unlinkSync(name);
  if (entries.includes("manifest.json")) unlinkSync("manifest.json");
}

export function writeSubmission(
  session: string,
  id: string,
  manifest: string,
  payloads: Map<string, Buffer>,
) {
  const parent = submissionParent(session, true);
  const directory = inDirectory(parent, () => {
    mkdirSync(id, { mode: 0o700 });
    return identify(join(parent.path, id), id);
  });
  try {
    inDirectory(directory, () => {
      // Preserve proof of submitter ownership if it dies during a payload write.
      writeFileSync("manifest.json", manifest, { flag: "wx", mode: 0o600 });
      for (const [name, bytes] of payloads)
        writeFileSync(name, bytes, { flag: "wx", mode: 0o600 });
      if (realpathSync.native(".") !== directory.path)
        throw new Error("Submission directory changed during staging.");
    });
  } catch (error) {
    try {
      removeDirectory(parent, directory, id);
    } catch {
      /* Leave uncertain ownership for prune. */
    }
    throw error;
  }
}

function removeDirectory(parent: Directory, directory: Directory, id: string) {
  inDirectory(directory, removeFiles);
  inDirectory(parent, () => {
    const current = lstatSync(id, { bigint: true });
    const expected = directory.identity;
    if (current.dev !== expected.dev || current.ino !== expected.ino)
      throw new Error("Submission directory changed during cleanup.");
    rmdirSync(id);
  });
}

export function unlinkSubmission(session: string, id: string) {
  const parent = submissionParent(session, false);
  const directory = inDirectory(parent, () =>
    identify(join(parent.path, id), id),
  );
  removeDirectory(parent, directory, id);
}
