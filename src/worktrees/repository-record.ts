// Defines and validates private repository generation and operation records.
import { createHash } from "node:crypto";
import { join } from "node:path";
import { validReceiverHomeId } from "../config/receiver-home.ts";
import { DispatchError } from "../dispatch-error.ts";
import { isRecord } from "../shared/record.ts";
import { repositoriesDirectory } from "./repository-git.ts";
import {
  publicRepositoryUrl,
  repositoryError,
  validateRepositoryUrl,
} from "./repository-url.ts";

export const repositoryId = (url: string) =>
  createHash("sha256").update(url).digest("hex");
export const idPattern = /^[a-f0-9]{64}$/;

export const unverifiedRepository = (cause?: unknown) =>
  repositoryError(
    "repo_prepare_failed",
    "Managed repository ownership could not be verified. Preserve the cache for explicit recovery.",
    null,
    cause,
  );

export class RepositoryDurabilityError extends DispatchError {
  constructor() {
    super(
      "Could not save managed repository state. Preserve the cache for explicit recovery.",
      {
        code: "repo_prepare_failed",
        fix: null,
      },
    );
  }
}

export type Identity = { device: string; inode: string };
export type Generation = {
  id: string;
  source: "url" | "local";
  generation: number;
  createdAt: string;
  url: string | null;
  destination?: string | null;
  continuityToken: string;
  cacheIdentity: { root: Identity; directory: Identity | null };
};
export type RepositoryClaim = {
  generation: number;
  operationId: string;
  operationToken: string;
  receiverHomeId?: string;
  owner: {
    sessionId: string;
    process: Awaited<ReturnType<typeof import("../sessions.ts").currentOwner>>;
  };
  phase: "preparing" | "registered";
  baseRef: string | null;
  baseOid: string | null;
  checkout?: { directory: Identity; admin: Identity; marker: Identity };
};
export type RepositoryState = {
  lastAllocatedGeneration: number;
  committed?: Generation;
  pending?: Generation & { operationId: string; path: string; legacy?: true };
  claims: Record<string, RepositoryClaim>;
  replacement?: string;
  retiredRoot?: Identity;
};

const token = (value: unknown) =>
  typeof value === "string" &&
  /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const positive = (value: unknown) =>
  Number.isSafeInteger(value) && Number(value) > 0;
const identity = (value: unknown) =>
  isRecord(value) &&
  typeof value.device === "string" &&
  /^\d+$/.test(value.device) &&
  typeof value.inode === "string" &&
  /^\d+$/.test(value.inode);

function validDestination(record: Record<string, unknown>, id: string) {
  if (record.source === "local")
    return (
      (record.destination === undefined || record.destination === null) &&
      record.url === null
    );
  const { destination } = record;
  if (
    record.source !== "url" ||
    typeof destination !== "string" ||
    repositoryId(destination) !== id
  )
    return false;
  validateRepositoryUrl(destination);
  return record.url === publicRepositoryUrl(destination);
}

function validGeneration(value: unknown, id: string) {
  if (!isRecord(value) || !isRecord(value.cacheIdentity)) return false;
  return (
    value.id === id &&
    positive(value.generation) &&
    typeof value.createdAt === "string" &&
    Number.isFinite(Date.parse(value.createdAt)) &&
    token(value.continuityToken) &&
    identity(value.cacheIdentity.root) &&
    (value.cacheIdentity.directory === null ||
      identity(value.cacheIdentity.directory)) &&
    validDestination(value, id)
  );
}

function validClaim(op: string, value: unknown, generation: unknown) {
  if (!isRecord(value) || !isRecord(value.owner)) return false;
  return (
    token(op) &&
    value.operationId === op &&
    token(value.operationToken) &&
    generation === value.generation &&
    typeof value.owner.sessionId === "string" &&
    isRecord(value.owner.process) &&
    positive(value.owner.process.pid) &&
    (value.owner.process.identity === null ||
      typeof value.owner.process.identity === "string") &&
    (value.receiverHomeId === undefined ||
      validReceiverHomeId(value.receiverHomeId)) &&
    ["preparing", "registered"].includes(String(value.phase)) &&
    (value.baseRef === null || value.baseRef === `refs/taube/base/${op}`) &&
    (value.baseOid === null ||
      (typeof value.baseOid === "string" &&
        /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value.baseOid))) &&
    (value.checkout === undefined ||
      (isRecord(value.checkout) &&
        identity(value.checkout.directory) &&
        identity(value.checkout.admin) &&
        identity(value.checkout.marker)))
  );
}

export function validState(value: unknown, id: string) {
  if (
    !isRecord(value) ||
    !positive(value.lastAllocatedGeneration) ||
    !isRecord(value.claims)
  )
    return false;
  if (
    Object.keys(value).some(
      (key) =>
        ![
          "lastAllocatedGeneration",
          "committed",
          "pending",
          "claims",
          "replacement",
          "retiredRoot",
        ].includes(key),
    )
  )
    return false;
  const { committed, pending, lastAllocatedGeneration } = value;
  if (committed !== undefined && pending !== undefined) return false;
  const current = committed ?? pending;
  if (
    current !== undefined &&
    (!validGeneration(current, id) ||
      !isRecord(current) ||
      current.generation !== lastAllocatedGeneration)
  )
    return false;
  if (
    isRecord(committed) &&
    isRecord(committed.cacheIdentity) &&
    committed.cacheIdentity.directory === null
  )
    return false;
  if (!validPending(id, pending)) return false;
  if (!validTransition(value, current)) return false;
  return Object.entries(value.claims).every(
    ([op, claim]) =>
      isRecord(committed) && validClaim(op, claim, committed.generation),
  );
}

function validPending(id: string, value: unknown) {
  return (
    value === undefined ||
    (isRecord(value) &&
      token(value.operationId) &&
      value.path === join(repositoriesDirectory(), id) &&
      (value.legacy === undefined || value.legacy === true))
  );
}

function validTransition(value: Record<string, unknown>, current: unknown) {
  if (value.replacement !== undefined) {
    return (
      token(value.replacement) &&
      isRecord(value.committed) &&
      isRecord(value.claims) &&
      Object.keys(value.claims).length === 0 &&
      value.retiredRoot === undefined
    );
  }
  return current === undefined
    ? identity(value.retiredRoot)
    : value.retiredRoot === undefined;
}
