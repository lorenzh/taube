import { execFile } from "node:child_process";
import { createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);

// Cache per process: listing history probes every stored runner, and monitors
// repeat that lookup. A running observer cannot survive a kernel reboot.
let machine: Promise<string | undefined> | undefined;
function machineId() {
  machine ??= readFile("/etc/machine-id", "utf8")
    .then((text) => {
      const id = text.trim();
      return /^[0-9a-f]{32}$/.test(id) && !/^0+$/.test(id) ? id : undefined;
    })
    .catch(() => undefined);
  return machine;
}

export async function linuxHostId() {
  const id = await machineId();
  // Persist only an application-specific derivative of the machine ID.
  return (
    id &&
    createHmac("sha256", "taube/session-owner/v1").update(id).digest("hex")
  );
}

let history: Promise<Set<string>> | undefined;
async function journalBoots() {
  const machine = await machineId();
  if (!machine) return new Set<string>();
  try {
    const { stdout } = await exec(
      "/usr/bin/journalctl",
      [
        "--no-pager",
        "--list-boots",
        "--output=json",
        "--directory",
        `/var/log/journal/${machine}`,
      ],
      { timeout: 2000 },
    );
    const rows: { boot_id: string }[] = JSON.parse(stdout);
    return new Set(rows.map((row) => row.boot_id));
  } catch {
    return new Set<string>();
  }
}

export async function recordedLocalBoot(previous: string, current: string) {
  // Legacy records contain only a boot UUID. A different UUID can also
  // belong to a live machine sharing the store. Require positive evidence
  // for both boots in the local machine's persistent journal.
  if (!/^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/.test(previous)) return false;
  history ??= journalBoots();
  const boots = await history;
  return (
    boots.has(current.replaceAll("-", "")) &&
    boots.has(previous.replaceAll("-", ""))
  );
}
