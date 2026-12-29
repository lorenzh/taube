import { readFile } from "node:fs/promises";
import type { BunPlugin } from "bun";

// Substitute native discovery and launch only in the disposable test bundle.
export function fixtureMuxTransport(driver: string): BunPlugin {
  return {
    name: "fixture-transport",
    setup(builder) {
      builder.onLoad(
        { filter: /\/remote\/admission\.ts$/ },
        async ({ path }) => {
          const contents = (await readFile(path, "utf8"))
            .replace('"/usr/bin/python3"', JSON.stringify(driver))
            .replace(
              /export function muxExecutable\(\) \{[\s\S]*?\n\}/,
              'export function muxExecutable() { return { inode: "fixture", sha256: "fixture" }; }',
            );
          return { contents, loader: "ts" };
        },
      );
      builder.onLoad({ filter: /\/remote\/control\.ts$/ }, async ({ path }) => {
        const source = await readFile(path, "utf8");
        return {
          loader: "ts",
          contents: `${source.slice(0, source.indexOf("export async function inspectConnection"))}
                export async function inspectConnection() {
                  const value = process.env.TAUBE_OBSERVED;
                  return { connection: value === "observed" ? "open" : "none",
                    connectionErrorCode: value === "failed" ? "connection_check_failed" : null,
                    masterGeneration: value === "observed" ? value : null };
                }
              `,
        };
      });
    },
  };
}
