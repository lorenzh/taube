// Loose stand-ins for the `claude-code` modules that Claude Code injects into
// plugin code at run time; they let `tsc` check the plugin and its tests
// without installing Claude Code. They type only what the plugin uses, with
// `any` for the host's payloads, and cannot catch a drift from the real API.

declare module "claude-code" {
  /** The host API that every handler receives as its first argument. */
  export interface EngineInterface {
    // biome-ignore lint/suspicious/noExplicitAny: the host's API is not typed here.
    [namespace: string]: any;
  }

  // biome-ignore lint/suspicious/noExplicitAny: handlers vary per event.
  type Handler = (host: any, event: any, next: any) => unknown;

  /** Registers a handler for a host event, optionally filtered by a payload. */
  export interface On {
    (name: string, handler: Handler): void;
    // biome-ignore lint/suspicious/noExplicitAny: filters vary per event.
    (name: string, filter: any, handler: Handler): void;
  }

  /** The function a plugin exports as `register`. */
  export type Register = (on: On) => void;
}

declare module "claude-code/testing" {
  import type { On } from "claude-code";

  /** Defines a test that runs against a scripted host. */
  export function test(
    name: string,
    // biome-ignore lint/suspicious/noExplicitAny: the scripted host is not typed here.
    body: (host: any, on: On) => unknown,
  ): void;

  /** Starts an assertion; the matcher chain is not typed here. */
  // biome-ignore lint/suspicious/noExplicitAny: the matcher chain is not typed here.
  export function expect(value?: unknown): any;
}
