import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { taubeHome } from "./home.ts";
import type { Target } from "./targets.ts";

type AuthState =
  | "authenticated"
  | "unauthenticated"
  | "not_required"
  | "unknown";
type AuthMethod = "auth/status" | "session/new" | "dispatch";

async function readCachedAuth(
  target: Target["id"],
  registryId?: string,
): Promise<{
  authenticated: boolean | null;
  checkedAt: string | null;
  state?: string;
}> {
  const path = join(taubeHome(), "auth", `${target}.json`);
  let contents: string;
  try {
    contents = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      if (registryId && registryId !== target)
        return readCachedAuth(registryId);
      return { authenticated: false, checkedAt: null };
    }
    throw error;
  }
  try {
    const { authenticated, checkedAt, state } = JSON.parse(contents);
    if (
      (typeof authenticated === "boolean" || authenticated === null) &&
      typeof checkedAt === "string" &&
      Number.isFinite(Date.parse(checkedAt))
    )
      return { authenticated, checkedAt, state };
  } catch {
    // Report cache damage without printing its contents.
  }
  throw new Error(`Invalid authentication cache for ${target}.`);
}

export async function readAuth(target: Target["id"], registryId?: string) {
  const { authenticated, checkedAt, state } = await readCachedAuth(
    target,
    registryId,
  );
  return {
    authenticated: state === "unknown" ? null : authenticated,
    checkedAt,
  };
}

export async function recordAuth(
  target: Target["id"],
  state: AuthState,
  method: AuthMethod,
  registryId?: string,
) {
  const directory = join(taubeHome(), "auth");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const result = {
    authenticated: state === "unknown" ? null : state !== "unauthenticated",
    state,
    method,
    checkedAt: new Date().toISOString(),
  };
  const path = join(directory, `${target}.json`);
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    // Older readers require a boolean and default to false without a cache.
    // A damaged previous cache counts as missing, so a check repairs it.
    const authenticated =
      result.authenticated ??
      (await readCachedAuth(target, registryId).catch(() => undefined))
        ?.authenticated ??
      false;
    await writeFile(temporary, JSON.stringify({ ...result, authenticated }), {
      mode: 0o600,
      flag: "wx",
    });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
  return result;
}
