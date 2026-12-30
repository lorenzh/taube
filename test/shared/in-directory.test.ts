import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  DirectoryChanged,
  inDirectory,
} from "../../src/shared/in-directory.ts";

let root: string;
beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "in-directory-")));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function pinned(name: string) {
  const path = join(root, name);
  mkdirSync(path);
  const { dev, ino } = lstatSync(path, { bigint: true });
  return { path, dev, ino };
}

test("inDirectory runs the operation inside the directory and restores cwd", () => {
  const before = process.cwd();
  const directory = pinned("store");
  expect(inDirectory(directory, () => process.cwd())).toBe(directory.path);
  expect(process.cwd()).toBe(before);
});

test("inDirectory restores cwd when the operation throws", () => {
  const before = process.cwd();
  const failure = new Error("operation failed");
  expect(() =>
    inDirectory(pinned("store"), () => {
      throw failure;
    }),
  ).toThrow(failure);
  expect(process.cwd()).toBe(before);
});

test("a replaced directory is refused before the operation runs", () => {
  const before = process.cwd();
  const directory = pinned("store");
  renameSync(directory.path, join(root, "moved"));
  mkdirSync(directory.path);
  let ran = false;
  expect(() =>
    inDirectory(directory, () => {
      ran = true;
    }),
  ).toThrow(DirectoryChanged);
  expect(ran).toBe(false);
  expect(process.cwd()).toBe(before);
});

test("a symlink to the moved directory is refused", () => {
  const directory = pinned("store");
  const moved = join(root, "moved");
  renameSync(directory.path, moved);
  symlinkSync(moved, directory.path);
  expect(() => inDirectory(directory, () => 1)).toThrow(DirectoryChanged);
});

test("a removed directory is reported as DirectoryChanged", () => {
  const directory = { ...pinned("store"), label: "Submission directory" };
  rmSync(directory.path, { recursive: true });
  let caught: unknown;
  try {
    inDirectory(directory, () => 1);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(DirectoryChanged);
  expect((caught as Error).message).toBe("Submission directory disappeared.");
});

// Lines of a source file that change the process working directory.
function chdirCalls(text: string) {
  return text
    .split("\n")
    .flatMap((line, index) => (/\bchdir\s*\(/.test(line) ? [index + 1] : []));
}

test("only shared/in-directory.ts changes the working directory in src", () => {
  const repo = resolve(import.meta.dir, "../..");
  const found = [...new Bun.Glob("src/**/*.ts").scanSync(repo)]
    .filter((path) => path !== "src/shared/in-directory.ts")
    .sort()
    .flatMap((path) =>
      chdirCalls(readFileSync(join(repo, path), "utf8")).map(
        (line) =>
          `${path}:${line} calls chdir. Use inDirectory from src/shared/in-directory.ts.`,
      ),
    );
  expect(found).toEqual([]);
  expect(chdirCalls("\nprocess.chdir(path);")).toEqual([2]);
});
