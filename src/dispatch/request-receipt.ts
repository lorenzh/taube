// Detached request receipts live in the private session record and expire with it.
import { createHash } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
  durableJson,
  readPrivateJson,
  receiverHomeError,
  syncDirectory,
  validReceiverHomeId,
  verifyReceiverHome,
} from "../config/receiver-home.ts";
import type { DispatchDefaults, SessionRecord, Worktree } from "../contract.ts";
import type { DirectOptions } from "../direct-session.ts";
import { DispatchError, requestConflict } from "../dispatch-error.ts";
import { taubeHome } from "../home.ts";
import { withFileLock } from "../session-lease.ts";
import type { QueuePosition } from "../session-queue.ts";
import {
  type DispatchProvenance,
  ownerIsDead,
  privateServers,
  type StoredSession,
  sessionRecordPath,
} from "../sessions.ts";
import { isRecord } from "../shared/record.ts";
import type { Target } from "../targets.ts";
import type { RepositoryClaim } from "../worktrees/repository-owner.ts";

export const ignoredLauncherNotice =
  "taube: ignored .acpxrc.json in the managed checkout. Use --allow-project-launcher only if you trust its adapter command.";

type Placement = {
  sessionId: string;
  queue?: QueuePosition;
  setup?: SessionRecord["setup"];
  worktree?: Worktree;
};
export type RegistrationReceipt = Placement & {
  pushCheck?: Worktree["pushCheck"];
  resumedFromSessionId?: string;
  requestId: string | null;
  target: string;
  dispatcher: string | null;
  dispatchDefaults?: DispatchDefaults;
  status: "registered";
  resultFile: string | null;
  resultFileSource: null;
};

export function registrationReceipt(
  target: Target,
  options: DirectOptions,
  placement: Placement,
): RegistrationReceipt {
  return {
    ...placement,
    pushCheck: placement.worktree?.pushCheck,
    resumedFromSessionId: options.resume?.sourceId,
    requestId: options.requestId ?? null,
    target: target.id,
    dispatcher: options.dispatcher ?? null,
    dispatchDefaults: options.dispatchDefaults,
    status: "registered",
    resultFile: options.resultFile ?? null,
    resultFileSource: null,
  };
}

// Keep the inputs inherited from a finished source even if it is pruned first.
export function followUpSourceSnapshot(
  source: FollowUpSource,
  remote = false,
): FollowUpSource {
  const mcpServers = source.mcpServers ?? privateServers.get(source);
  if (remote && mcpServers)
    throw new Error("External MCP servers require a local dispatch.");
  return {
    mcpServers,
    id: source.id,
    status: source.status,
    dispatcher: source.dispatcher,
    target: source.target,
    targetId: source.targetId,
    launcher: source.launcher,
    cwd: source.cwd,
    acpSessionId: source.acpSessionId,
    selection: source.selection,
    selectionConfigIds: source.selectionConfigIds,
    restoreFailed: source.restoreFailed,
    sessionMode: source.sessionMode,
    dispatchDefaults: source.dispatchDefaults,
    allowances: source.allowances,
    permissionMode: source.permissionMode,
    acceptEdits: source.acceptEdits,
    interruptNote: source.interruptNote,
    setup: source.setup,
    worktree: source.worktree,
    workflow: source.workflow,
    group: source.group,
  };
}

export type FollowUpSource = Pick<
  SessionRecord,
  | "id"
  | "status"
  | "dispatcher"
  | "target"
  | "targetId"
  | "launcher"
  | "cwd"
  | "acpSessionId"
  | "selection"
  | "selectionConfigIds"
  | "restoreFailed"
  | "sessionMode"
  | "dispatchDefaults"
  | "allowances"
  | "permissionMode"
  | "acceptEdits"
  | "interruptNote"
  | "setup"
  | "worktree"
  | "workflow"
  | "group"
> &
  Pick<DirectOptions, "mcpServers">;

