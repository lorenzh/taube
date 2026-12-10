#!/usr/bin/env node
import { constants } from "node:os";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import manifest from "../package.json" with { type: "json" };
import {
  CallerError,
  callerOptions,
  probeCaller,
  resolveCaller,
} from "./caller.ts";
import type { DispatchDefaults } from "./contract.ts";
import type { DirectOptions } from "./direct-session.ts";
import {
  ConfigError,
  type Defaults,
  effectiveDefaults,
  readConfig,
  resolvedOptions,
} from "./dispatch-defaults.ts";
import { taubeHome } from "./home.ts";
import type { RemoteRequest } from "./remote-cli.ts";
import { rewriteWorktreeArgs } from "./worktree-args.ts";

let remoteRequest: RemoteRequest | undefined;
const callerPair = "--caller-harness NAME --caller-session-id ID";
const installedAdaptersHelp = "Installed adapters appear in taube surfaces.";
const fallbackUsage = `[${callerPair}]`;
const readScopeUsage = `[--dispatcher ID | --mine | --all | ${callerPair}]`;
const waitOptionsUsage =
  "[--any] [--exact] [--timeout-ms MS] [--include-response] [--include-final-response] [--include-result] [--result-file PATH | --result-dir DIR]";
const permissionModeUsage =
  "[--permission-mode deny|caller] [--allow KIND[:PATTERN] | --no-allow]";
const flagHelp = {
  "installed-only":
    "  --installed-only  Require a verified local launcher. Skip downloads and updates.",
  host: "  --host NAME       Run on a configured SSH host. Use auto for placement.",
  repo: "  --repo URL --ref REF   Fetch a committed ref into a fresh worktree.",
  "host-label":
    "  --host-label LABEL   Require this label for placement (repeatable).",
  "host-wait-ms":
    "  --host-wait-ms MS    Wait for placement capacity (default 0).",
  "result-file": "  --result-file PATH  Save the latest turn’s answer to PATH.",
  "result-dir":
    "  --result-dir DIR    Save each returned session’s answer in DIR.",
  worktree:
    "  --worktree [NAME]  Create an isolated git worktree for this dispatch.",
  "worktree-base": "  --worktree-base REF  Start the worktree at REF.",
  "remove-worktree":
    "  --remove-worktree ID  Remove a terminal session’s worktree with --apply.",
  "discard-commits":
    "  --discard-commits  Also delete the recorded worktree branch.",
  cwd: "  --cwd DIR       Run the adapter in DIR (default: current directory).",
  prompt:
    "  --prompt TEXT   Use TEXT as the instruction. With no input flag, read stdin to EOF (sessions continue skips terminal input).",
  "prompt-file":
    "  --prompt-file FILE  Read the instruction from a UTF-8 text file.",
  output:
    "  --output FORMAT Dispatch streams text (default) or emits one JSON result. Sessions list and watch default to JSON.",
  session:
    "  --session ID    Send a follow-up to an existing Taube conversation.",
  alias:
    "  --alias NAME    Select the latest linked run in this caller conversation and project.\n                  Dispatch can start a new alias with a target. Repeat with sessions wait.",
  detach:
    "  --detach        Print a JSON registration receipt and run the dispatch in the background.",
  models:
    "  --models        Query the selected adapters for models, efforts and other ACP session options in DIR.",
  model: "  --model ID      Select a model advertised by the adapter.",
  effort:
    "  --effort LEVEL  Select an advertised reasoning effort for the target.",
  allow:
    "  --allow KIND[:PATTERN]  Allow a tool kind or execute command pattern (repeatable).",
  "permission-mode":
    "  --permission-mode MODE  Cancel ACP permission requests (deny) or wait up to 60s for the caller (caller).\n                   Follow-ups inherit the source run's recorded mode. Defaults to deny without a recorded mode.\n                   Override when starting a new run. Queued prompts use the running session's mode.",
  mode: "  --mode ID       Request an advertised session mode.",
  "no-allow":
    "  --no-allow  Clear all configured or inherited tool allowances.",
  "no-accept-edits":
    "  --no-accept-edits  Require the trusted adapter’s safe off mode.",
  "accept-edits":
    "  --accept-edits  Require the adapter’s advertised and confirmed editing mode.",
  group: "  --group NAME     Identify a group within its dispatcher.",
  target:
    "  --target SPEC    Add TARGET[,model=ID][,effort=LEVEL][,label=NAME]. Repeat for each participant.",
  "shared-cwd":
    "  --shared-cwd     Allow write-capable group members to share one directory.",
  dispatcher:
    "  --dispatcher ID  Identify the dispatcher and scope request IDs and session lookups.",
  "caller-harness":
    "  --caller-harness NAME --caller-session-id ID\n                   Read-only scope for sessions list, turns and wait. Selects the recorded caller across dispatchers.\n                   Caller fallback for dispatch, resume, continue, permission commands and alias selectors.\n                   Try without these flags first. If detection fails, supply the calling harness and conversation ID.",
  mine: "  --mine           Select sessions started by the current dispatcher (default).",
  all: "  --all            Include sessions from all dispatchers.",
  id: "  --id ID          Watch one Taube session within the selected dispatcher scope.",
  "request-id":
    "  --request-id NAME  Identify a dispatch by a caller-chosen name unique to its dispatcher. Repeat with sessions wait.",
  once: "  --once           Wait for one matching status event, print it, then exit.",
  any: "  --any            Return as soon as any selected session finishes. Include all finished selections, pendingSessionIds for running and queued sessions and pendingRequestIds for requests awaiting registration.",
  exact:
    "  --exact            Wait for the resolved run without following continuations.",
  "exact-turn":
    "  --exact-turn N     Return when turn N of this run ends, also when an interrupt ended it. Implies --exact.",
  interrupt:
    "  --interrupt      Cancel the running turn and run this message next in the same run.",
  "discard-queued":
    "  --discard-queued  With --interrupt, discard the messages already queued.",
  "interrupt-timeout-ms":
    "  --interrupt-timeout-ms MS  Wait MS (default 10000) for the cancelled turn to end before a forced stop.",
  "queue-timeout-ms":
    "  --queue-timeout-ms MS  Limit the time a queued session waits for a slot.",
  "timeout-ms":
    "  --timeout-ms MS    Limit the wait for session registration and completion.",
  "include-result":
    "  --include-result  Return the latest completed turn as result {source, text, turnNumber}, or null.",
  "include-response":
    "  --include-response  Add the latest recorded reply to each returned session (null if no turn was recorded).",
  "include-final-response":
    "  --include-final-response  Add the final assistant message as finalResponse, or null when unavailable.",
  status:
    "  --status STATUS  Select queued sessions with --status queued, or filter by running, finished, completed, failed or interrupted.",
  "max-bytes":
    "  --max-bytes N     Select oldest terminal workflows until their scoped storage fits N bytes.",
  "older-than":
    "  --older-than Nd  Select sessions and workflows finished more than N whole 24-hour days ago (N > 0).",
  force:
    "  --force          Release slots held by a terminal session. Close an unreachable legacy session with unknown ownership.",
  apply:
    "  --apply          Delete the sessions selected by prune. Omit to preview.",
  version: "  -V, --version    Print the installed Taube version.",
  "print-home": "  --print-home     Print the absolute Taube home path.",
  help: "  -h, --help       Show this help.",
};

