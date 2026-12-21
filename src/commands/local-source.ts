import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { callerEnv } from "../caller.ts";
import { DispatchError } from "../dispatch-error.ts";
import { describe } from "../host-status.ts";
import {
  claimFrom,
  type Destination,
  exchange,
  release,
} from "../remote/bundle-relay.ts";
import type { Selection } from "../remote/replay-select.ts";
import { bundle, fail, scratch, source } from "../worktrees/bundle.ts";
import type { Transfer } from "../worktrees/local-transfer.ts";
import type { RemoteOptions } from "./remote-options.ts";

export function localArguments(command: string, p: RemoteOptions) {
  if (!p.values.has("repo-local")) return;
  const invalid = [
    "repo",
    "cwd",
    "worktree",
    "worktree-base",
    "target",
    "group",
    "session",
    "alias",
    "connected-only",
    "master-generation",
  ];
  if (
    command !== "dispatch" ||
    !p.get("repo-local") ||
    ["local", "auto", ""].includes(p.get("host") ?? "") ||
    !p.positionals[0] ||
    invalid.some((k) => p.values.has(k))
  )
    throw new Error(
      "--repo-local DIR requires a new single dispatch on a named host.",
    );
  if (!p.values.has("request-id")) {
    const id = randomUUID();
    p.values.set("request-id", [id]);
    p.forwarded.push("--request-id", id);
    console.error(`taube: retry this transfer with --request-id ${id}`);
  }
}
async function replayState(
  p: RemoteOptions,
  dest: Destination,
  selected: Selection,
) {
  const { binding, routeScope, routeGeneration } = selected;
  if (!routeScope || !binding || binding === "classic" || !routeGeneration)
    throw new DispatchError("Host lacks local transfer support.", {
      code: "host_too_old",
    });
  const flags = {
    "caller-harness": p.values.get("caller-harness"),
    "caller-session-id": p.values.get("caller-session-id"),
  };
  const env = {
    ...callerEnv(),
    TAUBE_REPLAY_LOOKUP: JSON.stringify({
      ...routeScope,
      binding,
      generation: routeGeneration,
      flags,
    }),
  };
  const info = await describe(dest.host, dest.config, undefined, { env });
  if (!("repoLocal" in info && info.repoLocal))
    throw new DispatchError("Host lacks local transfer support.", {
      code: "host_too_old",
    });
  if (
    info.receiverHomeId !== binding ||
    !info.replayState ||
    info.replayState === "unverified"
  )
    fail();
  return info.replayState;
}
async function prepare(
  p: RemoteOptions,
  dest: Destination,
  selected: Selection,
): Promise<Transfer> {
  const cwd = resolve(p.get("repo-local") ?? ".");
  const state = await replayState(p, dest, selected);
  const commit = await source(cwd, p.get("ref") ?? "HEAD");
  if (commit.sourceDirty)
    console.error(
      `taube: sending committed history at ${commit.oid}. Local changes stay here.`,
    );
  if (state === "registered" || state === "unstarted") return commit;
  if (state !== "absent" && state !== "pending") fail();
  const input = {
    source: commit,
    binding: selected.binding,
    setup: p.get("setup"),
  };
  const { known } = await exchange(dest, "known", input);
  if (!Array.isArray(known)) fail();
  const skip = known.includes(commit.oid);
  const upload = (file?: string) =>
    exchange(dest, "upload", { ...input, skip }, file);
  const reply = skip
    ? await upload()
    : await scratch(async (file) => {
        await bundle(cwd, file, commit, known);
        return upload(file);
      });
  return { ...commit, claim: claimFrom(reply) };
}
export async function forwardSource(
  p: RemoteOptions,
  dest: Destination,
  selected: Selection,
  start: (transfer?: Transfer) => Promise<() => Promise<number>>,
) {
  if (!p.values.has("repo-local")) return start();
  const transfer = await prepare(p, dest, selected);
  try {
    const run = await start(transfer);
    return async () => {
      try {
        return await run();
      } finally {
        await release(dest, transfer.claim);
      }
    };
  } catch (error) {
    await release(dest, transfer.claim);
    throw error;
  }
}
