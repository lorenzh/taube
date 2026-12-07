import { expect } from "bun:test";
import { join, resolve } from "node:path";
import manifest from "../../package.json";

export async function unpackCli(dir: string) {
  const root = resolve(import.meta.dir, "../..");
  const archive = join(dir, "package.tgz");
  const pack = Bun.spawnSync(
    [process.execPath, "pm", "pack", "--ignore-scripts", "--filename", archive],
    { cwd: root },
  );
  expect(pack.exitCode, pack.stderr.toString()).toBe(0);
  await new Bun.Archive(await Bun.file(archive).arrayBuffer()).extract(dir);
  return join(dir, "package", manifest.bin.taube);
}
