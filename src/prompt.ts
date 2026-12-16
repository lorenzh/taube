import { readFile } from "node:fs/promises";
import { addAbortSignal } from "node:stream";
import { text } from "node:stream/consumers";
import { DispatchError } from "./dispatch-error.ts";
import { muxPrompt } from "./remote/mux-receiver.ts";

type PromptSource = { prompt?: string; promptFile?: string };

export function promptSource(
  prompt?: string,
  promptFile?: string,
): PromptSource {
  if (prompt !== undefined && promptFile !== undefined)
    throw new Error("Choose either --prompt or --prompt-file.");
  if (promptFile !== undefined && !promptFile.trim())
    throw new Error("--prompt-file needs a file path.");
  return { prompt, promptFile };
}

export async function readPrompt(
  { prompt, promptFile }: PromptSource,
  signal?: AbortSignal,
  defaultPrompt?: string,
): Promise<string> {
  let instruction: string;
  if (prompt !== undefined) instruction = prompt;
  else if (promptFile !== undefined)
    instruction = await readFile(promptFile, { encoding: "utf8", signal });
  else {
    if (defaultPrompt !== undefined && process.stdin.isTTY)
      return defaultPrompt;
    instruction =
      muxPrompt() ??
      (await text(
        signal ? addAbortSignal(signal, process.stdin) : process.stdin,
      ));
    if (defaultPrompt !== undefined && !instruction.trim())
      return defaultPrompt;
  }
  if (!instruction.trim())
    throw new DispatchError(
      "Supply a non-empty instruction with --prompt, --prompt-file or stdin.",
      { code: "prompt_empty" },
    );
  return instruction;
}
