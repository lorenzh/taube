// Compare current result and worktree tips with receiver-recorded delivery.
import type { SessionRecord } from "../contract.ts";
import { repositoryGit } from "./repository-git.ts";
import { repositoryPath } from "./repository-owner.ts";

export async function repositoryRefs(
  id: string,
  generation: string | undefined,
  sessions: SessionRecord[],
  signal?: AbortSignal,
) {
  const output = await repositoryGit(
    repositoryPath(id),
    [
      "for-each-ref",
      "--format=%(refname) %(objectname)",
      "refs/taube/results",
      "refs/heads",
      "refs/tags",
    ],
    { signal },
  );
  return output
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [ref, oid] = line.split(" ");
      const delivered =
        !!generation &&
        sessions.some((s) => {
          const tree = s.worktree;
          if (
            tree?.repository?.id !== id ||
            tree.repository.generation !== generation
          )
            return false;
          const matches =
            ref === `refs/taube/results/${s.id}` ||
            ref === `refs/heads/${tree.branch}`;
          const delivery = tree.delivery;
          return (
            matches &&
            delivery?.ref === `refs/taube/results/${s.id}` &&
            delivery?.oid === oid &&
            ["pushed", "fetched"].includes(delivery.status)
          );
        });
      return { ref, oid, delivered };
    });
}
