import { homedir } from "node:os";
import { resolve } from "node:path";

export function taubeHome(): string {
  const { LOSOFT_TAUBE_HOME, LOSOFT_TABE_HOME } = process.env;
  for (const path of [LOSOFT_TAUBE_HOME, LOSOFT_TABE_HOME]) {
    if (path?.trim()) return resolve(path);
  }
  return resolve(homedir(), ".taube");
}

export function taubeChildEnv(): NodeJS.ProcessEnv {
  const home = taubeHome();
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    // Windows treats differently cased environment keys as the same key.
    const name = process.platform === "win32" ? key.toUpperCase() : key;
    if (name === "LOSOFT_TABE_HOME" || name === "LOSOFT_TAUBE_HOME")
      delete env[key];
  }
  env.LOSOFT_TAUBE_HOME = home;
  return env;
}
