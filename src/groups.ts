import { createHash, randomUUID } from "node:crypto";
import { link, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { taubeHome } from "./home.ts";
import { withFileLock } from "./session-lease.ts";
import {
  publishJson,
  type SessionRecord,
  type StoredSession,
  sessionRecordPath,
} from "./sessions.ts";

export type Group = { id: string; index: number; label: string; size: number };
export type Member = {
  index: number;
  label: string;
  target: string;
  model: string | null;
  effort: string | null;
  requestId: string;
  sessionId: string;
  registrationError: string | null;
};
export type Claim = {
  group: string;
  dispatcher: string | null;
  createdAt: string;
  phase: "registering" | "final";
  members: Member[];
};
const validName = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export function planGroup(
  specs: string[],
  dispatcher: string | null,
  group = `g-${randomUUID().slice(0, 8)}`,
): Claim {
  if (!validName.test(group)) throw new Error("Invalid --group name.");
  if (specs.length < 2)
    throw new Error("Provide at least two --target specifications.");
  const labels = new Set<string>();
  const members = specs.map((spec, i) => {
    const [target, ...fields] = spec.split(",");
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(target))
      throw new Error("Invalid --target ID.");
    const values = new Map<string, string>();
    for (const field of fields) {
      const split = field.indexOf("=");
      const key = field.slice(0, split);
      const value = field.slice(split + 1);
      if (
        split < 1 ||
        !value.trim() ||
        !["label", "model", "effort"].includes(key) ||
        values.has(key)
      )
        throw new Error(`Invalid or duplicate --target field: ${field}.`);
      values.set(key, value);
    }
    const index = i + 1;
    const label = values.get("label") ?? `${index}-${target}`;
    if (
      !validName.test(label) ||
      label === "lock" ||
      labels.has(label.toLowerCase())
    )
      throw new Error(
        `Invalid or duplicate label ${label}; choose another label=NAME.`,
      );
    labels.add(label.toLowerCase());
    return {
      index,
      label,
      target,
      requestId: `${group}.${label}`,
      sessionId: randomUUID(),
      model: values.get("model") ?? null,
      effort: values.get("effort") ?? null,
      registrationError: null,
    };
  });
  return {
    group,
    dispatcher,
    createdAt: new Date().toISOString(),
    phase: "registering",
    members,
  };
}
export function membership(claim: Claim, member: Member): Group {
  return {
    id: claim.group,
    index: member.index,
    label: member.label,
    size: claim.members.length,
  };
}
export function failedMember(claim: Claim, m: Member) {
  return {
    sessionId: m.sessionId,
    group: membership(claim, m),
    target: m.target,
    status: "failed" as const,
    registrationError: m.registrationError,
    selection: {
      requested: { model: m.model, effort: m.effort },
      confirmed: { model: null, effort: null },
    },
    reportedModelSource: "unavailable",
    resultFile: null,
    resultFileSource: null,
  };
}
function prefix(dispatcher: string | null, group: string) {
  return join(
    taubeHome(),
    "groups",
    createHash("sha256")
      .update(JSON.stringify([dispatcher, group]))
      .digest("hex"),
  );
}
async function read(path: string): Promise<Claim> {
  return JSON.parse(await readFile(`${path}.json`, "utf8"));
}
export async function registerMember<T>(
  group: Group,
  dispatcher: string | null,
  work: () => Promise<T>,
) {
  const path = prefix(dispatcher, group.id);
  const result = await withFileLock(`${path}.${group.index}.lock`, async () => {
    if ((await read(path)).phase === "final")
      throw new Error("Group registration is final.");
    return work();
  });
  if (result === undefined) throw new Error("Could not register group member.");
  return result;
}
async function hasRecord(claim: Claim, m: Member) {
  try {
    const data: StoredSession = JSON.parse(
      await readFile(
        sessionRecordPath({
          id: m.sessionId,
          dispatcher: claim.dispatcher,
          requestId: m.requestId,
        }),
        "utf8",
      ),
    );
    return data.session.id === m.sessionId;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
async function finalize(
  path: string,
  claim: Claim,
  errors: Map<number, string>,
) {
  // Keep the missing members locked through the rename. A delayed worker
  // must either publish first or observe the final claim under its own lock.
  for (const member of claim.members)
    member.registrationError = errors.get(member.index) ?? null;
  async function fence(i: number): Promise<void> {
    const member = claim.members[i];
    if (!member) {
      claim.phase = "final";
      await publishJson(`${path}.json`, claim);
    } else if (await hasRecord(claim, member)) {
      await fence(i + 1);
    } else {
      await withFileLock(`${path}.${member.index}.lock`, async () => {
        if (!(await hasRecord(claim, member)))
          member.registrationError ??= "Registration did not complete.";
        await fence(i + 1);
      });
    }
  }
  await fence(0);
}
export async function registerGroup(
  claim: Claim,
  work: (errors: Map<number, string>) => Promise<void>,
) {
  const path = prefix(claim.dispatcher, claim.group);
  await withFileLock(`${path}.lock`, async () => {
    try {
      await publishJson(`${path}.json`, claim, link, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST")
        throw new Error(
          `Group ${claim.group} already exists for this dispatcher.`,
        );
      throw error;
    }
    const errors = new Map<number, string>();
    try {
      await work(errors);
    } finally {
      await finalize(path, claim, errors);
    }
  });
}
export async function loadGroup(
  dispatcher: string | null,
  group: string,
  all = false,
  callerRecords?: ReadonlySet<string>,
) {
  let path = prefix(dispatcher, group);
  try {
    if (all) {
      const dir = join(taubeHome(), "groups");
      const paths = (await readdir(dir))
        .filter((n) => n.endsWith(".json"))
        .map((n) => join(dir, n.slice(0, -5)));
      const matches = (
        await Promise.all(
          paths.map(async (p) => {
            const claim = await read(p);
            return claim.group === group &&
              (!callerRecords ||
                claim.members.some((m) => callerRecords.has(m.sessionId)))
              ? p
              : undefined;
          }),
        )
      ).filter((p) => p !== undefined);
      if (matches.length > 1)
        throw new Error(`Group ${group} is ambiguous; use --dispatcher ID.`);
      if (!matches.length)
        throw new Error(`Group ${group} was not found in the selected scope.`);
      path = matches[0];
    }
    const claim = await read(path);
    if (claim.phase === "final") return claim;
    return (
      (await withFileLock(
        `${path}.lock`,
        async () => {
          const current = await read(path);
          if (current.phase === "registering")
            await finalize(path, current, new Map());
          return current;
        },
        0,
      )) ?? claim
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      throw new Error(`Group ${group} was not found in the selected scope.`);
    throw error;
  }
}

export function selectMembers(
  claim: Claim,
  records: SessionRecord[],
  matchesCaller?: (s: SessionRecord) => boolean,
) {
  const byId = new Map(records.map((s) => [s.id, s]));
  if (
    matchesCaller &&
    !claim.members.some((m) => {
      const s = byId.get(m.sessionId);
      return s && matchesCaller(s);
    })
  )
    throw new Error(
      `Group ${claim.group} was not found in the selected scope.`,
    );
  return claim.members.map((m) => {
    if (m.registrationError !== null) return failedMember(claim, m);
    const record = byId.get(m.sessionId);
    if (
      (!record && claim.phase === "final") ||
      (record && matchesCaller && !matchesCaller(record))
    )
      throw new Error(
        `Session ${m.sessionId} was not found in the selected scope.`,
      );
    return record;
  });
}
