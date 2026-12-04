import { writeFile } from "node:fs/promises";
import { fetchNpmBins } from "../src/npm-bins.ts";
import { fetchRegistry, registryPackage } from "../src/registry.ts";

const { text, agents } = await fetchRegistry();
const bins = await Promise.all(
  agents
    .filter((entry) => entry.distribution.npx)
    .map(async (entry) => {
      const { name, version } = registryPackage(entry, "npx");
      if (!version) throw new Error(`Missing npm version for ${entry.id}.`);
      return [`${name}@${version}`, await fetchNpmBins(name, version)] as const;
    }),
);
await writeFile(
  new URL("../src/npm-bins.json", import.meta.url),
  JSON.stringify(
    Object.fromEntries(bins.toSorted(([a], [b]) => a.localeCompare(b))),
  ),
);
await writeFile(
  new URL("../src/registry-snapshot.json", import.meta.url),
  text,
);
