import { once } from "node:events";
import { resolve } from "node:path";
import type { ResultFileOutcome } from "./contract.ts";
import {
  resultFileFailure,
  resultPaths,
  writeResultFile,
} from "./result-file.ts";
import { uuidPattern } from "./session-channel.ts";
import { isRecord } from "./shared/record.ts";

type Turn = Parameters<typeof writeResultFile>[1];
function turn(data: unknown): Turn {
  if (
    !isRecord(data) ||
    !(data.turnNumber === null || Number.isSafeInteger(data.turnNumber))
  )
    throw new Error("Missing turn number in remote result.");
  for (const key of ["response", "finalResponse"])
    if (data[key] != null && typeof data[key] !== "string")
      throw new Error("Invalid text in remote result.");
  return data as Turn;
}

function dispatchWriter(path: string) {
  let outcome: ResultFileOutcome | undefined;
  async function receive(value: unknown) {
    if (!isRecord(value)) throw new Error("Invalid remote dispatch result.");
    if (typeof value.taubeText === "string") {
      if (!process.stdout.write(value.taubeText))
        await once(process.stdout, "drain");
      return;
    }
    if ("taubeResult" in value) {
      outcome = await writeResultFile(path, turn(value.taubeResult));
      return;
    }
    if (typeof value.taubeResultError === "string") {
      outcome = resultFileFailure(path, value.taubeResultError);
      return;
    }
    return {
      ...value,
      ...outcome,
      ...(outcome?.resultFileError && value.exitCode === 0 && { exitCode: 1 }),
    };
  }
  return {
    format: "lines" as const,
    flags: [],
    receive,
    exitCode(code: number) {
      if (code === 0 && !outcome)
        throw new Error(
          "The receiver did not return the requested turn for --result-file.",
        );
      return code || Number(!!outcome?.resultFileError);
    },
  };
}

function waitRecords(value: unknown) {
  if (!isRecord(value) || !Array.isArray(value.sessions))
    throw new Error("Invalid remote wait result.");
  const ids = new Set<string>();
  const records = [];
  for (const item of value.sessions) {
    if (isRecord(item) && !("id" in item) && "registrationError" in item)
      continue;
    if (
      !isRecord(item) ||
      typeof item.id !== "string" ||
      !uuidPattern.test(item.id)
    )
      throw new Error("Invalid remote session ID.");
    const key = item.id.toLowerCase();
    if (ids.has(key)) throw new Error("Duplicate remote session ID.");
    ids.add(key);
    records.push({
      item,
      id: item.id,
      requestId:
        typeof item.requestId === "string" ? item.requestId : undefined,
      turn: turn(item),
    });
  }
  return { records, envelope: value };
}

function hideExtraText(
  item: Record<string, unknown>,
  options: Map<string, string[]>,
) {
  if (!options.has("include-response")) delete item.response;
  if (!options.has("include-final-response")) delete item.finalResponse;
}
// A failed dispatch envelope carries no records to write.
function failureEnvelope(value: unknown) {
  return isRecord(value) && value.status === "failed" && "failure" in value;
}
function waitWriter(
  path: string,
  directory: boolean,
  options: Map<string, string[]>,
) {
  let failed = false;
  async function receive(value: unknown) {
    if (failureEnvelope(value)) return value;
    const { records, envelope } = waitRecords(value);
    if (!directory && records.length > 1)
      throw new Error("Use --result-dir with several sessions.");
    const paths = directory ? resultPaths(path, records) : [path];
    for (const [index, { item, turn }] of records.entries()) {
      if (item.questionPending === true) {
        hideExtraText(item, options);
        continue;
      }
      const outcome = await writeResultFile(paths[index], turn, directory);
      delete item.resultFileError;
      Object.assign(item, outcome);
      failed ||= !!outcome.resultFileError;
      hideExtraText(item, options);
    }
    if (failed) delete envelope.pendingRequests;
    return value;
  }
  return {
    format: "json" as const,
    flags: ["--include-response", "--include-final-response"],
    receive,
    exitCode: (code: number) => code || Number(failed),
  };
}

function collectWait(
  path: string,
  directory: boolean,
  options: Map<string, string[]>,
) {
  if (options.has("exact-turn"))
    throw new Error("--exact-turn cannot be combined with a result path.");
  if (!directory && options.has("group"))
    throw new Error("Use --result-dir with several sessions.");
  return waitWriter(resolve(path), directory, options);
}

export function remoteResults(
  command: string,
  positionals: string[],
  options: Map<string, string[]>,
) {
  const file = options.get("result-file")?.at(-1),
    dir = options.get("result-dir")?.at(-1);
  if (file === undefined && dir === undefined) return;
  if (file !== undefined && dir !== undefined)
    throw new Error("Choose one of --result-file or --result-dir.");
  const name = dir === undefined ? "--result-file" : "--result-dir";
  const path = dir ?? file;
  if (!path?.trim()) throw new Error(`${name} needs a non-empty value`);
  if (command === "sessions" && positionals[0] === "wait")
    return collectWait(path, dir !== undefined, options);
  if (command !== "dispatch")
    throw new Error(`${name} requires dispatch or sessions wait.`);
  if (options.has("detach"))
    throw new Error(
      `Detached remote dispatch returns before the answer is available. Use sessions wait --host NAME ${name} PATH.`,
    );
  if (dir !== undefined)
    throw new Error("Use --result-file with a single dispatch.");
  return dispatchWriter(resolve(path));
}
