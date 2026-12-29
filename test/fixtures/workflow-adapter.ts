import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function installWorkflowAdapter(
  cwd: string,
  id: string,
  managed = false,
) {
  const dir = join(cwd, "adapters", id);
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "active.json"),
    JSON.stringify({
      manifest: {
        id,
        name: id,
        version: "1.0.0",
        description: "fixture",
        distribution: { npx: { package: `${id}@1.0.0` } },
      },
      installation: {
        command: process.execPath,
        args: [],
        env: {},
        version: "1.0.0",
        ...(managed && { managed: true }),
      },
    }),
  );
}
