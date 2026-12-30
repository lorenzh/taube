// Runs a synchronous operation inside a directory whose identity was checked,
// so that a swapped path cannot redirect relative file access.
import { realpathSync, statSync } from "node:fs";

// `path` is the resolved absolute path; `dev` and `ino` identify the directory.
export type PinnedDirectory = {
  path: string;
  dev: bigint;
  ino: bigint;
  label?: string;
};

export class DirectoryChanged extends Error {}

function enter(directory: PinnedDirectory, label: string) {
  try {
    process.chdir(directory.path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      throw new DirectoryChanged(`${label} disappeared.`, { cause: error });
    throw error;
  }
}

// Node has no portable openat or unlinkat, so the working directory serves as
// the directory handle. `operation` must be synchronous and use only relative
// names; no other JS callback runs with this cwd.
export function inDirectory<T>(
  directory: PinnedDirectory,
  operation: () => T,
): T {
  const label = directory.label ?? "Directory";
  const previous = process.cwd();
  enter(directory, label);
  try {
    const here = statSync(".", { bigint: true });
    if (
      here.dev !== directory.dev ||
      here.ino !== directory.ino ||
      realpathSync.native(".") !== directory.path
    )
      throw new DirectoryChanged(`${label} changed.`);
    return operation();
  } finally {
    process.chdir(previous);
  }
}
