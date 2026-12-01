import { accessSync, constants as fsConstants, statSync } from "node:fs";
import { delimiter, resolve } from "node:path";
import { readAuth } from "./auth-state.ts";

export const targets = [
  {
    id: "codex",
    profile: "codex",
    launcher: "codex-acp",
    effortOption: "reasoning_effort",
  },
  {
    id: "claude",
    profile: "claude",
    launcher: "claude-agent-acp",
    effortOption: "effort",
  },
  {
    id: "grok",
    profile: "grok-build",
    launcher: "grok",
    effortOption: "reasoning_effort",
  },
  {
    id: "cursor",
    profile: "cursor",
    launcher: "cursor-agent",
    effortOption: null,
  },
] as const;

export type Target = (typeof targets)[number];

export function executableOnPath(command: string) {
  const extensions =
    process.platform === "win32"
      ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";")
      : [""];
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    for (const extension of extensions) {
      const candidate = resolve(directory, command + extension);
      try {
        accessSync(candidate, fsConstants.X_OK);
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        // Continue searching PATH.
      }
    }
  }
}

export async function surfaces() {
  const entries = await Promise.all(
    targets.map(async ({ id, profile, effortOption, launcher }) => ({
      id,
      profile,
      effortOption,
      launcher: {
        command: launcher,
        onPath: Boolean(executableOnPath(launcher)),
      },
      ...(await readAuth(id)),
    })),
  );
  return { targets: entries };
}
