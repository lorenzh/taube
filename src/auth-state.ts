import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { taubeHome } from "./home.ts";
import { withFileLock } from "./session-lease.ts";
import { publishJson } from "./sessions.ts";
import type { Target } from "./targets.ts";

export type AuthState =
  | "authenticated"
  | "unauthenticated"
  | "not_required"
  | "unknown";
type AuthMethod = "auth/status" | "session/new" | "dispatch";
type Observation = {
  authenticated: boolean | null;
  checkedAt: string | null;
  authState: AuthState;
  method: AuthMethod | null;
};
export type AuthEvidence = Observation & {
  checkStatus: "ok" | "failed" | "never_checked";
  previous?: Observation;
  errorCode?: "adapter_auth_required" | "auth_check_failed";
};

function observation(value: Partial<Observation>): Observation {
  const { checkedAt, method, authenticated, authState } = value;
  const valid =
    typeof checkedAt === "string" && Number.isFinite(Date.parse(checkedAt));
  const state =
    valid &&
    ((authenticated === true &&
      (authState === "authenticated" || authState === "not_required")) ||
      (authenticated === false && authState === "unauthenticated"))
      ? authState
      : "unknown";
  return {
    authState: state,
    authenticated: state === "unknown" ? null : state !== "unauthenticated",
    method:
      method === "auth/status" ||
      method === "session/new" ||
      method === "dispatch"
        ? method
        : null,
    checkedAt: valid ? checkedAt : null,
  };
}

// Only copy known fields, including when a receiver sends a previous observation.
export function authEvidence(value: Partial<AuthEvidence>): AuthEvidence {
  const failed =
    value.checkStatus !== undefined &&
    value.checkStatus !== "ok" &&
    value.checkStatus !== "never_checked";
  const result = observation(
    failed || value.checkStatus === "never_checked"
      ? { ...value, authenticated: null }
      : value,
  );
  const status = result.checkedAt ? "ok" : "never_checked";
  return {
    ...result,
    checkStatus: failed ? "failed" : status,
    ...(failed && { errorCode: "auth_check_failed" }),
    ...(result.authenticated === false && {
      errorCode: "adapter_auth_required",
    }),
    ...(value.previous && { previous: observation(value.previous) }),
  };
}

async function readCachedAuth(
  target: string,
  registryId?: string,
): Promise<AuthEvidence> {
  const path = join(taubeHome(), "auth", `${target}.json`);
  let contents: string;
  try {
    contents = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      if (registryId && registryId !== target)
        return readCachedAuth(registryId);
      return authEvidence({});
    }
    throw error;
  }
  try {
    const { authenticated, checkedAt, state, method, previous, checkStatus } =
      JSON.parse(contents);
    if (
      (typeof authenticated === "boolean" || authenticated === null) &&
      typeof checkedAt === "string" &&
      Number.isFinite(Date.parse(checkedAt))
    ) {
      const legacy = authenticated ? "authenticated" : "unauthenticated";
      return authEvidence({
        authenticated,
        checkedAt,
        method,
        previous,
        checkStatus,
        authState: state ?? legacy,
      });
    }
  } catch {
    // Report cache damage without printing its contents.
  }
  throw new Error(`Invalid authentication cache for ${target}.`);
}

export async function readAuth(target: Target["id"], registryId?: string) {
  const auth = await readCachedAuth(target, registryId);
  return {
    ...auth,
    authenticated: auth.checkedAt ? auth.authenticated : false,
  };
}

export async function invalidateHostStatus() {
  await rm(join(taubeHome(), "host-status.json"), { force: true });
}

export async function recordAuth(
  target: Target["id"],
  state: AuthState,
  method: AuthMethod | null,
  {
    registryId,
    checkedAt = new Date().toISOString(),
    failed = false,
  }: { registryId?: string; checkedAt?: string; failed?: boolean } = {},
) {
  const directory = join(taubeHome(), "auth");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const result = {
    authenticated: state === "unknown" ? null : state !== "unauthenticated",
    state,
    method,
    checkedAt,
  };
  const path = join(directory, `${target}.json`);
  // Check and dispatch timestamps precede the ACP request, never its teardown.
  await withFileLock(`${path}.lock`, async () => {
    const prior = await readCachedAuth(target, registryId).catch(
      () => undefined,
    );
    if (prior?.checkedAt && Date.parse(prior.checkedAt) > Date.parse(checkedAt))
      return;
    let previous = prior?.checkedAt ? observation(prior) : undefined;
    if (prior?.checkStatus === "failed") previous = prior.previous;
    // Legacy readers require a boolean even for an inconclusive probe.
    await publishJson(path, {
      ...result,
      authenticated:
        result.authenticated ?? (!failed && (previous?.authenticated ?? false)),
      ...(failed && { checkStatus: "failed", previous }),
    });
    await invalidateHostStatus();
  });
  return result;
}
