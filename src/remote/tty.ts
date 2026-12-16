// Finds the caller terminal for explicit SSH authentication prompts.
import { readlink } from "node:fs/promises";

export async function ttyName() {
  if (!process.stdin.isTTY) return null;
  const path = await readlink("/proc/self/fd/0");
  if (!/^\/dev\/(?:pts\/\d+|tty\d*)$/.test(path))
    throw new Error("Could not identify the terminal for SSH authentication");
  return path;
}
