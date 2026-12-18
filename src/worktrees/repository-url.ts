// Validates private Git destinations and removes credentials from public URLs.
import type { DispatchFailure } from "../contract.ts";
import { DispatchError } from "../dispatch-error.ts";

type RepositoryFailure = Extract<DispatchFailure, { fix: unknown }>;

export function repositoryError(
  code: RepositoryFailure["code"],
  message: string,
  fix: RepositoryFailure["fix"] = null,
  // The cause stays local: a classified repository failure must explain
  // itself to the operator without losing the original diagnosis.
  cause?: unknown,
) {
  return new DispatchError(message, { code, fix }, { cause });
}

const scheme = /^([a-z][a-z0-9+.-]*):\/\//i;
const helper = /^[^/:]+::/;
const scp = /^(?:([^/@:]+)@)?(\[[^\]]+\]|[^/:]+):/;
const allowed = new Set(["file", "git", "http", "https", "ssh"]);

export function validateRepositoryUrl(url: unknown): void {
  if (
    typeof url !== "string" ||
    !url ||
    url.startsWith("-") ||
    [...url].some(
      (c) =>
        c.charCodeAt(0) < 32 ||
        (c.charCodeAt(0) >= 127 && c.charCodeAt(0) <= 159),
    )
  )
    throw repositoryError("repo_url_invalid", "Invalid repository URL.");
  if (helper.test(url))
    throw repositoryError(
      "repo_transport_denied",
      "Repository transport is denied.",
    );
  const protocol = scheme.exec(url)?.[1].toLowerCase();
  if (protocol && !allowed.has(protocol))
    throw repositoryError(
      "repo_transport_denied",
      "Repository transport is denied.",
    );
  if (protocol) validateNetworkUrl(url, protocol);
  else validateScpUrl(url);
}

function validateScpUrl(url: string) {
  const remote = scp.exec(url);
  if (!remote) return;
  if (remote[1] && !sshUsername(remote[1])) credentials();
  if (remote[2].startsWith("-"))
    throw repositoryError("repo_url_invalid", "Invalid repository URL.");
  // Git splits scp syntax at the first colon, so any further userinfo belongs to
  // the host or the path. It still reaches the ssh command line, and redaction
  // cannot tell a secret there from an ordinary path component.
  if (userinfo(url, remote)) credentials();
  const query = url.indexOf("?");
  if (query >= 0) validateQuery(url.slice(query));
}

function userinfo(url: string, remote: RegExpExecArray) {
  return url.slice(remote[1] ? remote[1].length + 1 : 0).includes("@");
}

function sshUsername(user: string) {
  return (
    /^[a-z_][a-z0-9_.-]{0,31}$/i.test(user) &&
    !/^(?:gh[pousr]_|github_pat_|glpat-|xox[baprs]-)/i.test(user)
  );
}

function credentials(): never {
  throw repositoryError(
    "repo_url_has_credentials",
    "Repository URL contains credentials. Configure a credential helper or SSH credentials on the host.",
  );
}

function validateNetworkUrl(url: string, protocol: string) {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw repositoryError("repo_url_invalid", "Invalid repository URL.");
  }
  const authority = url.slice(url.indexOf("://") + 3).split(/[/?#]/)[0];
  if (
    authority.includes("\\") ||
    parsed.hostname.startsWith("-") ||
    (protocol !== "file" && !parsed.hostname)
  )
    throw repositoryError("repo_url_invalid", "Invalid repository URL.");
  if (
    authority.includes("@") &&
    (protocol !== "ssh" ||
      authority.split("@")[0].includes(":") ||
      !sshUsername(parsed.username))
  )
    credentials();
  validateQuery(parsed.search);
  if (parsed.hash) credentials();
}

function validateQuery(query: string) {
  for (const key of new URLSearchParams(query.replaceAll(";", "&")).keys()) {
    if (
      /signature|token|password|credential|secret|auth|api[-_]?key|^x-(?:amz|goog)-|^(?:sig|key|access_key|expires|policy|key-pair-id|se|sp|sv|sr|sas)$/i.test(
        key,
      )
    )
      credentials();
  }
}

export function publicRepositoryUrl(url: string) {
  if (helper.test(url) || /[\r\n\0]/.test(url)) return "[redacted]";
  if (!scheme.test(url)) {
    const remote = scp.exec(url);
    if (!remote) return url;
    if (userinfo(url, remote)) return "[redacted]";
    return (remote[1] ? url.slice(remote[1].length + 1) : url).split(/[?#]/)[0];
  }
  const match = /^([^:]+:\/\/)([^/?#]*)([^?#]*)/.exec(url);
  if (!match) return "[redacted]";
  return match[1] + match[2].slice(match[2].lastIndexOf("@") + 1) + match[3];
}

export function gitDestination(url: string) {
  validateRepositoryUrl(url);
  return scheme.test(url) || scp.test(url) || url.startsWith("/")
    ? url
    : `./${url}`;
}
