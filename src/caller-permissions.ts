import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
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
type ShellAction = {
  command: string;
  cwd: string;
  title?: string;
  description?: string;
  truncated?: true;
};
type EditAction = { paths: string[]; pathsOmitted?: true };
type PermissionAction = ShellAction | EditAction;

const maxActionBytes = 2048;
const maxDescriptionBytes = 1024;
const maxTitleBytes = 128;
const maxSubjectBytes = 800;
const truncation = " [truncated]";
const unsafeText = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const unsafeCharacters = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

function jsonBytes(value: unknown) {
  return Buffer.byteLength(JSON.stringify(value));
}

function boundedText(value: string, budget: number): string {
  // Every UTF-16 code unit needs at least one byte in JSON.
  if (value.length < budget && jsonBytes(value) <= budget) return value;
  let bytes = jsonBytes(truncation);
  let prefix = "";
  for (const character of value) {
    bytes += jsonBytes(character) - 2;
    if (bytes > budget) break;
    prefix += character;
  }
  return prefix + truncation;
}

function label(value: unknown) {
  return typeof value === "string" && value.trim()
    ? boundedText(value.replaceAll(unsafeCharacters, " "), 256)
    : undefined;
}

function escapeControls(value: string) {
  return value.replaceAll(
    unsafeCharacters,
    (character) => `\\u{${character.codePointAt(0)?.toString(16)}}`,
  );
}

// The relay needs an explicit directory and a string command. Allowances also
// accept argv and the Claude adapter's implicit session working directory.
function shellInput(
  call: ToolCallUpdate,
  input: Record<string, unknown> | undefined,
  claudeShellInput: boolean,
  sessionCwd?: string,
) {
  if (!input) return;
  const rawDescription =
    typeof input.description === "string"
      ? input.description
      : input.command_description;
  const description =
    claudeShellInput && typeof rawDescription === "string"
      ? rawDescription
      : undefined;
  const content = call.content?.[0];
  const cwd = claudeShellInput && !("cwd" in input) ? sessionCwd : input.cwd;
  if (
    (claudeShellInput && "name" in call && call.name !== "Bash") ||
    Object.keys(input).some(
      (key) =>
        key !== "command" &&
        key !== "cwd" &&
        !(
          claudeShellInput &&
          (key === "description" ||
            key === "command_description" ||
            (sessionCwd !== undefined && key === "timeout"))
        ),
    ) ||
    (call.content?.length &&
      !(
        description !== undefined &&
        call.content.length === 1 &&
        content?.type === "content" &&
        content.content?.type === "text" &&
        content.content.text === description
      )) ||
    typeof cwd !== "string" ||
    !isAbsolute(cwd) ||
    unsafeText.test(cwd)
  )
    return;
  return { command: input.command, cwd, description };
}

function validCommand(command: unknown): command is string {
  return (
    typeof command === "string" && !!command.trim() && !unsafeText.test(command)
  );
}

function inside(root: string, path: string) {
  const part = relative(root, path);
  return part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part);
}

