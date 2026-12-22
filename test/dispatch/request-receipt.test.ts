import { expect, test } from "bun:test";
import type { DirectOptions } from "../../src/direct-session.ts";
import {
  classifyReplay,
  requestRegistration,
} from "../../src/dispatch/request-receipt.ts";

test("verified transfers match by commit and object format across checkout and ref changes", () => {
  const oid = "a".repeat(40);
  const target = { id: "fixture", launcher: "fixture" };
  const request: DirectOptions = {
    caller: { host: "codex", conversationId: "caller", source: "detected" },
    dispatcherCwd: "/caller",
    dispatcherProject: "/caller",
    requestId: "job",
    cwd: "/first",
    repository: { url: "file:///first", ref: "main" },
    verifiedTransfer: { oid, objectFormat: "sha1" },
  };
  const fingerprint = (options: DirectOptions) =>
    requestRegistration(target, options, "prompt").fingerprint;
  expect(fingerprint({ ...request, allowProjectLauncher: true })).not.toBe(
    fingerprint(request),
  );
  expect(
    fingerprint({
      ...request,
      cwd: "/other",
      repository: { url: "file:///other", ref: oid },
      verifiedTransfer: { objectFormat: "sha1", oid },
    }),
  ).toBe(fingerprint(request));
  expect(
    fingerprint({
      ...request,
      verifiedTransfer: { oid: "b".repeat(40), objectFormat: "sha1" },
    }),
  ).not.toBe(fingerprint(request));
  expect(
    fingerprint({
      ...request,
      verifiedTransfer: { oid, objectFormat: "sha256" },
    }),
  ).not.toBe(fingerprint(request));
});

test.each([
  [{ detached: true, requestId: "job" }, true],
  [{ detached: true }, false],
  [{ detached: false, requestId: "job" }, false],
  [{ detached: true, requestId: "alias", alias: true }, false],
  [{ detached: true, requestId: "group", group: true }, false],
  [{ detached: false, localSource: true }, true],
  [{ detached: true, localSource: true }, true],
] as const)("shared replay classification for %j", (input, expected) => {
  expect(classifyReplay(input)).toBe(expected);
});

test("a deferred workflow prompt fingerprints by step, not by the unread prompt", () => {
  const target = { id: "fixture", launcher: "fixture" };
  const request: DirectOptions = {
    caller: { host: "codex", conversationId: "caller", source: "detected" },
    dispatcherCwd: "/caller",
    dispatcherProject: "/caller",
    dispatcher: "run-1",
    requestId: "job",
    cwd: "/work",
    workflow: { runId: "run-1", step: "build" },
  };
  const fingerprint = (options: DirectOptions, prompt?: string) =>
    requestRegistration(target, options, prompt).fingerprint;
  // The continuation reads its prompt after registration, so an identical
  // retry of the same step has to replay instead of raising a conflict.
  expect(fingerprint(request)).toBe(fingerprint({ ...request }));
  expect(
    fingerprint({ ...request, workflow: { runId: "run-1", step: "test" } }),
  ).not.toBe(fingerprint(request));
  // An unread prompt is its own state: no prompt text may impersonate it.
  expect(fingerprint(request, "undefined")).not.toBe(fingerprint(request));
  expect(fingerprint(request, "")).not.toBe(fingerprint(request));
});