type Flag = keyof typeof flagHelp;
interface HelpEntry {
  usage: string[];
  flags: Flag[];
  prose?: string[];
  wording?: Partial<Record<Flag, string>>;
  footer?: string;
}

const sessionOutputHelp =
  "  --output FORMAT Print JSON (default) or human-readable text.";

export const commandHelp: Record<string, HelpEntry> = {
  workflow: {
    usage: [
      "  taube workflow watch [--once] [--dispatcher ID | --mine | --all] [--id RUN]",
      "  taube workflow status [RUN] [--values] [--mine | --all | --dispatcher ID] [--limit N]",
      "  taube workflow stop RUN",
      "  taube workflow wait RUN",
      "  taube workflow permissions RUN [--wait] [--dispatcher RUN]",
      "  taube workflow continue RUN",
      "  taube workflow journal RUN [--tail N]",
      "  taube workflow eval EXPRESSION [--values FILE]",
      "  taube workflow validate (FILE | NAME | -) [--input NAME=VALUE ...] [--cwd DIR] [--worktree] [--accept-edits]",
      "  taube workflow run (FILE | NAME | -) [--input NAME=VALUE ...] [--cwd DIR] [--worktree] [--accept-edits] [--detach] [--permission-mode deny|caller] [--stub [FILE]]",
    ],
    flags: [],
  },
  hosts: {
    usage: [
      "  taube hosts [--json]",
      "  taube hosts connect NAME [--persist DURATION|forever] [--json]",
      "  taube hosts disconnect NAME [--force] [--json]",
    ],
    flags: [],
    prose: [
      "connect opens an SSH connection in the terminal, so OpenSSH can ask for a key passphrase, a password or a host key. Later Taube calls reuse it until it has been idle for DURATION (default 8h), or until it closes with forever. disconnect lets running commands finish and then closes it; --force closes it at once.",
    ],
  },
  "host-info": { usage: ["  taube host-info [--json]"], flags: [] },
  config: {
    usage: [
      "  taube config get [KEY] | set KEY VALUE | unset KEY | add KEY VALUE | remove KEY VALUE",
      "  taube config list [--effective [--target ID]] [--output text|json]",
    ],
    flags: ["output"],
    wording: { output: "  --output FORMAT Print text (default) or JSON." },
  },
  "--version": {
    usage: ["  taube --version"],
    flags: ["version"],
  },
  "--print-home": {
    usage: ["  taube --print-home"],
    flags: ["print-home"],
  },
  surfaces: {
    usage: [
      "  taube surfaces [--full] [--models [--cwd DIR]]",
      "  taube surfaces --registry",
      "  taube surfaces --caller",
      "  taube surfaces <target> --models [--cwd DIR] [--full]",
    ],
    flags: ["models", "cwd", "host"],
    prose: [
      "surfaces lists local targets and their last known authentication status.",
      "Use --full if you read targets[].registry. It also works with --models.",
      "surfaces --registry browses the stable ACP catalog. registry add saves a pin or a local command.",
      "surfaces --caller prints the caller detected in this shell, or an unknown caller.",
    ],
  },
  "registry add": {
    usage: ["  taube registry add <id> [--argv <cmd> [args...]]"],
    flags: [],
  },
  "registry remove": {
    usage: ["  taube registry remove <id>"],
    flags: [],
  },
  "adapters add": {
    usage: ["  taube adapters add <id> [--argv <cmd> [args...]]"],
    flags: [],
    prose: [
      `adapters add is an alias for registry add. ${installedAdaptersHelp}`,
    ],
  },
  install: {
    usage: [
      "  taube install <target> <npx|binary>",
      "  taube install --update [target]",
    ],
    flags: [],
    prose: [
      "install prepares one registry distribution for future dispatches.",
    ],
  },
  "auth check": {
    usage: ["  taube auth check <target>"],
    flags: [],
    prose: ["auth check queries one ACP adapter and records its login status."],
  },
  "sessions list": {
    usage: [
      `  taube sessions [list] [--group NAME] ${readScopeUsage} [--status STATUS] [--output json|text]`,
    ],
    flags: [
      "group",
      "dispatcher",
      "mine",
      "all",
      "caller-harness",
      "status",
      "output",
    ],
    wording: { output: sessionOutputHelp },
    prose: [
      "sessions lists the current dispatcher's sessions and their recorded callers as JSON by default.",
    ],
  },
  "sessions prune": {
    usage: [
      "  taube sessions prune --remove-worktree ID [--discard-commits] [--dispatcher ID | --mine | --all] [--apply]",
      "  taube sessions prune --max-bytes N [--older-than 30d] [--dispatcher ID | --mine | --all] [--apply]",
      "  taube sessions prune --older-than 30d [--dispatcher ID | --mine | --all] [--apply]",
    ],
    flags: [
      "dispatcher",
      "mine",
      "all",
      "older-than",
      "max-bytes",
      "remove-worktree",
      "discard-commits",
      "apply",
    ],
    prose: [
      "sessions prune previews terminal sessions by recorded finish time. With --apply, it deletes their local records and transcripts. It also removes stale permission descriptors in the selected dispatcher scope.",
    ],
  },
  "sessions turns": {
    usage: [
      `  taube sessions turns (ID | --request-id NAME) [--watch [--deltas]] ${readScopeUsage}`,
      `  taube sessions turns --alias NAME [--watch [--deltas]] [--dispatcher ID | --mine | --all] ${fallbackUsage}`,
    ],
    flags: [
      "request-id",
      "alias",
      "dispatcher",
      "mine",
      "all",
      "caller-harness",
    ],
    prose: [
      "sessions turns prints one session's prompts and responses. With --watch, it streams snapshots until the session finishes. Add --deltas to stream incremental updates.",
    ],
  },
  "sessions wait": {
    usage: [
      "  taube sessions wait --group NAME [--dispatcher ID] [--exact] [--any] [--timeout-ms MS]",
      `  taube sessions wait ID --exact-turn N [--include-result] [--timeout-ms MS] ${readScopeUsage}`,
      `  taube sessions wait (ID ... [--request-id NAME ...] | --request-id NAME ...) [--alias NAME ...] ${readScopeUsage} ${waitOptionsUsage}`,
      `  taube sessions wait --alias NAME [--alias NAME ...] [--dispatcher ID | --mine | --all] ${fallbackUsage} ${waitOptionsUsage}`,
    ],
    flags: [
      "group",
      "alias",
      "request-id",
      "dispatcher",
      "mine",
      "all",
      "caller-harness",
      "any",
      "exact",
      "exact-turn",
      "timeout-ms",
      "include-result",
      "include-response",
      "include-final-response",
      "result-file",
      "result-dir",
    ],
    prose: [
      "sessions wait prints a single JSON result after all selected sessions finish by default.",
      "With --exact-turn N, the entry has exactTurn and result is null for an interrupted or failed turn.",
    ],
    wording: {
      alias:
        "  --alias NAME    Wait for the latest linked run in this caller conversation and project. Repeat to select more aliases.",
      "request-id":
        "  --request-id NAME  Wait for a caller-chosen request name in the selected scope. Repeat to select more requests.",
      "caller-harness":
        "  --caller-harness NAME --caller-session-id ID\n                   Select the recorded caller across dispatchers, or supply caller identity for alias lookup.",
    },
  },
  "sessions watch": {
    usage: [
      "  taube sessions watch [--id ID | --request-id NAME] [--once] [--dispatcher ID | --mine | --all] [--status STATUS] [--output json|text]",
      `  taube sessions watch --alias NAME [--once] [--dispatcher ID | --mine | --all] [--status STATUS] [--output json|text] ${fallbackUsage}`,
    ],
    flags: [
      "id",
      "request-id",
      "alias",
      "once",
      "dispatcher",
      "mine",
      "all",
      "status",
      "output",
      "caller-harness",
    ],
    wording: { output: sessionOutputHelp },
    prose: [
      "sessions watch --id ID streams live metadata and exits when that run finishes. Use sessions wait --include-result to collect the result.",
    ],
  },
  "sessions permissions": {
    usage: [
      "  taube sessions permissions --group NAME [--dispatcher ID] [--wait]",
      `  taube sessions permissions ID [--wait] [--include-action] [--report-finished] [--dispatcher ID] ${fallbackUsage}`,
    ],
    flags: ["group", "dispatcher", "caller-harness"],
    prose: [
      "sessions permissions --wait returns pending requests as soon as one arrives, or an empty list after 15s.",
      "Every pending request includes a description of what needs approval.",
      "--include-action also includes a structured shell or edit payload when supported.",
      '--report-finished returns {"finished":true} when the channel has closed and the job is known to have finished in this scope.',
    ],
  },
  "sessions permission": {
    usage: [
      `  taube sessions permission ID REQUEST_ID (--option OPTION_ID | --cancel) [--dispatcher ID] ${fallbackUsage}`,
    ],
    flags: ["dispatcher", "caller-harness"],
  },
  "sessions send": {
    usage: [
      `  taube sessions send (ID | --request-id NAME | --alias NAME) [--prompt TEXT | --prompt-file FILE] [--dispatcher ID | --mine | --all] [${callerPair}]`,
      `  taube sessions send (ID | --request-id NAME | --alias NAME) --interrupt [--prompt TEXT | --prompt-file FILE] [--discard-queued] [--force] [--interrupt-timeout-ms MS] [--dispatcher ID | --mine | --all] [${callerPair}]`,
    ],
    flags: [
      "request-id",
      "alias",
      "prompt",
      "prompt-file",
      "interrupt",
      "discard-queued",
      "force",
      "interrupt-timeout-ms",
      "dispatcher",
      "mine",
      "all",
      "caller-harness",
    ],
    wording: {
      force:
        "  --force          With --interrupt, interrupt a session that another dispatcher owns.",
    },
    prose: [
      "sessions send queues the message behind the running turn. With --interrupt, it cancels the running turn and starts the message as the next turn of the same run. Every --interrupt result is one JSON line. A forced stop after the grace period exits 2.",
    ],
  },
  "sessions resume": {
    usage: [
      `  taube sessions resume (ID | --request-id NAME) [--prompt TEXT | --prompt-file FILE] [--output text|json] [--accept-edits | --no-accept-edits] [--queue-timeout-ms MS] ${permissionModeUsage} [--dispatcher ID | --mine] ${fallbackUsage}`,
    ],
    flags: [
      "installed-only",
      "request-id",
      "prompt",
      "prompt-file",
      "output",
      "queue-timeout-ms",
      "permission-mode",
      "no-allow",
      "no-accept-edits",
      "accept-edits",
      "allow",
      "dispatcher",
      "mine",
      "caller-harness",
    ],
    prose: ["sessions resume loads a completed run for a follow-up prompt."],
  },
  "sessions continue": {
    usage: [
      `  taube sessions continue (ID | --request-id NAME) [--prompt TEXT | --prompt-file FILE] [--output text|json] [--accept-edits | --no-accept-edits] [--queue-timeout-ms MS] ${permissionModeUsage} [--dispatcher ID | --mine] ${fallbackUsage}`,
    ],
    flags: [
      "installed-only",
      "request-id",
      "prompt",
      "prompt-file",
      "output",
      "queue-timeout-ms",
      "permission-mode",
      "no-allow",
      "no-accept-edits",
      "accept-edits",
      "allow",
      "dispatcher",
      "mine",
      "caller-harness",
    ],
    prose: [
      "sessions continue loads a failed or interrupted run. With no prompt or nonblank stdin, it asks the agent to check partial work and finish the task.",
    ],
  },
  "sessions stop": {
    usage: [
      "  taube sessions stop --group NAME [--dispatcher ID] [--force]",
      `  taube sessions stop (ID | --request-id NAME | --alias NAME) [--dispatcher ID | --mine | --all] [${callerPair}] [--force]`,
    ],
    flags: [
      "group",
      "request-id",
      "force",
      "alias",
      "dispatcher",
      "mine",
      "all",
      "caller-harness",
    ],
    prose: [
      "sessions stop prints a stopping receipt when the runner accepts cancellation. The interrupted foreground dispatch exits 130. For a detached job, read status and exitCode from sessions wait or watch.",
    ],
  },
  "sessions compact": {
    usage: [
      "  taube sessions compact (ID | --request-id NAME) [--dispatcher ID | --mine | --all]",
    ],
    flags: ["request-id", "dispatcher", "mine", "all"],
    prose: [
      "sessions compact queues the adapter's advertised /compact command. Match the receipt's messageId to its turn in sessions turns output to check completion.",
    ],
  },
  dispatch: {
    usage: [
      "  taube dispatch --target SPEC --target SPEC ... --detach [--group NAME] [--worktree | --shared-cwd] [--result-dir DIR]",
      `  taube dispatch --session ID [--detach] [--result-file PATH] [--request-id NAME] [--prompt TEXT | --prompt-file FILE] [--output text|json] [--accept-edits | --no-accept-edits] [--queue-timeout-ms MS] ${permissionModeUsage} [--dispatcher ID] ${fallbackUsage}`,
      `  taube dispatch [<target>] --alias NAME [--detach] [--result-file PATH] [--prompt TEXT | --prompt-file FILE] [--output text|json] [--accept-edits | --no-accept-edits] [--queue-timeout-ms MS] ${permissionModeUsage} [--dispatcher ID] ${fallbackUsage}`,
      `  taube dispatch <target> [--installed-only] [--detach] [--result-file PATH] [--prompt TEXT | --prompt-file FILE] [--output text|json] [--model ID] [--effort LEVEL] [--mode ID | --accept-edits | --no-accept-edits] [--queue-timeout-ms MS] ${permissionModeUsage} [--cwd DIR] [--worktree [NAME]] [--worktree-base REF] [--dispatcher ID] [--request-id NAME] ${fallbackUsage}`,
    ],
    flags: [
      "host",
      "installed-only",
      "host-label",
      "host-wait-ms",
      "repo",
      "cwd",
      "prompt",
      "prompt-file",
      "output",
      "session",
      "alias",
      "detach",
      "result-file",
      "model",
      "effort",
      "no-allow",
      "no-accept-edits",
      "accept-edits",
      "allow",
      "queue-timeout-ms",
      "permission-mode",
      "target",
      "group",
      "shared-cwd",
      "result-dir",
      "worktree",
      "worktree-base",
      "mode",
      "dispatcher",
      "caller-harness",
      "request-id",
    ],
    prose: [
      "dispatch starts a conversation or sends a follow-up with --session or --alias.",
      "Assistant text streams to stdout. Taube writes its own notices to stderr.",
      "Foreground adapter failures can print buffered adapter stderr. Permission denials and interruptions discard the buffer.",
      "Set TAUBE_DEBUG=1 to stream adapter stderr live during foreground dispatch and auth checks.",
      "Partial turns and unanswered permission requests exit nonzero.",
    ],
    footer: "Omit --model and --effort to use the target defaults.",
  },
};

