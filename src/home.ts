import { homedir } from "node:os";
import { join, resolve } from "node:path";

export function taubeHome(): string {
  return resolve(process.env.LOSOFT_TABE_HOME || join(homedir(), ".taube"));
}