export type RequestRegistration = {
  version: 1;
  fingerprint: string;
  followUp?: DirectOptions["followUp"];
  receipt?: RegistrationReceipt;
  receiverHomeId?: string;
  sessionId?: string;
  owner?: number;
  routeGeneration?: string;
  checkoutStarted?: true;
  repositoryClaim?: RepositoryClaim;
  checkoutIdentity?: { common: string; device: string; inode: string };
  provisionalOwner?: StoredSession["owner"];
  caller?: DispatchProvenance["caller"];
  phase?: "reserved" | "registered" | "started" | "retiring";
};

export function classifyReplay(input: {
  detached: boolean;
  requestId?: string;
  alias?: boolean;
  group?: boolean;
  localSource?: boolean;
}) {
  return (
    !!input.localSource ||
    (input.detached && !!input.requestId && !input.alias && !input.group)
  );
}

export function replayableRequest(options: DirectOptions) {
  return (
    options.replayBinding !== "classic" &&
    classifyReplay({
      detached: true,
      requestId: options.requestId,
      alias: options.requestIdScope === "caller-project",
      group: !!options.memberId && !!options.group,
    })
  );
}

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function executionContext(options: DirectOptions) {
  const { verifiedTransfer, repository } = options;
  if (verifiedTransfer) {
    return {
      transfer: {
        oid: verifiedTransfer.oid,
        objectFormat: verifiedTransfer.objectFormat,
      },
    };
  }
  if (repository) return { url: repository.url, ref: repository.ref };
  return {
    cwd: resolve(options.cwd ?? "."),
    worktree: options.worktree ?? null,
    base: options.worktreeBase ?? null,
  };
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    isRecord(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map((key) => [key, item[key]]),
        )
      : item,
  );
}

// A workflow continuation reads its prompt after registration. The workflow
// step in the fingerprint then identifies the request that prompt follows.
function promptPrint(prompt: string | undefined) {
  return prompt === undefined ? null : digest(prompt);
}

export function requestRegistration(
  target: Target,
  options: DirectOptions,
  prompt: string | undefined,
): RequestRegistration {
  return {
    version: 1,
    followUp: options.followUp,
    fingerprint: digest(
      canonicalJson({
        prompt: promptPrint(prompt),
        target: target.registryId ?? target.id,
        model: options.model ?? null,
        effort: options.effort ?? null,
        context: executionContext(options),
        setup: options.setup,
        allowProjectLauncher: options.allowProjectLauncher,
        targetProfile: options.resume?.launcher
          ? null
          : (target.typedId ?? target.id),
        workflow: options.workflow && [
          options.workflow.runId,
          options.workflow.step,
        ],
        installedOnly: !!options.installedOnly,
        mode: options.mode ?? null,
        acceptEdits: options.acceptEdits ?? null,
        permissionMode: options.permissionMode ?? "deny",
        mcpServers: options.mcpServers,
        allowances: options.allowances ?? [],
        interruptNote: options.interruptNote ?? true,
        source: options.resume?.sourceId ?? null,
        sourceSelector: options.followUp?.selector ?? null,
        resultFile: options.resultFile ? resolve(options.resultFile) : null,
        queueTimeoutMs: options.queueTimeoutMs ?? null,
      }),
    ),
  };
}

export type RequestScope = Pick<DispatchProvenance, "caller"> & {
  dispatcher?: string | null;
  requestId?: string;
};

function key(scope: RequestScope) {
  return {
    id: "",
    requestId: scope.requestId,
    dispatcher: scope.dispatcher ?? null,
  };
}

export function registrationPath(recordName: string) {
  return join(taubeHome(), "request-registrations", recordName);
}

export function requestRegistrationPath(scope: RequestScope) {
  return registrationPath(basename(sessionRecordPath(key(scope))));
}

