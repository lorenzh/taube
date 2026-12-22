import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { promisify } from "node:util";
export async function playGit(action: unknown) {
  if (action === "dirty") await writeFile("uncommitted.txt", "test");
  if (action === "commit" || action === "detach") {
    const git = promisify(execFile);
    if (action === "detach") await git("git", ["checkout", "--detach"]);
    await git("git", [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--allow-empty",
      "--no-gpg-sign",
      "-m",
      randomUUID(),
    ]);
  }
}
