// Receiver commands run via the configured launcher. Recheck the session
// scope and pinned ref on every leg, including a retry of the acknowledgement.
import { verifyReceiverHome } from "../config/receiver-home.ts";
import { DispatchError } from "../dispatch-error.ts";
import { sessionScope } from "../session-cli.ts";
import { isTerminal, listSessions } from "../sessions.ts";
import {
  bundle,
  fail,
  format,
  git,
  type Source,
  scratch,
  send,
} from "../worktrees/bundle.ts";
import { acknowledgeFetch } from "../worktrees/delivery.ts";
import { knownObjects, upload } from "../worktrees/local-transfer.ts";
import {
  beginRepository,
  finishClaim,
  type RepositoryClaim,
  repositoryPath,
  verifyClaim,
} from "../worktrees/repository-owner.ts";
import { resolveSetup } from "../worktrees/setup.ts";

type FetchRequest = {
  sessionId: string;
  dispatcher?: string;
  oid?: string;
  claim?: RepositoryClaim;
};
type Input = FetchRequest & {
  binding: string;
  source: Source;
  skip: boolean;
  setup?: string;
};
async function authorized(input: FetchRequest) {
  const { sessionId, dispatcher } = input;
  const scope = sessionScope({ dispatcher });
  const session = (await listSessions()).find(
    (s) => s.id === sessionId && s.dispatcher === scope,
  );
  const tree = session?.worktree;
  const repo = tree?.repository;
  const delivery = tree?.delivery;
  if (
    !session ||
    !isTerminal(session.status) ||
    !tree ||
    !repo?.generation ||
    !delivery?.oid ||
    delivery.ref !== `refs/taube/results/${sessionId}`
  )
    fail("repo_result_unavailable");
  const { oid, ref } = delivery;
  if (input.oid !== undefined && input.oid !== oid)
    fail("repo_result_unavailable");
  return { session, repo, oid, ref, base: tree.base };
}
async function result(op: string, input: FetchRequest) {
  const { repo, oid, ref, base, session } = await authorized(input);
  const cwd = repositoryPath(repo.id);
  const options = {
    id: repo.id,
    source: repo.source,
    generation: repo.generation,
    sessionId: session.id,
    kind: "transfer" as const,
  };
  const claim = op === "result" ? await beginRepository(options) : input.claim;
  if (
    claim?.kind !== "transfer" ||
    claim.sessionId !== session.id ||
    claim.id !== repo.id ||
    claim.generation !== repo.generation
  )
    fail();
  let retain = false;
  try {
    await verifyClaim(claim);
    if ((await git(cwd, "rev-parse", "--verify", ref).catch(() => "")) !== oid)
      fail("repo_result_unavailable");
    const objectFormat = await format(cwd);
    if (op === "result") {
      retain = true;
      return { oid, base, objectFormat, claim };
    }
    if (input.oid !== oid) fail();
    if (op === "ack") {
      await acknowledgeFetch(session, oid);
      return { ok: true };
    }
    if (op !== "download") fail();
    await scratch(async (file) => {
      await bundle(cwd, file, { oid, objectFormat }, [base]);
      await verifyClaim(claim);
      await send(file);
    });
    retain = true;
  } finally {
    if (!retain) await finishClaim(claim);
  }
}
async function operation(op: string, input: Input) {
  if (op === "release") {
    if (input.claim?.kind !== "transfer") fail();
    await finishClaim(input.claim).catch(() => undefined);
    return { ok: true };
  }
  if (["result", "download", "ack"].includes(op)) return result(op, input);
  await verifyReceiverHome(input.binding);
  if (input.setup) await resolveSetup(input.setup);
  if (op === "known") return { known: await knownObjects(input.source) };
  if (op === "upload") return upload(input.source, input.skip);
  fail();
}
export async function receiverTransfer(
  op: string | undefined,
  encoded: string | undefined,
) {
  if (!op || !encoded) fail();
  try {
    const reply = await operation(
      op,
      JSON.parse(Buffer.from(encoded, "base64url").toString()),
    );
    if (reply) console.log(JSON.stringify(reply));
    return 0;
  } catch (error) {
    if (op === "download") return 1;
    console.log(
      JSON.stringify({
        failure:
          error instanceof DispatchError
            ? error.failure
            : { code: "repo_transfer_incomplete" },
      }),
    );
    return 0;
  }
}
