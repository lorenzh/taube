import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isPluginManifest } from "../../scripts/version";

// Normalize only the extracted copies. The release artifact retains every byte.
export function normalizePayload(root: string) {
  for (const path of new Bun.Glob("**/*").scanSync({ cwd: root, dot: true })) {
    const file = join(root, path);
    if (/^README(?:\.[^/]*)?$/i.test(path)) {
      rmSync(file);
    } else if (path === "package.json" || isPluginManifest(path)) {
      const json = JSON.parse(readFileSync(file, "utf8"));
      delete json.version;
      if (path === "package.json") {
        for (const key of ["devDependencies", "packageManager", "files"]) {
          delete json[key];
        }
        // Consumer install hooks can change installed behavior.
        const hooks = Object.entries(json.scripts ?? {}).filter(([name]) =>
          ["preinstall", "install", "postinstall"].includes(name),
        );
        json.scripts = Object.fromEntries(hooks);
      }
      writeFileSync(file, JSON.stringify(json));
    }
  }
}

if (import.meta.main) normalizePayload(process.argv[2]);
