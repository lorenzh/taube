// The hot probe reads metadata and previously published measurements only.
// Explicit inventory has a separate budget and never adopts an old cache.
import { lstat, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { SessionRecord } from "../contract.ts";
import { taubeHome } from "../home.ts";
import { listSessions, publishJson } from "../sessions.ts";
import { errorMessage } from "../shared/errors.ts";
import { isRecord } from "../shared/record.ts";
import { repositoryRefs } from "./repository-evidence.ts";
import { redactRepositoryUrl } from "./repository-git.ts";
import { readRepository, repositoryPath } from "./repository-owner.ts";
import {
  boundedMap,
  directoryIdentity,
  directoryNames,
  mountPoints,
  scanRepository,
  smallFile,
} from "./repository-scan.ts";

export const repositoryKey = /^[0-9a-f]{64}$/;
export type RepositoryDetail = {
  id: string;
  source: "url" | "local" | "unknown";
  url: string | null;
  worktreeCount: number | null;
  sizeBytes: number | null;
  measuredAt: string | null;
  errorCode: string | null;
};
type Saved = { identity: string; sizeBytes: number; measuredAt: string };
const sizesFile = () => join(taubeHome(), "repository-sizes.json");
async function measurements(): Promise<Record<string, Saved>> {
  try {
    const value = JSON.parse(await readFile(sizesFile(), "utf8"));
    if (isRecord(value)) return value as Record<string, Saved>;
  } catch {}
  return {};
}

function origin(config: string) {
  let remote = false;
  for (const line of config.split(/\r?\n/)) {
    if (line.trim().startsWith("["))
      remote = /^\s*\[remote\s+"origin"\]\s*$/i.test(line);
    const match = remote && line.match(/^\s*url\s*=\s*(.+)$/i);
    if (match)
      return redactRepositoryUrl(match[1].trim().replace(/^"|"$/g, ""));
  }
  return null;
}
function empty(id: string): RepositoryDetail {
  return {
    id,
    source: "unknown",
    url: null,
    worktreeCount: null,
    sizeBytes: null,
    measuredAt: null,
    errorCode: null,
  };
}
function scanError(error: unknown) {
  const message = errorMessage(error);
  if (message === "repository_scan_timeout") return message;
  if (
    ["unsafe_path", "repository_invalid"].includes(message) ||
    (error as NodeJS.ErrnoException).code === "ENOENT"
  )
    return "repository_invalid";
  return "repository_unreadable";
}
async function metadata(id: string, saved?: Saved) {
  const path = repositoryPath(id);
  const row = empty(id);
  try {
    const identity = await directoryIdentity(path);
    const config = await smallFile(join(path, "config"));
    if (!/^\s*bare\s*=\s*true\s*$/im.test(config))
      throw Error("repository_invalid");
    await smallFile(join(path, "HEAD"));
    const state = await readRepository(id);
    row.url = state?.source === "local" ? null : origin(config);
    if (state?.url) row.url = redactRepositoryUrl(state.url);
    row.source = state?.source ?? (row.url ? "url" : "unknown");
    row.worktreeCount = (await directoryNames(join(path, "worktrees"))).length;
    const key = `${identity.key}:${state?.generation ?? ""}`;
    if (saved?.identity === key) {
      row.sizeBytes = saved.sizeBytes;
      row.measuredAt = saved.measuredAt;
    }
    return { row, key, state };
  } catch (error) {
    row.errorCode = scanError(error);
    return { row };
  }
}
async function ids() {
  const names = await directoryNames(join(taubeHome(), "repositories"));
  return names.filter((id) => repositoryKey.test(id)).sort();
}
export async function repositoryDetails() {
  const saved = await measurements();
  return boundedMap(
    await ids(),
    async (id) => (await metadata(id, saved[id])).row,
  );
}

async function registrations(root: string) {
  const admin = join(root, "worktrees"),
    checkouts = join(root, ".worktrees");
  const entries = new Map<string, string | null>();
  for (const name of await directoryNames(admin)) {
    const path = join(admin, name);
    await directoryIdentity(path);
    const tree = dirname((await smallFile(join(path, "gitdir"))).trimEnd());
    const head = (await smallFile(join(path, "HEAD"))).trimEnd();
    entries.set(
      tree,
      head.startsWith("ref: refs/heads/") ? head.slice(16) : null,
    );
  }
  for (const name of await directoryNames(checkouts)) {
    const path = join(checkouts, name);
    if (!entries.has(path) && (await lstat(path)).isDirectory())
      entries.set(path, null);
  }
  return entries;
}
function treeRow(
  path: string,
  branch: string | null,
  sessions: SessionRecord[],
) {
  const session = sessions.find((s) => s.worktree?.path === path);
  const delivery = session?.worktree?.delivery;
  return {
    path,
    branch,
    sessionId: session?.id ?? null,
    sessionStatus: session?.status ?? null,
    delivery: delivery ?? null,
    orphan: !session,
    sizeBytes: null as number | null,
  };
}
type Inventory = {
  sessions: SessionRecord[];
  mounts: Set<string>;
  deadline: number;
  saved: Record<string, Saved>;
};
async function fresh(id: string, ctx: Inventory) {
  const { row, key, state } = await metadata(id);
  const path = repositoryPath(id);
  const result = {
    ...row,
    generation: state?.generation ?? null,
    holds:
      state?.claims.map((c) => ({ kind: c.kind, sessionId: c.sessionId })) ??
      [],
    worktrees: [] as ReturnType<typeof treeRow>[],
    refs: [] as Awaited<ReturnType<typeof repositoryRefs>>,
  };
  if (!key) return result;
  try {
    const entries = await registrations(path);
    result.worktrees = [...entries].map(([tree, branch]) =>
      treeRow(tree, branch, ctx.sessions),
    );
    const { sizes, sizeBytes } = await scanRepository(
      path,
      ctx.deadline,
      ctx.mounts,
      [...entries.keys()],
    );
    if (state) {
      const signal = AbortSignal.timeout(
        Math.max(0, ctx.deadline - Date.now()),
      );
      result.refs = await repositoryRefs(
        id,
        state.generation,
        ctx.sessions,
        signal,
      );
    }
    if ((await metadata(id)).key !== key) throw Error("repository_invalid");
    for (const tree of result.worktrees)
      tree.sizeBytes = sizes.get(tree.path) ?? null;
    result.sizeBytes = sizeBytes;
    result.measuredAt = new Date().toISOString();
    ctx.saved[id] = { identity: key, sizeBytes, measuredAt: result.measuredAt };
  } catch (error) {
    result.errorCode =
      Date.now() >= ctx.deadline ? "repository_scan_timeout" : scanError(error);
  }
  return result;
}
export async function listRepositories(deadline = Date.now() + 30000) {
  const saved: Record<string, Saved> = {};
  const ctx = {
    saved,
    deadline,
    mounts: await mountPoints(),
    sessions: await listSessions(),
  };
  const result = await boundedMap(await ids(), (id) => fresh(id, ctx));
  if (result.length) await publishJson(sizesFile(), saved);
  return result;
}

export function repositorySummary(details?: RepositoryDetail[]) {
  if (!details) return "";
  const known = details.length && details.every((r) => r.sizeBytes !== null);
  const total = details.reduce((n, r) => n + (r.sizeBytes ?? 0), 0);
  return (
    `repos ${details.length}` +
    (known ? ` (${(total / 1e9).toFixed(1)} GB)` : "")
  );
}
