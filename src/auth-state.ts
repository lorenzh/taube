import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { taubeHome } from "./home.ts";
import type { Target } from "./targets.ts";

export async function readAuth(
  target: Target["id"],
  registryId?: string,
): Promise<{ authenticated: boolean; checkedAt: string | null }> {
  const path = join(taubeHome(), "auth", `${target}.json`);
  let contents: string;
  try {
    contents = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      if (registryId && registryId !== target) return readAuth(registryId);
      return { authenticated: false, checkedAt: null };
    }
    throw error;
  }
  try {
    const { authenticated, checkedAt } = JSON.parse(contents);
    if (
      typeof authenticated === "boolean" &&
      typeof checkedAt === "string" &&
      Number.isFinite(Date.parse(checkedAt))
    )
      return { authenticated, checkedAt };
  } catch {
    // Report cache damage without printing its contents.
  }
  throw new Error(`Invalid authentication cache for ${target}.`);
}

export async function recordAuth(target: Target["id"], authenticated: boolean) {
  const directory = join(taubeHome(), "auth");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const result = { authenticated, checkedAt: new Date().toISOString() };
  const path = join(directory, `${target}.json`);
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(result), {
      mode: 0o600,
      flag: "wx",
    });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
  return result;
}
