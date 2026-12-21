// CLI consent for SSH agent retention and separate destination key setup.
import { createInterface } from "node:readline/promises";
import type { KeyAgent } from "../remote/key-agent.ts";
import type { KeySetup, PublicKey } from "../remote/key-copy.ts";

async function keepKey(name: string) {
  const prompt = createInterface({
    input: process.stdin,
    output: process.stderr,
  });
  const abort = new AbortController();
  prompt.once("close", () => abort.abort());
  prompt.once("SIGINT", () => abort.abort());
  try {
    const answer = await prompt.question(
      `Keep the key for ${name} in the SSH agent? [y/N] `,
      { signal: abort.signal },
    );
    return /^(y|yes)$/i.test(answer.trim());
  } catch {
    return false;
  } finally {
    prompt.close();
  }
}

export function reportAgent(agent: KeyAgent, json?: boolean) {
  if (json || agent.status === "skipped") return;
  const error = agent.errorCode ? " (key_add_failed)" : "";
  const hint = agent.hint ? ` ${agent.hint}` : "";
  console.log(`SSH agent: ${agent.status}${error}${hint}`);
}
export function keyConsent(name: string, requested = false) {
  return {
    name,
    requested,
    ask: process.stdin.isTTY ? () => keepKey(name) : undefined,
  };
}

export function copyArgs(args: string[]) {
  const count = args.filter(
    (a) => a === "--copy-key" || a.startsWith("--copy-key="),
  ).length;
  if (count > 1) throw new Error("Specify --copy-key only once.");
  return args.map((arg, i) =>
    arg === "--copy-key" && (!args[i + 1] || args[i + 1].startsWith("-"))
      ? "--copy-key="
      : arg,
  );
}
export function reportSetup(setup: KeySetup, json?: boolean) {
  if (json || setup.status === "skipped") return;
  const code = setup.errorCode ? ` (${setup.errorCode})` : "";
  console.log(`Key login: ${setup.status}${code} ${setup.hint ?? ""}`.trim());
}

export async function selectKey(keys: PublicKey[], destination: string) {
  const prompt = createInterface({
    input: process.stdin,
    output: process.stderr,
  });
  const abort = new AbortController();
  prompt.once("close", () => abort.abort());
  prompt.once("SIGINT", () => abort.abort());
  const ask = (text: string) => prompt.question(text, { signal: abort.signal });
  try {
    let choice = keys[0];
    if (keys.length > 1) {
      console.error(`Public keys for ${destination}`);
      for (const [i, key] of keys.entries())
        console.error(
          `${i + 1}. ${JSON.stringify(key.path)}  ${key.fingerprint}`,
        );
      const number = (await ask("Key number [Enter to skip] ")).trim();
      if (!/^[1-9]\d*$/.test(number)) return;
      choice = keys[Number(number) - 1];
      if (!choice) return;
    }
    const label = `${JSON.stringify(choice.path)} (${choice.fingerprint})`;
    const answer = await ask(
      `Copy public key ${label} to ${destination} with ssh-copy-id? [y/N] `,
    );
    if (/^(y|yes)$/i.test(answer.trim())) return choice;
  } catch {
    return;
  } finally {
    prompt.close();
  }
}
