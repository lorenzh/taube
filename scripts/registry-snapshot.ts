import { writeFile } from "node:fs/promises";
import { fetchRegistry } from "../src/registry.ts";

const { text } = await fetchRegistry();
await writeFile(
  new URL("../src/registry-snapshot.json", import.meta.url),
  text,
);