export function allowanceCommand(
  call: ToolCallUpdate,
  claude: boolean,
  sessionCwd: string,
) {
  const input = shellInput(
    call,
    inputObject(call.rawInput),
    claude,
    sessionCwd,
  );
  if (!input) return;
  try {
    if (
      !inside(realpathSync.native(sessionCwd), realpathSync.native(input.cwd))
    )
      return;
  } catch {
    return;
  }
  let command = input.command;
  if (Array.isArray(command)) {
    if (
      !command.length ||
      !command.every((word) => validCommand(word) && !/\s/u.test(word))
    )
      return;
    command = command.join(" ");
  }
  if (validCommand(command) && !/[;&|<>$`()]/u.test(command)) return command;
}

function shellAction(
  call: ToolCallUpdate,
  input: Record<string, unknown> | undefined,
  claudeShellInput: boolean,
): ShellAction | undefined {
  const shell = shellInput(call, input, claudeShellInput);
  if (!shell || !validCommand(shell.command)) return;
  const { command, cwd, description } = shell;
  const action = {
    command,
    cwd,
    title: claudeShellInput ? label(call.title) : undefined,
    description: label(description),
  };
  if (jsonBytes(action) <= maxActionBytes) return action;
  const preview = { ...action, command: "", truncated: true } as const;
  const budget = maxActionBytes - jsonBytes(preview) + 2;
  if (budget >= jsonBytes(truncation))
    return { ...preview, command: boundedText(command, budget) };
}

function editAction(
  call: ToolCallUpdate,
  input: Record<string, unknown> | undefined,
  includeDiffPaths = false,
): EditAction | undefined {
  const seen = new Set<string>();
  const paths: string[] = [];
  function add(path: unknown) {
    if (typeof path !== "string" || !path || seen.has(path)) return;
    if (paths.length === 8) return true;
    seen.add(path);
    paths.push(boundedText(escapeControls(path), 240));
  }
  add(input?.file_path);
  if (
    Array.isArray(call.locations) &&
    call.locations.some((location) => add(location?.path))
  )
    return { paths, pathsOmitted: true };
  if (includeDiffPaths && paths.length === 0) {
    add(input?.path);
    if (
      Array.isArray(call.content) &&
      call.content.some((entry) => entry?.type === "diff" && add(entry.path))
    )
      return { paths, pathsOmitted: true };
  }
  if (paths.length) return { paths };
}

export function permissionAction(
  call: ToolCallUpdate,
  claudeShellInput = false,
): PermissionAction | undefined {
  const input = inputObject(call.rawInput);
  if (call.kind === "execute")
    return shellAction(call, input, claudeShellInput);
  if (call.kind === "edit") return editAction(call, input);
}

function inputObject(raw: unknown) {
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : undefined;
}

// Keep generic inputs legible without copying large or deeply nested payloads.
const sensitiveKey =
  /(?:password|passwd|secret|token|credential|api[-_]?key|authorization|(?:^|[-_])(?:auth|pat)(?:$|[-_])|cookie|private[-_]?key)/iu;
function sensitiveFlag(value: string) {
  return (
    value.startsWith("--") && sensitiveKey.test(value.slice(2).split("=", 1)[0])
  );
}

function takesSensitiveValue(flag: unknown) {
  return typeof flag === "string" && !flag.includes("=") && sensitiveFlag(flag);
}

function redactInlineFlag(value: string) {
  const equals = value.indexOf("=");
  return equals !== -1 && sensitiveFlag(value)
    ? `${value.slice(0, equals)}=[redacted]`
    : value;
}

function previewInput(value: unknown, depth = 0): string {
  if (typeof value === "string")
    return JSON.stringify(boundedText(redactInlineFlag(value), 160));
  if (!value || typeof value !== "object") return String(value);
  if (depth >= 4) return truncation.trimStart();
  const array = Array.isArray(value);
  const entries = Object.entries(value);
  const items = entries
    .slice(0, 6)
    .map(([key, item], index) =>
      array
        ? takesSensitiveValue(value[index - 1])
          ? '"[redacted]"'
          : previewInput(item, depth + 1)
        : `${JSON.stringify(boundedText(key, 80))}: ${sensitiveKey.test(key) ? '"[redacted]"' : previewInput(item, depth + 1)}`,
    );
  if (entries.length > items.length) items.push(truncation.trimStart());
  return array ? `[${items.join(", ")}]` : `{${items.join(", ")}}`;
}

function displayCommand(command: unknown) {
  if (typeof command === "string") return command.trim() ? command : undefined;
  if (!Array.isArray(command) || !command.length) return;

  const words: string[] = [];
  for (const [index, argument] of command.entries()) {
    if (typeof argument !== "string") return;
    const word = takesSensitiveValue(command[index - 1])
      ? "[redacted]"
      : redactInlineFlag(argument);
    words.push(
      word && !/[^A-Za-z0-9_./:=@%+,-]/u.test(word)
        ? word
        : `'${word.replaceAll("'", "'\\''")}'`,
    );
  }
  return words.join(" ");
}

function nestedExpression(ch: string, next: string, quote: string) {
  // A nested shell expression can contain its own quoting and word boundaries.
  return (
    quote !== "'" &&
    (ch === "`" || (ch === "$" && (next === "(" || next === "{")))
  );
}

function escapedCharacter(command: string, index: number, quote: string) {
  const ch = command[index];
  if (ch === "\n") return "";
  if (quote && !['"', "\\", "$", "`"].includes(ch)) return `\\${ch}`;
  return ch;
}

function quoteAfter(ch: string, quote: string) {
  if (quote) return ch === quote ? "" : quote;
  return ch === "'" || ch === '"' ? ch : "";
}

function journalWord(command: string, index: number) {
  let quote = "";
  let word = "";
  while (index < command.length) {
    const ch = command[index];
    if (!quote && /\s/u.test(ch)) break;
    index++;
    if (nestedExpression(ch, command[index], quote)) return;
    if (ch === "\\" && quote !== "'") {
      if (index === command.length) return;
      word += escapedCharacter(command, index++, quote);
      continue;
    }
    const nextQuote = quoteAfter(ch, quote);
    if (nextQuote === quote) word += ch;
    quote = nextQuote;
  }
  if (quote) return;
  return { word, end: index };
}

// Parse argument boundaries only. No expansion or command execution takes place.
function journalCommand(command: unknown) {
  if (typeof command !== "string") return displayCommand(command);
  let result = "";
  let redactNext = false;
  let index = 0;
  while (index < command.length) {
    // A standalone line continuation is whitespace formatting, not a flag value.
    if (command.startsWith("\\\n", index)) {
      result += command.slice(index, index + 2);
      index += 2;
      continue;
    }
    if (/\s/u.test(command[index])) {
      result += command[index++];
      continue;
    }
    const start = index;
    const parsed = journalWord(command, index);
    if (!parsed) return;
    const { word, end } = parsed;
    index = end;
    if (redactNext) result += "[redacted]";
    else if (word.includes("=") && sensitiveFlag(word))
      result += redactInlineFlag(word);
    else result += command.slice(start, index);
    redactNext = takesSensitiveValue(word);
  }
  return result.trim() ? result : undefined;
}

export function journalSubject(
  call: ToolCallUpdate,
  kind: ToolKind,
  fallback: string,
) {
  const input = inputObject(call.rawInput);
  const command =
    kind === "execute" ? journalCommand(input?.command) : undefined;
  const files =
    kind === "execute"
      ? undefined
      : editAction(
          call,
          input,
          kind === "edit" || kind === "delete" || kind === "move",
        );
  const subject = command ? escapeControls(command) : files?.paths[0];
  const description =
    permissionSubject(call, kind, { command, files }) ?? fallback;
  return {
    title: boundedText(subject ?? fallback, maxTitleBytes),
    // True when a command or path supplied the title, not the fallback.
    titled: subject !== undefined,
    description: boundedText(description, maxSubjectBytes),
  };
}

function commandSubject(
  input: Record<string, unknown>,
  command: string,
  journal: boolean,
) {
  const directory =
    typeof input.cwd === "string" && input.cwd.trim()
      ? boundedText(escapeControls(input.cwd), 205)
      : "unknown (adapter did not report it)";
  const { cwd, description, command_description, ...extra } = input;
  delete extra.command;
  const extraInput = Object.keys(extra).length > 0;
  const subject = `Command: ${boundedText(escapeControls(command), extraInput ? 250 : 550)}\nDirectory: ${directory}`;
  return extraInput && !journal
    ? `${subject}\nInput: ${boundedText(escapeControls(previewInput(extra)), 300)}`
    : subject;
}

function permissionSubject(
  call: ToolCallUpdate,
  kind: ToolKind,
  journal?: { command?: string; files?: EditAction },
) {
  const input = inputObject(call.rawInput);
  const command =
    kind === "execute" &&
    (journal ? journal.command : displayCommand(input?.command));
  if (input && command) return commandSubject(input, command, !!journal);
  if (kind === "fetch" && typeof input?.url === "string" && input.url.trim())
    return journal ? undefined : `URL: ${escapeControls(input.url)}`;
  const fileOperation = kind === "edit" || kind === "delete" || kind === "move";
  const files = journal
    ? journal.files
    : editAction(call, input, fileOperation);
  const paths = files
    ? `Paths: ${files.paths.join(", ")}${files.pathsOmitted ? truncation : ""}`
    : undefined;
  if (fileOperation) return paths;

  return inputSubject(call.rawInput, paths, !!journal);
}

function inputSubject(
  raw: unknown,
  paths: string | undefined,
  journal: boolean,
) {
  if (
    raw != null &&
    (typeof raw !== "string" || raw.trim()) &&
    (typeof raw !== "object" || Object.keys(raw).length)
  )
    return journal ? undefined : `Input: ${escapeControls(previewInput(raw))}`;
  return paths;
}

export type PermissionPresentation = {
  toolKind: ToolKind;
  toolTitle: string;
  subject?: string;
};

export function permissionPresentation(
  call: ToolCallUpdate,
  toolKind: ToolKind,
  previous?: PermissionPresentation,
): PermissionPresentation {
  const name = "name" in call ? call.name : undefined;
  const title =
    label(call.title) ?? label(name) ?? previous?.toolTitle ?? "Tool request";
  const subject = permissionSubject(call, toolKind);
  return {
    toolKind,
    toolTitle: boundedText(title, maxTitleBytes),
    subject: subject
      ? boundedText(subject, maxSubjectBytes)
      : toolKind === previous?.toolKind
        ? previous.subject
        : undefined,
  };
}

type Pending = Omit<PermissionPresentation, "subject"> & {
  description: string;
  requestId: string;
  expiresAt: string;
  options: Pick<PermissionOption, "optionId" | "kind">[];
};
export type PermissionCommand =
  | { action: "list" }
  | { action: "list-actions" }
  | { action: "select"; requestId: string; optionId: string }
  | { action: "cancel"; requestId: string };

export type BrokerDecision =
  | "adapter"
  | "runner"
  | "expiry"
  | "caller"
  | "interrupt";
// Bound the memory of requests that an interrupt cancelled.
const maxStale = 64;
type Entry = {
  view: Pending;
  action?: PermissionAction;
  deadline: number;
  // An interrupt owns a reserved entry until it answers it as cancelled.
  reserved?: true;
  finish: (by: BrokerDecision, option?: string) => void;
};
export class CallerPermissions {
  private pending = new Map<string, Entry>();
  private stale = new Set<string>();
  private closed = false;
  private readonly timeoutMs: number;
  constructor(timeoutMs = 60_000) {
    this.timeoutMs = timeoutMs;
  }

  get hasPending() {
    return this.pending.size > 0;
  }

  request(
    presentation: PermissionPresentation,
    options: PermissionOption[],
    signal: AbortSignal,
    action?: PermissionAction,
    requestId: string = randomUUID(),
    observer?: {
      admitted(expiresAt: string): void;
      decided(by: BrokerDecision, option?: string): void;
    },
  ): Promise<string | undefined> | undefined {
    if (
      this.closed ||
      !presentation.subject ||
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
      return;
    const { toolTitle, toolKind, subject } = presentation;
    const view = {
      toolTitle,
      toolKind,
      description: boundedText(
        `${toolTitle} (${toolKind})\n${subject}`,
        maxDescriptionBytes,
      ),
      requestId,
      expiresAt: new Date(Date.now() + this.timeoutMs).toISOString(),
      options: options.map(({ kind, optionId }) => ({ kind, optionId })),
    };
    return new Promise((resolve) => {
      const entry: Entry = {
        view,
        action,
        deadline: performance.now() + this.timeoutMs,
        finish: (by, option) => {
          if (entry.reserved && by !== "interrupt") return;
          this.pending.delete(requestId);
          clearTimeout(timer);
          signal.removeEventListener("abort", cancel);
          if (by === "interrupt") this.markStale(requestId);
          observer?.decided(by, option);
          resolve(option);
        },
      };
      const cancel = () => entry.finish("adapter");
      const timer = setTimeout(() => entry.finish("expiry"), this.timeoutMs);
      this.pending.set(requestId, entry);
      observer?.admitted(view.expiresAt);
      signal.addEventListener("abort", cancel, { once: true });
    });
  }

  private markStale(requestId: string) {
    this.stale.add(requestId);
    for (const id of this.stale) {
      if (this.stale.size <= maxStale) break;
      this.stale.delete(id);
    }
  }

  // Reserves every pending request for an interrupt before its cancel.
  reserve() {
    const ids: string[] = [];
    for (const [id, entry] of this.pending) {
      entry.reserved = true;
      ids.push(id);
    }
    return ids;
  }

  // Answers reserved requests as cancelled once the interrupt sent its cancel.
  cancelReserved(ids: string[]) {
    for (const id of ids) this.pending.get(id)?.finish("interrupt");
  }

  isStale(requestId: string) {
    return this.stale.has(requestId);
  }

  private expirePending() {
    for (const entry of this.pending.values())
      if (performance.now() >= entry.deadline) entry.finish("expiry");
  }
  handle(command: PermissionCommand) {
    this.expirePending();
    const fields = Object.keys(command).length;
    if (command.action === "list" || command.action === "list-actions") {
      if (fields !== 1) return;
      return {
        requests: Array.from(this.pending.values())
          .filter((entry) => !entry.reserved)
          .map((entry) =>
            command.action === "list-actions" && entry.action
              ? { ...entry.view, action: entry.action }
              : entry.view,
          ),
      };
    }
    if (
      !(
        (command.action === "cancel" && fields === 2) ||
        (command.action === "select" && fields === 3)
      )
    )
      return;
    const entry = this.pending.get(command.requestId);
    if (entry?.reserved || this.stale.has(command.requestId))
      return { error: "stale" } as const;
    if (!entry) return { error: "unknown_request" } as const;
    if (command.action === "cancel") entry.finish("caller");
    else {
      if (
        !entry.view.options.some(
          (option) => option.optionId === command.optionId,
        )
      )
        return { error: "option_not_offered" } as const;
      entry.finish("caller", command.optionId);
    }
    return { accepted: true };
  }

  close() {
    this.closed = true;
    for (const entry of this.pending.values()) entry.finish("runner");
  }
}
