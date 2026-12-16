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
const writeFile = fs.writeFile.bind(fs);
const submissionPayload = instrument(writeFile, "submission-payload");
const submissionManifest = instrument(writeFile, "submission-manifest");
fs.writeFile = (path, ...args) => {
  if (
    typeof path === "string" &&
    basename(dirname(dirname(dirname(path)))) === "submissions"
  )
    return (
      basename(path) === "manifest.json"
        ? submissionManifest
        : submissionPayload
    )(path, ...args);
  return writeFile(path, ...args);
};
syncBuiltinESMExports();

const link = fs.link.bind(fs);
const attachmentLink = instrument(link, "attachment-link");
fs.link = (source, target) =>
  typeof target === "string" &&
  basename(dirname(dirname(target))) === "attachments"
    ? attachmentLink(source, target)
    : link(source, target);
syncBuiltinESMExports();