export async function saveRequestRegistration(
  scope: RequestScope,
  registration: RequestRegistration,
) {
  await durableJson(
    registrationPath(basename(sessionRecordPath(key(scope)))),
    registration,
  );
}

function legacyDuplicate(requestId?: string) {
  return new DispatchError(
    `Request ID ${requestId ? `${requestId} ` : ""}already exists for this dispatcher. Receipt replay is unsupported for the classic registration.`,
    { code: "request_id_legacy" },
  );
}

export async function requestSession(
  scope: Pick<RequestScope, "dispatcher" | "requestId">,
) {
  const identity = { ...scope, id: "", dispatcher: scope.dispatcher ?? null };
  const path = sessionRecordPath(identity);
  const marker = (await readPrivateJson(registrationPath(basename(path)))) as
    | RequestRegistration
    | undefined;
  const contents = await readFile(path, "utf8").catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    },
  );
  if (contents === undefined) {
    if (marker?.phase === "reserved") throw startUncertain();
    if (marker && marker.phase !== "retiring") throw receiverHomeError();
    return;
  }
  const record: StoredSession = JSON.parse(contents);
  if (!record.replayBound && !marker && !record.requestRegistration)
    return { record };
  if (!record.replayBound && !marker && record.requestRegistration)
    throw receiverHomeError();
  if (
    !record.replayBound ||
    marker?.version !== 1 ||
    marker.sessionId !== record.session.id ||
    marker.phase === "retiring"
  )
    throw receiverHomeError();
  await verifyReceiverHome(marker.receiverHomeId);
  return { record, registration: marker };
}

export async function unclaimedReservation(scope: RequestScope) {
  const name = basename(sessionRecordPath(key(scope)));
  const marker = (await readPrivateJson(registrationPath(name))) as
    | RequestRegistration
    | undefined;
  if (marker?.phase !== "reserved") return;
  const session = await readFile(sessionRecordPath(key(scope))).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    },
  );
  if (session) return;
  if (
    marker.caller?.host !== scope.caller.host ||
    marker.caller.conversationId !== scope.caller.conversationId
  )
    throw requestConflict(scope.requestId);
  await verifyReceiverHome(marker.receiverHomeId);
  return marker;
}

export async function removeUnclaimedReservation(
  scope: RequestScope,
  id: string,
) {
  const marker = await unclaimedReservation(scope);
  if (marker?.sessionId !== id || marker.owner !== process.pid) return;
  const path = registrationPath(basename(sessionRecordPath(key(scope))));
  await rm(path, { force: true });
  await syncDirectory(dirname(path));
}

export async function matchingRetirement(
  scope: RequestScope & { binding: string; generation: string },
) {
  if (!validReceiverHomeId(scope.generation)) throw receiverHomeError();
  const name = basename(sessionRecordPath(key(scope)));
  const proof = (await readPrivateJson(
    `${registrationPath(name)}.${scope.generation}.retired`,
  )) as
    | {
        routeGeneration?: string;
        receiverHomeId?: string;
        caller?: RequestScope["caller"];
      }
    | undefined;
  return (
    proof?.routeGeneration === scope.generation &&
    proof.receiverHomeId === scope.binding &&
    scope.caller.host === proof.caller?.host &&
    scope.caller.conversationId === proof.caller.conversationId
  );
}

export async function registrationStatus(
  scope: RequestScope & { binding?: string; generation?: string },
) {
  const reservation = await unclaimedReservation(scope);
  if (reservation) return "pending";
  const existing = await requestSession(scope);
  if (!existing) {
    if (
      scope.binding &&
      scope.generation &&
      (await matchingRetirement({
        ...scope,
        binding: scope.binding,
        generation: scope.generation,
      }))
    )
      return "retired";
    return "absent";
  }
  const { session } = existing.record;
  if (
    session.caller?.host !== scope.caller.host ||
    session.caller.conversationId !== scope.caller.conversationId
  )
    throw requestConflict(scope.requestId);
  if (!existing.registration) return "classic";
  if (existing.registration.phase === "reserved") return "pending";
  if (
    existing.registration.phase === "registered" &&
    (await ownerIsDead(existing.record.owner))
  )
    return "unstarted";
  return "registered";
}

