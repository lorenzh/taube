import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import type {
  PermissionOption,
  ToolCallUpdate,
  ToolKind,
} from "@agentclientprotocol/sdk";

const supported = new Set([
  "allow_once",
  "allow_always",
  "reject_once",
  "reject_always",
]);
// Bound the entire pending list to one loopback datagram, even with maximum-length IDs.
const maxPending = 12;
const maxOptions = 12;
const optionIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9.:_-]{0,95}$/u;
type Summary = { toolKind?: ToolKind; toolTitle?: string };
type ShellAction = { command: string; cwd: string };

// The codex-acp command approval contains { command, cwd }. Network, sandbox
// profile and other compound approvals cannot be represented by a Bash check.
export function shellAction(call: ToolCallUpdate): ShellAction | undefined {
  const input = call.rawInput;
  if (
    call.kind !== "execute" ||
    call.content?.length ||
    !input ||
    typeof input !== "object" ||
    !("command" in input) ||
    !("cwd" in input) ||
    Object.keys(input).length !== 2
  )
    return;
  const { command, cwd } = input;
  if (
    typeof command !== "string" ||
    !command.trim() ||
    typeof cwd !== "string" ||
    !isAbsolute(cwd) ||
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(command + cwd)
  )
    return;
  // Bound the encoded object, including escaping, within the list packet budget.
  const action = { command, cwd };
  if (Buffer.byteLength(JSON.stringify(action)) <= 2048) return action;
}
type Pending = Summary & {
  requestId: string;
  options: Pick<PermissionOption, "optionId" | "kind">[];
};
export type PermissionCommand =
  | { action: "list" }
  | { action: "list-actions" }
  | { action: "select"; requestId: string; optionId: string }
  | { action: "cancel"; requestId: string };

export class CallerPermissions {
  private pending = new Map<
    string,
    {
      view: Pending;
      action?: ShellAction;
      deadline: number;
      finish: (option?: string) => void;
    }
  >();
  private closed = false;
  private readonly timeoutMs: number;
  constructor(timeoutMs = 60_000) {
    this.timeoutMs = timeoutMs;
  }

  get hasPending() {
    return this.pending.size > 0;
  }

  request(
    summary: Summary,
    options: PermissionOption[],
    signal: AbortSignal,
    action?: ShellAction,
  ): Promise<string | undefined> {
    if (
      this.closed ||
      signal.aborted ||
      this.pending.size >= maxPending ||
      !Array.isArray(options) ||
      !options.length ||
      options.length > maxOptions ||
      options.some(
        (option) =>
          !option ||
          typeof option.optionId !== "string" ||
          !optionIdPattern.test(option.optionId) ||
          !supported.has(option.kind),
      ) ||
      new Set(options.map((option) => option.optionId)).size !== options.length
    )
      return Promise.resolve(undefined);
    const requestId = randomUUID();
    const view = {
      ...summary,
      requestId,
      options: options.map(({ kind, optionId }) => ({ kind, optionId })),
    };
    return new Promise((resolve) => {
      const finish = (option?: string) => {
        this.pending.delete(requestId);
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        resolve(option);
      };
      const cancel = () => finish();
      const timer = setTimeout(cancel, this.timeoutMs);
      this.pending.set(requestId, {
        view,
        action,
        deadline: performance.now() + this.timeoutMs,
        finish,
      });
      signal.addEventListener("abort", cancel, { once: true });
    });
  }

  handle(command: PermissionCommand) {
    for (const entry of this.pending.values())
      if (performance.now() >= entry.deadline) entry.finish();
    const fields = Object.keys(command).length;
    if (command.action === "list" || command.action === "list-actions") {
      if (fields !== 1) return;
      return {
        requests: Array.from(this.pending.values(), (entry) =>
          command.action === "list-actions" && entry.action
            ? { ...entry.view, action: entry.action }
            : entry.view,
        ),
      };
    }
    const entry = this.pending.get(command.requestId);
    if (!entry) return;
    if (command.action === "cancel" && fields === 2) entry.finish();
    else if (
      command.action === "select" &&
      fields === 3 &&
      entry.view.options.some((option) => option.optionId === command.optionId)
    )
      entry.finish(command.optionId);
    else return;
    return { accepted: true };
  }

  close() {
    this.closed = true;
    for (const entry of this.pending.values()) entry.finish();
  }
}
