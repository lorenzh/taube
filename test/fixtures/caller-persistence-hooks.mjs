import fsSync from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname } from "node:path";

const { CALLER_FAULT_AT: stage, CALLER_FAULT_SIDE: side } = process.env;
const rawWrite = fs.writeFile.bind(fs);
const home = process.env.LOSOFT_TAUBE_HOME;
async function hold() {
  fired = true;
  await rawWrite(`${home}/fault-held`, "");
  for (let attempt = 0; attempt < 400; attempt++) {
    if (
      await fs.access(`${home}/fault-release`).then(
        () => true,
        () => false,
      )
    )
      return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("Unreleased persistence test barrier.");
}
let fired = false;
function fault() {
  fired = true;
  throw Object.assign(new Error("injected caller persistence failure"), {
    code: "EIO",
  });
}
function instrument(fn, name) {
  return async (...args) => {
    const active =
      process.env.CALLER_FAULT_ARMED === "1" && !fired && name === stage;
    if (active && side === "before") fault();
    if (active && side === "hold") await hold();
    const result = await fn(...args);
    if (active && side === "after") fault();
    return result;
  };
}

const open = fs.open.bind(fs);
fs.open = async (path, ...args) => {
  const handle = await open(path, ...args);
  if (typeof path !== "string") return handle;
  if (basename(dirname(path)) === "turns") {
    handle.appendFile = instrument(
      handle.appendFile.bind(handle),
      "journal-append",
    );
    handle.sync = instrument(handle.sync.bind(handle), "journal-sync");
  }
  if (basename(dirname(dirname(path))) === "attachments") {
    handle.writeFile = instrument(
      handle.writeFile.bind(handle),
      "attachment-write",
    );
    handle.sync = instrument(handle.sync.bind(handle), "attachment-sync");
  }
  if (basename(dirname(path)) === "attachments")
    handle.sync = instrument(
      handle.sync.bind(handle),
      "attachment-directory-sync",
    );
  if (basename(dirname(path)) === "sessions")
    handle.sync = instrument(handle.sync.bind(handle), "projection-sync");
  if (basename(path) === "sessions")
    handle.sync = instrument(handle.sync.bind(handle), "directory-sync");
  return handle;
};
for (const [method, boundary] of [
  ["writeFile", "projection-write"],
  ["rename", "projection-rename"],
]) {
  const original = fs[method].bind(fs);
  const wrapped = instrument(original, boundary);
  fs[method] = (path, ...args) =>
    typeof path === "string" && basename(dirname(path)) === "sessions"
      ? wrapped(path, ...args)
      : original(path, ...args);
}
const rawWriteSync = fsSync.writeFileSync.bind(fsSync);
function holdSync() {
  fired = true;
  rawWriteSync(`${home}/fault-held`, "");
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; attempt < 400; attempt++) {
    if (fsSync.existsSync(`${home}/fault-release`)) break;
    if (attempt === 399)
      throw new Error("Unreleased persistence test barrier.");
    Atomics.wait(sleeper, 0, 0, 20);
  }
}
function instrumentSync(method, boundary) {
  return (...args) => {
    const active =
      process.env.CALLER_FAULT_ARMED === "1" && !fired && boundary === stage;
    if (active && side === "before") fault();
    if (active && side === "hold") holdSync();
    const result = method(...args);
    if (active && side === "after-hold") holdSync();
    if (active && side === "after") fault();
    return result;
  };
}
const submissionPayload = instrumentSync(rawWriteSync, "submission-payload");
const submissionManifest = instrumentSync(rawWriteSync, "submission-manifest");
fsSync.writeFileSync = (path, ...args) => {
  if (
    typeof path === "string" &&
    basename(dirname(dirname(process.cwd()))) === "submissions"
  )
    return (path === "manifest.json" ? submissionManifest : submissionPayload)(
      path,
      ...args,
    );
  return rawWriteSync(path, ...args);
};
const rawUnlinkSync = fsSync.unlinkSync.bind(fsSync);
const recordlessUnlink = instrumentSync(rawUnlinkSync, "recordless-unlink");
fsSync.unlinkSync = (path) =>
  typeof path === "string" &&
  /^[a-f0-9]{64}$/.test(path) &&
  basename(dirname(process.cwd())) === "attachments"
    ? recordlessUnlink(path)
    : rawUnlinkSync(path);
syncBuiltinESMExports();

const link = fs.link.bind(fs);
const attachmentLink = instrument(link, "attachment-link");
fs.link = (source, target) =>
  typeof target === "string" &&
  basename(dirname(dirname(target))) === "attachments"
    ? attachmentLink(source, target)
    : link(source, target);
syncBuiltinESMExports();