export async function readRequestRegistration(scope: RequestScope) {
  const existing = await requestSession(scope);
  if (!existing) return;
  const {
    record: { session },
    registration,
  } = existing;
  if (
    session.dispatcher !== (scope.dispatcher ?? null) ||
    session.requestId !== scope.requestId ||
    session.requestIdScope !== undefined ||
    (session.caller?.host ?? null) !== scope.caller.host ||
    (session.caller?.conversationId ?? null) !== scope.caller.conversationId
  )
    throw requestConflict(scope.requestId);
  if (!registration) throw legacyDuplicate(scope.requestId);
  return {
    session,
    requestRegistration: registration,
    record: existing.record,
  };
}

export async function authorizeRequestStart(
  scope: RequestScope,
  registration: RequestRegistration,
) {
  await withRequestRegistration(scope, async () => {
    const current = (await readRequestRegistration(scope))?.requestRegistration;
    if (
      current?.phase !== "registered" ||
      current.owner !== process.pid ||
      current.sessionId !== registration.sessionId
    )
      throw startUncertain();
    await saveRequestRegistration(scope, { ...current, phase: "started" });
  });
}

export function startUncertain() {
  return new DispatchError(
    "The original worker's start could not be verified.",
    { code: "request_start_uncertain" },
  );
}

async function completeRetirement(
  path: string,
  registration: RequestRegistration,
) {
  await syncDirectory(join(taubeHome(), "sessions"));
  const generation = registration.routeGeneration;
  await durableJson(
    generation ? `${path}.${generation}.retired` : `${path}.retired`,
    {
      sessionId: registration.sessionId,
      routeGeneration: registration.routeGeneration,
      caller: registration.caller,
      receiverHomeId: registration.receiverHomeId,
    },
  );
  await rm(path, { force: true });
  await syncDirectory(dirname(path));
}

export async function finishInterruptedRetirement(scope: RequestScope) {
  const path = sessionRecordPath(key(scope));
  const privatePath = registrationPath(basename(path));
  const marker = (await readPrivateJson(privatePath)) as
    | RequestRegistration
    | undefined;
  if (marker?.phase !== "retiring") return;
  if (
    marker.caller?.host !== scope.caller.host ||
    marker.caller.conversationId !== scope.caller.conversationId
  )
    throw requestConflict(scope.requestId);
  await verifyReceiverHome(marker.receiverHomeId);
  const remaining = await readFile(path).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    },
  );
  if (!remaining) await completeRetirement(privatePath, marker);
}

export async function retireRequest(
  name: string,
  id: string,
  replayBound: boolean,
  remove: () => Promise<boolean>,
) {
  const path = registrationPath(name);
  const registration = (await readPrivateJson(path)) as
    | RequestRegistration
    | undefined;
  if (replayBound !== !!registration) throw receiverHomeError();
  if (registration && registration.sessionId !== id) return false;
  if (registration)
    await durableJson(path, { ...registration, phase: "retiring" });
  const removed = await remove();
  if (registration && !removed) await durableJson(path, registration);
  if (registration && removed) await completeRetirement(path, registration);

  return removed;
}

export function withRequestRecordLock<T>(
  name: string,
  operation: () => Promise<T>,
) {
  // Four hex characters keep concurrent named batches from sharing one lock
  // while the number of lock files stays bounded.
  const stripe = name.slice("request-".length, "request-".length + 4);
  return withFileLock(join(taubeHome(), "request-locks", stripe), operation);
}

export function withRequestRegistration<T>(
  scope: RequestScope,
  register: () => Promise<T>,
) {
  return withRequestRecordLock(
    basename(sessionRecordPath(key(scope))),
    register,
  );
}