function renderHelp(entries: HelpEntry[], global = false) {
  const flags = new Set(entries.flatMap((entry) => entry.flags));
  flags.add("help");
  const wording = global ? undefined : entries[0].wording;
  return [
    ["Usage:", ...entries.flatMap((entry) => entry.usage)].join("\n"),
    entries.flatMap((entry) => entry.prose ?? []).join("\n"),
    (Object.keys(flagHelp) as Flag[])
      .filter((flag) => flags.has(flag))
      .map((flag) => wording?.[flag] ?? flagHelp[flag])
      .join("\n"),
    global &&
      "LOSOFT_TAUBE_HOME sets the directory for local session and authentication data\n(default: ~/.taube).",
    ...entries.map((entry) => entry.footer),
  ]
    .filter(Boolean)
    .join("\n\n");
}

const help = renderHelp(Object.values(commandHelp), true);

function parseSurfacesArgs(args: string[]) {
  return parseArgs({
    args,
    allowPositionals: true,
    options: {
      models: { type: "boolean" },
      full: { type: "boolean" },
      registry: { type: "boolean" },
      caller: { type: "boolean" },
      cwd: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
}

type SurfacesArgs = ReturnType<typeof parseSurfacesArgs>;

async function showRegistry({ values, positionals }: SurfacesArgs) {
  if (
    values.models ||
    values.full ||
    values.caller ||
    values.cwd !== undefined ||
    positionals.length
  )
    throw new Error("Usage: taube surfaces --registry");
  const { catalog } = await import("./registry.ts");
  const index = await catalog();
  console.log(JSON.stringify({ version: "1.0.0", ...index }, null, 2));
  return index.warning && !index.agents.length ? 1 : 0;
}

function showCaller({ values, positionals }: SurfacesArgs) {
  if (
    values.models ||
    values.full ||
    values.cwd !== undefined ||
    positionals.length
  )
    throw new Error("Usage: taube surfaces --caller");
  console.log(JSON.stringify({ caller: probeCaller(process.env) }));
  return 0;
}

async function showSurfaces(args: string[]) {
  const parsed = parseSurfacesArgs(args);
  const { values, positionals } = parsed;
  if (values.help) {
    console.log(renderHelp([commandHelp.surfaces]));
    return 0;
  }
  if (values.registry) return showRegistry(parsed);
  if (values.caller) return showCaller(parsed);
  const { findTarget, surfaces } = await import("./targets.ts");
  const target = await findTarget(positionals[0], {
    forListing: true,
    required: positionals.length === 1 && Boolean(values.models),
  });
  if (
    positionals.length &&
    (positionals.length !== 1 || !target || !values.models)
  )
    throw new Error(
      "Usage: taube surfaces <target> --models [--cwd DIR] [--full]",
    );
  if (values.cwd !== undefined && (!values.models || !values.cwd.trim()))
    throw new Error("Usage: taube surfaces --models --cwd DIR [--full]");
  if (!values.models) {
    console.log(JSON.stringify(await surfaces({ full: values.full }), null, 2));
    return 0;
  }
  return probeSurfaces(surfaces, target, values);
}

async function probeSurfaces(
  surfaces: TargetsModule["surfaces"],
  target: Awaited<ReturnType<TargetsModule["findTarget"]>>,
  values: SurfacesArgs["values"],
) {
  const controller = new AbortController();
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  const interrupt = (signal: NodeJS.Signals) => controller.abort(signal);
  for (const signal of signals) process.on(signal, interrupt);
  try {
    const result = await surfaces({
      full: values.full,
      probe: { target, cwd: values.cwd, signal: controller.signal },
    });
    if (controller.signal.aborted) {
      const signal: NodeJS.Signals = controller.signal.reason;
      return 128 + constants.signals[signal];
    }
    console.log(JSON.stringify(result, null, 2));
    return 0;
  } finally {
    for (const signal of signals) process.off(signal, interrupt);
  }
}

type TargetsModule = typeof import("./targets.ts");
type SessionCli = typeof import("./session-cli.ts");
type PermissionModule = typeof import("./permission.ts");
type Target = NonNullable<Awaited<ReturnType<TargetsModule["findTarget"]>>>;

async function adapterUpdateWorker(targetId: string, args: string[]) {
  const { checkAdapter, reportWorkerFailure } = await import(
    "./adapter-update.ts"
  );
  try {
    await checkAdapter(targetId, true, args[0] === "npx");
  } catch (error) {
    await reportWorkerFailure(
      targetId,
      error,
      process.connected
        ? (message) => process.send?.(message, () => {})
        : undefined,
    );
  }
  return 0;
}

function printHome(targetId: string | undefined) {
  if (targetId !== undefined) throw new Error("Usage: taube --print-home");
  const home = taubeHome();
  if (/[\r\n]/.test(home))
    throw new Error(
      "--print-home needs a Taube home path without line breaks.",
    );
  console.log(home);
  return 0;
}

// Internal worker entries and global flags run before help and commands.
async function runEarly(
  command: string | undefined,
  targetId: string | undefined,
  args: string[],
): Promise<number | undefined> {
  if (command === "_workflow-worker" && process.send && targetId) {
    const { workflowCommand } = await import("./workflow-cli.ts");
    return workflowCommand("run", [targetId, ...args], "", true);
  }
  if (command === "_adapter-update" && targetId && process.send)
    return adapterUpdateWorker(targetId, args);
  if (command === "_dispatch-worker" && process.send) {
    const { runDetachedWorker } = await import("./detach.ts");
    return runDetachedWorker();
  }
  if (command === "--version" || command === "-V") {
    if (targetId !== undefined) throw new Error("Usage: taube --version");
    console.log(manifest.version);
    return 0;
  }
  if (command === "--print-home") return printHome(targetId);
}

function wantsHelp(command: string | undefined, targetId: string | undefined) {
  return (
    !command ||
    command === "--help" ||
    command === "-h" ||
    targetId === "--help" ||
    targetId === "-h"
  );
}

async function registryCommand(
  command: string,
  targetId: string | undefined,
  args: string[],
) {
  const { editRegistry } = await import("./registry-overlay.ts");
  const [id, flag, ...argv] = args;
  if (targetId === "add" && id && (flag === undefined || flag === "--argv")) {
    console.log(
      JSON.stringify(await editRegistry("add", id, flag ? argv : undefined)),
    );
  } else if (
    command === "registry" &&
    targetId === "remove" &&
    id &&
    flag === undefined
  ) {
    console.log(JSON.stringify(await editRegistry("remove", id)));
  } else {
    throw new Error(
      `Usage: taube ${command} add <id> [--argv <cmd> [args...]]` +
        (command === "registry" ? " or taube registry remove <id>" : "") +
        `\n${installedAdaptersHelp} Browse the catalog with taube surfaces --registry.`,
    );
  }
  return 0;
}

async function installCommand(
  _command: string,
  targetId: string | undefined,
  args: string[],
) {
  if (targetId === "--update") {
    if (args.length > 1)
      throw new Error("Usage: taube install --update [target]");
    const { updateInstalled } = await import("./adapter-update.ts");
    return updateInstalled(args[0]);
  }
  if (
    !targetId ||
    args.length !== 1 ||
    !["npx", "binary", "uvx"].includes(args[0])
  )
    throw new Error("Usage: taube install <target> <npx|binary>");
  const manifest = await installManifest(targetId, args[0]);
  const { install } = await import("./install.ts");
  console.log(JSON.stringify(await install(manifest, args[0])));
  return 0;
}

async function installManifest(targetId: string, method: string) {
  const { targetIdPattern, registryIndex } = await import(
    "./registry-overlay.ts"
  );
  const { resolvedRegistryId, unknownTarget } = await import("./targets.ts");
  if (!targetIdPattern.test(targetId)) throw new Error("Invalid registry ID.");
  const index = await registryIndex({ forDispatch: false });
  const id = resolvedRegistryId(targetId, index);
  const error = index.errors.get(id);
  if (error) throw new Error(error);
  const { registrationForListing } = await import("./install.ts");
  const registered = (await registrationForListing(id))?.manifest;
  const entry =
    (method === "npx" ? index.agents.get(id) : undefined) ??
    (registered ? index.registered(registered) : index.agents.get(id));
  if (!entry) throw await unknownTarget(targetId, index);
  const { "x-taube": _metadata, ...manifest } = entry;
  return manifest;
}

async function authCommand(
  _command: string,
  targetId: string | undefined,
  args: string[],
) {
  if (targetId !== "check" || args.length !== 1)
    throw new Error("Usage: taube auth check <target>.");
  const { checkAuth } = await import("./auth-check.ts");
  const result = await checkAuth(args[0]);
  console.log(JSON.stringify(result, null, 2));
  if (result.authenticated === null)
    console.error(`taube: ${result.target} session opens, login not proven.`);
  return result.authenticated === false ? 1 : 0;
}

async function sessionsCommand(
  _command: string,
  targetId: string | undefined,
  args: string[],
) {
  const { showSessions } = await import("./session-cli.ts");
  return showSessions(
    targetId === undefined ? [] : [targetId, ...args],
    targetId && Object.hasOwn(commandHelp, `sessions ${targetId}`)
      ? renderHelp([commandHelp[`sessions ${targetId}`]])
      : help,
    remoteRequest?.defaults,
    remoteRequest?.singleResult,
  );
}

function parseDispatchArgs(
  args: string[],
  permissionModeOptions: PermissionModule["permissionModeOptions"],
) {
  return parseArgs({
    args: rewriteWorktreeArgs(args),
    tokens: true,
    options: {
      ...callerOptions,
      "installed-only": { type: "boolean" },
      target: { type: "string", multiple: true },
      group: { type: "string" },
      "result-dir": { type: "string" },
      "shared-cwd": { type: "boolean" },
      worktree: { type: "string" },
      "queue-timeout-ms": { type: "string" },
      "worktree-base": { type: "string" },
      session: { type: "string" },
      alias: { type: "string" },
      cwd: { type: "string" },
      dispatcher: { type: "string" },
      "result-file": { type: "string" },
      detach: { type: "boolean" },
      "request-id": { type: "string" },
      prompt: { type: "string" },
      "prompt-file": { type: "string" },
      output: { type: "string" },
      model: { type: "string" },
      effort: { type: "string" },
      ...permissionModeOptions,
      mode: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
}

type DispatchArgs = ReturnType<typeof parseDispatchArgs>;

type DispatchRequest = ReturnType<typeof dispatchRequest>;

// Validates dispatch flags in the order the CLI has always reported them.
function dispatchRequest(
  { values, tokens }: DispatchArgs,
  targetArg: string | undefined,
  target: Target | undefined,
  modules: {
    permission: PermissionModule;
    queueTimeout: (value: string | undefined) => number | undefined;
    promptSource: typeof import("./prompt.ts").promptSource;
  },
) {
  const {
    prompt,
    "prompt-file": file,
    output,
    detach,
    session,
    alias,
    help: _help,
    ...settings
  } = values;
  const acceptEdits = modules.permission.parseEditMode(settings);
  const source = modules.promptSource(prompt, file);
  if (output !== undefined && output !== "text" && output !== "json")
    throw new Error("--output must be text or json.");
  for (const [name, value] of Object.entries(settings)) {
    if (name !== "worktree" && typeof value === "string" && !value.trim())
      throw new Error(`--${name} needs a non-empty value`);
  }
  if (
    settings["worktree-base"] !== undefined &&
    settings.worktree === undefined
  )
    throw new Error("--worktree-base requires --worktree.");
  const request = {
    source,
    output,
    detach,
    session,
    alias,
    settings,
    targetArg,
    target,
    resultFile: settings["result-file"] && resolve(settings["result-file"]),
    queueTimeoutMs: modules.queueTimeout(settings["queue-timeout-ms"]),
    acceptEdits,
    allowances: modules.permission.parseAllowances(
      settings.allow,
      settings["no-allow"],
    ),
    permissionMode: modules.permission.parsePermissionMode(
      settings["permission-mode"],
    ),
  } as const;
  checkDispatchSelectors(request, tokens);
  return request;
}

function checkDispatchSelectors(
  {
    session,
    alias,
    settings,
    targetArg,
    target,
  }: Pick<
    DispatchRequestFields,
    "session" | "alias" | "settings" | "targetArg" | "target"
  >,
  tokens: DispatchArgs["tokens"],
) {
  const selectors = tokens.filter(
    (token) =>
      token.kind === "option" &&
      (token.name === "session" || token.name === "alias"),
  );
  if (selectors.length > 1)
    throw new Error("Choose one of --session ID or --alias NAME.");
  if (session !== undefined && (!session.trim() || targetArg !== undefined))
    throw new Error("Use --session with a Taube session ID and no target.");
  if (
    alias !== undefined &&
    (!alias.trim() || settings["request-id"] !== undefined)
  )
    throw new Error("Use --alias with a non-empty name and no --request-id.");
  if (
    !settings.target &&
    !target &&
    session === undefined &&
    alias === undefined
  )
    throw new Error(
      "Choose a registry ID or alias. Browse taube surfaces --registry for available IDs.",
    );
}

type DispatchRequestFields = {
  session: string | undefined;
  alias: string | undefined;
  settings: Omit<
    DispatchArgs["values"],
    | "prompt"
    | "prompt-file"
    | "output"
    | "detach"
    | "session"
    | "alias"
    | "help"
  >;
  targetArg: string | undefined;
  target: Target | undefined;
};

type DispatchContext = {
  dispatchDefaults: DispatchDefaults;
  defaults?: Defaults;
  request: DispatchRequest;
  dispatcher: string | null;
  provenance: Awaited<ReturnType<SessionCli["dispatchProvenance"]>>;
  sessionCli: SessionCli;
};

async function dispatchGroupCommand(
  { request, dispatcher, provenance, defaults }: DispatchContext,
  targets: string[],
) {
  const { settings, resultFile } = request;
  if (
    !request.detach ||
    request.targetArg ||
    settings.model ||
    settings.effort ||
    request.session ||
    request.alias ||
    settings["request-id"]
  )
    throw new Error(
      "Group dispatch requires --detach and separate --target specifications without a positional target, --model, --effort, --session, --alias or --request-id.",
    );
  if (resultFile) throw new Error("Use --result-dir with several targets.");
  if (settings.worktree)
    throw new Error("Use --worktree without a name with several targets.");
  const { dispatchGroup } = await import("./detach.ts");
  return dispatchGroup(
    import.meta.url,
    targets,
    settings.group,
    {
      ...request.source,
      installedOnly: settings["installed-only"],
      repository: remoteRequest?.repository,
      remote: !!remoteRequest,
      ...provenance,
      dispatcher,
      cwd: settings.cwd,
      acceptEdits: request.acceptEdits,
      queueTimeoutMs: request.queueTimeoutMs,
      worktree: settings.worktree,
      worktreeBase: settings["worktree-base"],
    },
    settings["result-dir"],
    defaults,
    cliSettings(request),
    settings["shared-cwd"],
  );
}

function followUpCommand(
  { request, dispatcher, provenance, sessionCli, defaults }: DispatchContext,
  followUpId: string,
  known: Awaited<ReturnType<SessionCli["findDispatchAlias"]>> | undefined,
  detachedEntry: string | undefined,
) {
  const { settings } = request;
  if (settings.worktree !== undefined)
    throw new Error("--worktree applies only to a new conversation.");
  if (
    settings.cwd !== undefined ||
    settings.model !== undefined ||
    settings.effort !== undefined ||
    settings.mode
  )
    throw new Error(
      "--cwd, --model, --effort and --mode apply only to a new conversation.",
    );
  if (
    known &&
    settings.dispatcher !== undefined &&
    known.dispatcher !== dispatcher
  )
    throw new Error(
      `Alias ${request.alias} belongs to a different dispatcher.`,
    );
  return sessionCli.dispatchToSession(
    followUpId,
    request.source,
    request.output ?? defaults?.output ?? "text",
    known ? known.dispatcher : dispatcher,
    provenance,
    {
      installedOnly: settings["installed-only"],
      target: request.target,
      remote: !!remoteRequest,
      queueTimeoutMs: request.queueTimeoutMs,
      outputSource:
        request.output !== undefined
          ? "cli"
          : defaults?.output
            ? "defaults"
            : "builtin",
      byAlias: known !== undefined,
      acceptEdits: request.acceptEdits,
      allowances: request.allowances,
      permissionMode: request.permissionMode,
      requestId: settings["request-id"],
      relayResult: remoteRequest?.relayResult,
      resultFile: request.resultFile,
      detachedEntry,
    },
  );
}

function cliSettings(request: DispatchRequest) {
  const { settings } = request;
  return {
    model: settings.model,
    effort: settings.effort,
    mode: settings.mode,
    allow: request.allowances,
    permissionMode: request.permissionMode,
    output: request.output,
  };
}

async function newDispatchProvenance(
  { request, dispatchDefaults, sessionCli, provenance }: DispatchContext,
  target: Target,
) {
  if (request.settings["installed-only"] && request.alias) {
    const { installedAdapter } = await import("./installed-target.ts");
    try {
      await installedAdapter(target, resolve(request.settings.cwd ?? "."));
      return await sessionCli.confirmedProject(provenance, true);
    } catch (error) {
      if (dispatchDefaults.values.output === "json")
        sessionCli.printPreflightFailure(error);
      throw error;
    }
  }
  return provenance;
}

async function routeDispatch(context: DispatchContext) {
  const { request, dispatcher, provenance, sessionCli } = context;
  const { settings, alias } = request;
  if (settings.target) return dispatchGroupCommand(context, settings.target);
  if (settings.group || settings["shared-cwd"] || settings["result-dir"])
    throw new Error(
      "--group, --shared-cwd and --result-dir require several --target specifications.",
    );
  const known =
    alias === undefined
      ? undefined
      : await sessionCli.findDispatchAlias(alias, provenance);
  const detachedEntry = request.detach ? import.meta.url : undefined;
  const followUpId = request.session ?? known?.id;
  if (followUpId !== undefined)
    return followUpCommand(context, followUpId, known, detachedEntry);
  if (!request.target)
    throw new Error(
      `Alias ${alias} does not exist in this caller conversation and project. Supply a target to start it.`,
    );
  const dispatch: DirectOptions = {
    installedOnly: settings["installed-only"],
    relayResult: remoteRequest?.relayResult,
    resultFile: request.resultFile,
    repository: remoteRequest?.repository,
    memberId: remoteRequest?.reservation,
    queueTimeoutMs: request.queueTimeoutMs,
    worktree: settings.worktree,
    worktreeBase: settings["worktree-base"],
    cwd: settings.cwd,
    ...resolvedOptions(context.dispatchDefaults),
    acceptEdits: request.acceptEdits,
    requestId: alias ?? settings["request-id"],
    requestIdScope: alias === undefined ? undefined : "caller-project",
    ...request.source,
    dispatcher,
    ...(await newDispatchProvenance(context, request.target)),
  };
  return sessionCli.runDispatch(request.target, dispatch, detachedEntry);
}

async function offlineDispatchTarget(
  values: DispatchArgs["values"],
  id: string | undefined,
  defaults: Defaults | undefined,
  sessionCli: SessionCli,
) {
  const { installedAdapter, installedTarget } = await import(
    "./installed-target.ts"
  );
  const cwd = resolve(values.cwd ?? ".");
  let target: Target | undefined;
  try {
    if (id) {
      target = await installedTarget(id, cwd);
      if (!values.alias) await installedAdapter(target, cwd);
    }
    for (const spec of values.target ?? []) {
      const member = await installedTarget(spec.split(",")[0], cwd);
      await installedAdapter(member, cwd);
    }
    return target;
  } catch (error) {
    if (
      effectiveDefaults(defaults, target, {
        output:
          values.output === "json" || values.output === "text"
            ? values.output
            : undefined,
      }).values.output === "json"
    )
      sessionCli.printPreflightFailure(error);
    throw error;
  }
}

async function dispatchCommand(
  _command: string,
  targetId: string | undefined,
  args: string[],
) {
  const { findTarget } = await import("./targets.ts");
  const sessionCli = await import("./session-cli.ts");
  const permission = await import("./permission.ts");
  const { queueTimeout } = await import("./session-queue.ts");
  const { promptSource } = await import("./prompt.ts");
  const targetArg = targetId?.startsWith("-") ? undefined : targetId;
  const parsed = parseDispatchArgs(
    targetArg === undefined && targetId !== undefined
      ? [targetId, ...args]
      : args,
    permission.permissionModeOptions,
  );
  if (parsed.values.help) {
    console.log(renderHelp([commandHelp.dispatch]));
    return 0;
  }
  const defaults = remoteRequest?.defaults ?? (await readConfig()).defaults;
  const target = parsed.values["installed-only"]
    ? await offlineDispatchTarget(
        parsed.values,
        targetArg,
        defaults,
        sessionCli,
      )
    : await findTarget(targetArg, { required: true });
  const request = dispatchRequest(parsed, targetArg, target, {
    permission,
    queueTimeout,
    promptSource,
  });
  const dispatchDefaults =
    remoteRequest?.resolved ??
    effectiveDefaults(defaults, target, cliSettings(request));
  if (remoteRequest && dispatchDefaults.values.permissionMode === "caller")
    throw new Error("Remote dispatch requires --permission-mode deny.");
  let caller: ReturnType<typeof resolveCaller>;
  try {
    caller = resolveCaller(process.env, parsed.values);
  } catch (error) {
    if (
      dispatchDefaults.values.output === "json" &&
      error instanceof CallerError
    )
      sessionCli.printPreflightFailure(error);
    throw error;
  }
  const dispatcher = sessionCli.currentDispatcher(
    request.settings.dispatcher,
    caller,
  );
  const provenance = await sessionCli.dispatchProvenance(
    caller,
    parsed.values["installed-only"] && !!(request.session || request.alias),
  );
  return routeDispatch({
    dispatchDefaults,
    defaults,
    request,
    dispatcher,
    provenance,
    sessionCli,
  });
}

type Command = (
  command: string,
  targetId: string | undefined,
  args: string[],
) => Promise<number>;

const commands = new Map<string, Command>([
  [
    "workflow",
    async (_, sub, args) =>
      (await import("./workflow-cli.ts")).workflowCommand(
        sub,
        args,
        renderHelp([commandHelp.workflow]),
      ),
  ],
  ...(["hosts", "host-info"] as const).map((name): [string, Command] => [
    name,
    async (cmd, first, args) =>
      (await import("./remote-cli.ts")).showHosts(
        cmd,
        first === undefined ? [] : [first, ...args],
      ),
  ]),
  ["registry", registryCommand],
  ["adapters", registryCommand],
  ["install", installCommand],
  [
    "surfaces",
    (_command, targetId, args) =>
      showSurfaces(targetId === undefined ? [] : [targetId, ...args]),
  ],
  ["auth", authCommand],
  ["sessions", sessionsCommand],
  ["dispatch", dispatchCommand],
  [
    "config",
    async (...args) => (await import("./config-cli.ts")).configCommand(...args),
  ],
]);

async function main([command, targetId, ...args]: string[]): Promise<number> {
  if (
    command &&
    ["dispatch", "surfaces", "sessions"].includes(command) &&
    [targetId, ...args].some(
      (a) => a && /^--(?:host(?:-wait-ms|-label)?|repo|ref)(?:=|$)/.test(a),
    )
  ) {
    return (await import("./remote-cli.ts")).remoteCommand(
      command,
      targetId === undefined ? [] : [targetId, ...args],
      async (argv, req) => {
        remoteRequest = req;
        return main(argv);
      },
    );
  }
  const early = await runEarly(command, targetId, args);
  if (early !== undefined) return early;
  if (wantsHelp(command, targetId)) {
    console.log(
      command &&
        [
          "workflow",
          "surfaces",
          "dispatch",
          "config",
          "host-info",
          "hosts",
        ].includes(command)
        ? renderHelp([commandHelp[command]])
        : help,
    );
    return 0;
  }
  const run = commands.get(command);
  if (!run)
    throw new Error(
      "Expected registry, adapters, install, surfaces, auth, config, sessions, workflow or dispatch, or the flag --version or --print-home. See taube --help.",
    );
  return run(command, targetId, args);
}

// Older supported Node releases do not expose import.meta.main.
if (import.meta.main ?? true) {
  try {
    if (process.env.TAUBE_REMOTE_REQUEST) {
      remoteRequest = JSON.parse(process.env.TAUBE_REMOTE_REQUEST);
      delete process.env.TAUBE_REMOTE_REQUEST;
    }
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    const code =
      error instanceof CallerError || error instanceof ConfigError
        ? `${error.code}: `
        : "";
    console.error(
      `taube: ${code}${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}
