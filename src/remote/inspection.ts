// Establishes the shipped receiver's inspection entry before launching it.
import { createHash } from "node:crypto";
import { readdir, readFile, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

async function bundleIdentity() {
  const entry = await realpath(process.argv[1]);
  if (basename(entry) !== "cli.js") return "";
  const dir = dirname(entry);
  const names = (await readdir(dir))
    .filter((name) => name.endsWith(".js"))
    .sort();
  const hash = createHash("sha256");
  for (const name of names) {
    hash.update(name).update("\0");
    hash.update(await readFile(join(dir, name))).update("\0");
  }
  return hash.digest("hex");
}

let identity: Promise<string> | undefined;
export const inspectionIdentity = () =>
  (identity ??= bundleIdentity().catch(() => ""));

// The version string and advertised capabilities are insufficient evidence.
// Verify the executable and bundled chunks without running the launcher.
export const inspectionProof = String.raw`
const fs = require("node:fs"), path = require("node:path");
try {
  const [expected, ...argv] = process.argv.slice(1);
  const executable = fs.realpathSync(argv[0]);
  const cache = value => value.split("/").includes("_npx");
  if (cache(executable)) process.exit(2);
  const direct = argv.length === 1;
  if (!direct && (argv.length !== 2 || executable !== fs.realpathSync(process.execPath)))
    process.exit(1);
  const entry = direct ? executable : fs.realpathSync(argv[1]);
  if (cache(entry)) process.exit(2);
  if (!expected || path.basename(entry) !== "cli.js") process.exit(1);
  const dir = path.dirname(entry);
  const files = fs.readdirSync(dir).filter(name => name.endsWith(".js")).sort();
  const hash = require("node:crypto").createHash("sha256");
  for (const name of files) {
    hash.update(name).update("\0");
    hash.update(fs.readFileSync(path.join(dir, name))).update("\0");
  }
  process.exit(hash.digest("hex") === expected ? 0 : 1);
} catch {
  process.exit(1);
}`;
