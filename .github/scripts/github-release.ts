import { execFileSync } from "node:child_process";
import { headings, parseSubject } from "./conventional.ts";

// Last main commit before the release-notes rollout. This also covers
// skipped pushes between the rollout and the first publish.
export const bootstrap = "e1fd8c927b5b2d96be9a485d74e3037b7a91067e";
const shaPattern = /^[0-9a-f]{40}$/;
const versionTag = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
interface Release {
  tag_name: string;
  draft: boolean;
  prerelease: boolean;
  name: string;
  body: string;
}

function git(...args: string[]) {
  return execFileSync("git", args, {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  }).trimEnd();
}

const escapeMarkdown = (value: string) =>
  value.replace(/[\\`*_[\]<>|~&@]/g, "\\$&");

export function notes(base: string, sha: string) {
  const groups = new Map<string, string[]>();
  const records = git(
    "log",
    "--first-parent",
    "--reverse",
    "--format=%H%x09%s",
    `${base}..${sha}`,
  );
  for (const record of records ? records.split("\n") : []) {
    const hash = record.slice(0, 40);
    if (!shaPattern.test(hash))
      throw new Error("Expected a commit in the release range");
    const subject = record.slice(41);
    const parsed = parseSubject(subject);
    const heading = parsed ? headings[parsed.type] : "Other changes";
    const breaking = parsed?.breaking ? "**Breaking** " : "";
    const scope = parsed?.scope ? `**${escapeMarkdown(parsed.scope)}**: ` : "";
    const line = `- ${breaking}${scope}${escapeMarkdown(parsed?.description ?? subject)} (${hash.slice(0, 12)})`;
    const group = groups.get(heading) ?? [];
    group.push(line);
    groups.set(heading, group);
  }
  return [...Object.values(headings), "Other changes"]
    .filter((name) => groups.has(name))
    .map((name) => `## ${name}\n\n${groups.get(name)?.join("\n")}`)
    .concat(`<!-- taube-release ${base}..${sha} -->`)
    .join("\n\n");
}

export function previousBase(
  sha: string,
  releases: Release[],
  fallback = bootstrap,
) {
  const published = new Set(
    releases
      .filter((r) => !r.draft && !r.prerelease && versionTag.test(r.tag_name))
      .map((r) => r.tag_name),
  );
  const history = git(
    "log",
    "--first-parent",
    "--decorate=full",
    "--format=%H%x09%D",
    `${sha}^`,
  );
  let sawFallback = false;
  for (const row of history.split("\n")) {
    const commit = row.slice(0, 40);
    sawFallback ||= commit === fallback;
    const refs = row.slice(41).split(", ");
    if (
      refs.some(
        (ref) =>
          ref.startsWith("tag: refs/tags/") &&
          published.has(ref.slice("tag: refs/tags/".length)),
      )
    )
      return commit;
  }
  if (!sawFallback)
    throw new Error("Release bootstrap is outside main history");
  return fallback;
}

async function api(path: string, body?: unknown, allowMissing = false) {
  const url = `${process.env.GITHUB_API_URL}/repos/${process.env.GITHUB_REPOSITORY}/${path}`;
  const response = await fetch(url, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      Authorization: `Bearer ${process.env.GH_TOKEN}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (response.status === 404 && allowMissing) return undefined;
  if (!response.ok)
    throw new Error(`GitHub returned HTTP ${response.status} for ${path}`);
  return response.json();
}

type Request = typeof api;

function verifyPushedVersion(tag: string, version: string, sha: string) {
  if (
    !versionTag.test(tag) ||
    !shaPattern.test(sha) ||
    git("rev-parse", "HEAD") !== sha ||
    JSON.parse(git("show", `${sha}:package.json`)).version !== version
  )
    throw new Error("Expected the verified version at the push SHA");
}

async function listReleases(request: Request) {
  const releases: Release[] = [];
  for (let page = 1; ; page++) {
    const batch: Release[] = await request(
      `releases?per_page=100&page=${page}`,
    );
    releases.push(...batch);
    if (batch.length < 100) break;
  }
  return releases;
}

async function verifyTagTarget(
  request: Request,
  ref: { object: { type: string; sha: string } },
  tag: string,
  sha: string,
) {
  let object = ref.object;
  while (object.type === "tag")
    object = (await request(`git/tags/${object.sha}`)).object;
  if (object.type !== "commit" || object.sha !== sha)
    throw new Error(`Tag ${tag} points elsewhere`);
}

// A later backfill can change the nearest released ancestor. Verify the
// original range instead of regenerating against today's releases.
function verifyExistingRelease(
  existing: Release,
  hasRef: boolean,
  tag: string,
  sha: string,
  approvedNotes?: string,
) {
  const marker =
    /<!-- taube-release ([0-9a-f]{40})\.\.([0-9a-f]{40}) -->$/.exec(
      existing.body ?? "",
    );
  const sameShape =
    hasRef &&
    !existing.draft &&
    !existing.prerelease &&
    existing.name === tag &&
    marker?.[2] === sha;
  if (
    !sameShape ||
    !git("rev-list", "--first-parent", `${sha}^`)
      .split("\n")
      .includes(marker[1]) ||
    existing.body !== (approvedNotes ?? notes(marker[1], sha))
  )
    throw new Error(`Existing release ${tag} differs`);
}

export async function createRelease(
  version: string,
  sha: string,
  request = api,
  fallback = bootstrap,
  approvedNotes?: string,
) {
  const tag = `v${version}`;
  verifyPushedVersion(tag, version, sha);

  const releases = await listReleases(request);
  const existing = releases.find((r) => r.tag_name === tag);
  const ref = await request(`git/ref/tags/${tag}`, undefined, true);
  if (ref) await verifyTagTarget(request, ref, tag, sha);
  if (existing) {
    verifyExistingRelease(existing, Boolean(ref), tag, sha, approvedNotes);
    return;
  }

  const body =
    approvedNotes ?? notes(previousBase(sha, releases, fallback), sha);
  if (!ref) await request("git/refs", { ref: `refs/tags/${tag}`, sha });
  await request("releases", {
    tag_name: tag,
    target_commitish: sha,
    name: tag,
    body,
    make_latest: "legacy",
  });
}

if (import.meta.main)
  await createRelease(
    process.env.VERSION ?? "",
    process.env.GITHUB_SHA ?? "",
    api,
    bootstrap,
    process.env.RELEASE_NOTES,
  );
