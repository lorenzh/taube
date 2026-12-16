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
