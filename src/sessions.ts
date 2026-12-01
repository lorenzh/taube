import { randomUUID } from "node:crypto";
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { taubeHome } from "./home.ts";

type FinishedStatus = "completed" | "failed" | "interrupted";

export interface SessionRecord {
  id: string;
  acpSessionId: string | null;
  target: string;
  cwd: string;
  dispatcher: string | null;
  status: "running" | FinishedStatus;
  startedAt: string;
  finishedAt: string | null;
  exitCode: number | null;
}

type Owner = { pid: number; identity: string | null };
type StoredSession = { owner: Owner; session: SessionRecord };

async function linuxProcess(pid: number) {
  if (process.platform !== "linux") return;
  try {
    const [stat, boot] = await Promise.all([
      readFile(`/proc/${pid}/stat`, "utf8"),
      readFile("/proc/sys/kernel/random/boot_id", "utf8"),
    ]);
    // The comm field can contain spaces and parentheses. The suffix starts at field 3.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return {
      identity: `${boot.trim()}:${fields[19]}`,
      zombie: fields[0] === "Z" || fields[0] === "X",
    };
  } catch {
    // A restricted or unavailable procfs still permits the PID existence check.
    return;
  }
}

async function ownerAlive(owner: Owner) {
  const proc = await linuxProcess(owner.pid);
  if (proc)
    return (
      !proc.zombie && (!owner.identity || proc.identity === owner.identity)
    );
  try {
    process.kill(owner.pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    if ((error as NodeJS.ErrnoException).code === "EPERM") return true;
    throw error;
  }
}

async function save(path: string, value: StoredSession) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(value), {
      mode: 0o600,
      flag: "wx",
    });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function startSession(
  target: string,
  cwd: string,
  dispatcher: string | null,
) {
  const directory = join(taubeHome(), "sessions");
  await mkdir(directory, { mode: 0o700, recursive: true });
  const id = randomUUID();
  const path = join(directory, `${id}.json`);
  const owner = {
    pid: process.pid,
    identity: (await linuxProcess(process.pid))?.identity ?? null,
  };
  let session: SessionRecord = {
    id,
    acpSessionId: null,
    target,
    cwd,
    dispatcher,
    status: "running",
    startedAt: new Date().toISOString(),
    finishedAt: null,
    exitCode: null,
  };
  await save(path, { session, owner });
  let pending = Promise.resolve();
  function update(changes: Partial<SessionRecord>) {
    session = { ...session, ...changes };
    const snapshot = { owner, session };
    const write = pending.then(() => save(path, snapshot));
    pending = write.catch(() => {});
    return write;
  }
  return {
    id,
    attach: (acpSessionId: string) => update({ acpSessionId }),
    finish: (status: FinishedStatus, exitCode: number) =>
      update({ status, exitCode, finishedAt: new Date().toISOString() }),
  };
}

async function read(path: string): Promise<StoredSession> {
  return JSON.parse(await readFile(path, "utf8"));
}

export async function listSessions(): Promise<SessionRecord[]> {
  const directory = join(taubeHome(), "sessions");
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const sessions: SessionRecord[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const path = join(directory, name);
    let entry = await read(path);
    if (
      entry.session.status === "running" &&
      !(await ownerAlive(entry.owner))
    ) {
      // The owner could have completed and exited after the first read.
      entry = await read(path);
      if (entry.session.status === "running") {
        entry.session.status = "interrupted";
        await save(path, entry);
      }
    }
    sessions.push(entry.session);
  }
  return sessions.sort(
    (a, b) =>
      b.startedAt.localeCompare(a.startedAt) || a.id.localeCompare(b.id),
  );
}
