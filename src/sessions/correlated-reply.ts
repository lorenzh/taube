// Selects the reply belonging to the originating workflow attempt and its answer chain.
import type { CallerEvent, TurnMessage } from "../contract.ts";

type Correlation =
  | { kind: "original" }
  | { kind: "answer"; turn: number }
  | {
      kind: "failed";
      code: "correlated_reply_missing" | "correlated_delivery_unresolved";
    };

const unresolved = {
  kind: "failed",
  code: "correlated_delivery_unresolved",
} as const;

function linkedTurn(
  questionId: string,
  events: CallerEvent[],
  messages: TurnMessage[],
) {
  const outcome = events.find(
    (item) =>
      (item.type === "question_answered" || item.type === "question_closed") &&
      item.questionId === questionId,
  );
  const matching = messages.filter(
    (message) => message.answersQuestionId === questionId,
  );
  const [linked] = matching;
  if (!outcome || matching.length > 1) return unresolved;
  if (outcome.type !== "question_answered" || outcome.delivery !== "follow_up")
    return linked ? unresolved : undefined;
  if (
    linked?.status !== "delivered" ||
    linked.promptDelivered !== true ||
    linked.turnNumber === null
  )
    return unresolved;
  return { kind: "answer", turn: linked.turnNumber } as const;
}

export function correlatedReply(
  origin: number,
  events: CallerEvent[],
  messages: TurnMessage[],
): Correlation {
  const reachable = new Set([origin]);
  let result: Correlation = { kind: "original" };
  for (const event of events) {
    if (
      event.type !== "question_asked" ||
      !reachable.has(event.originatingTurn ?? 0)
    )
      continue;
    const linked = linkedTurn(event.questionId, events, messages);
    if (!linked) continue;
    if (linked.kind === "failed") return linked;
    reachable.add(linked.turn);
    result = linked;
  }
  return result;
}
