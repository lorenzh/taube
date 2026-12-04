import { fileURLToPath } from "node:url";

// Subprocess CLI tests must not discover real adapters through a live index.
process.env.TAUBE_REGISTRY_FILE = fileURLToPath(
  new URL("./offline-registry.json", import.meta.url),
);
process.env.TAUBE_OFFLINE = "1";
