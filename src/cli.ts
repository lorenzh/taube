#!/usr/bin/env node

import { constants } from "node:os";
import { resolve } from "node:path";
import manifest from "../package.json" with { type: "json" };
import {
  CallerError,
  type CallerFlags,
  callerDispatcher,
  currentDispatcher,
  probeCaller,
  resolveCaller,
} from "./caller.ts";
import { type Flag, flagHelp } from "./commands/dispatch-options.ts";
import {
  dispatchOptions,
  surfacesOptions,
} from "./commands/forwarded-options.ts";
import { parseCommandArgs, requestedOutput } from "./commands/parse-args.ts";
import type { DispatchDefaults } from "./contract.ts";
import type { DirectOptions } from "./direct-session.ts";
import { cliMcpServers } from "./dispatch/mcp-servers.ts";
import {
  ConfigError,
  type Defaults,
  effectiveDefaults,
  readConfig,
  resolvedOptions,
} from "./dispatch-defaults.ts";
import { DispatchError, isWorktreeFailure } from "./dispatch-error.ts";
import { taubeHome } from "./home.ts";
import type { RemoteRequest } from "./remote-cli.ts";
import { questionDeadline } from "./sessions/question.ts";
import { workflowModeEnvelope } from "./workflow/modes.ts";
import { rewriteWorktreeArgs } from "./worktree-args.ts";

let remoteRequest: RemoteRequest | undefined;
// --host auto also sets remoteRequest when it selects a local checkout.
const sshForwarded = !!process.env.TAUBE_REMOTE_REQUEST;
const callerPair = "--caller-harness NAME --caller-session-id ID";
const installedAdaptersHelp = "Installed adapters appear in taube surfaces.";
const fallbackUsage = `[${callerPair}]`;
const readScopeUsage = `[--dispatcher ID | --mine | --all | ${callerPair}]`;
const waitSelectionUsage =
  "[--any] [--exact] [--timeout-ms MS] [--include-response] [--include-final-response] [--include-result]";
const waitOptionsUsage = `${waitSelectionUsage} [--result-file PATH | --result-dir DIR]`;
const permissionModeUsage =
  "[--permission-mode deny|caller] [--allow KIND[:PATTERN] | --no-allow]";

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
      "  taube workflow list [--output text|json | --json]",
      "  taube workflow show (FILE | NAME | -) [--cwd DIR] [--output text|json | --json]",
      "  taube workflow watch [--once] [--dispatcher ID | --mine | --all] [--id RUN]",
      "  taube workflow status [RUN] [--values] [--mine | --all | --dispatcher ID] [--limit N]",
      "  taube workflow stop RUN [--epoch N]",
      "  taube workflow wait RUN",
      `  taube workflow decision RUN (--wait | --ack ID) [--dispatcher RUN] ${fallbackUsage}`,
      `  taube workflow permissions RUN [--wait] [--include-action] [--dispatcher RUN] ${fallbackUsage}`,
      `  taube workflow questions RUN [--wait] [--dispatcher RUN] ${fallbackUsage}`,
      `  taube workflow continue RUN ${fallbackUsage}`,
      "  taube workflow journal RUN [--tail N]",
      "  taube workflow eval EXPRESSION [--values FILE]",
      "  taube workflow validate (FILE | NAME | -) [--input NAME=VALUE ...] [--set KEY=VALUE ...] [--cwd DIR] [--worktree] [--accept-edits] [--permission-mode deny|caller]",
      `  taube workflow run (FILE | NAME | -) [--input NAME=VALUE ...] [--set KEY=VALUE ...] [--cwd DIR] [--worktree] [--accept-edits] [--detach] [--permission-mode deny|caller] [--stub [FILE]] ${fallbackUsage}`,
    ],
    prose: [
      "Use lowercase ASCII words separated by single hyphens for new workflow names.",
      "Names search the invocation project’s .taube/workflows before the Taube home’s workflows. Use taube workflow run './flows/mine.json' for an explicit path.",
      "Use workflow show NAME to inspect settings. Override one with --set review.effort=high.",
      "For caller permissions, validate with --permission-mode caller and run with --detach --permission-mode caller.",
      "Every run, including --stub, needs a caller. Omit both flags when detected. Otherwise reuse the pair for permissions, questions, decision and caller-mode continue.",
      "Create and run a personal and a project workflow from a repository root in a plain shell.",
      '    personal="$(taube --print-home)/workflows"',
      '    mkdir -p "$personal" .taube/workflows',
      `    echo '{"version":1,"steps":{"answer":{"transform":"42"}}}' > "$personal/return-answer.json"`,
      `    echo '{"version":1,"name":"double-number","inputs":{"n":"number"},"steps":{"twice":{"transform":"$inputs.n * 2"}}}' > .taube/workflows/double-number.json`,
      "    taube workflow list",
      "    taube workflow show double-number --json",
      "    taube workflow validate double-number --input n=21",
      "    taube workflow run return-answer --caller-harness shell --caller-session-id workflow-demo",
      "    taube workflow run double-number --input n=21 --caller-harness shell --caller-session-id workflow-demo",
    ],
    flags: [],
  },
  repositories: {
    usage: [
      "  taube repositories check URL --ref REF [--host NAME] [--json] (Experimental)",
      "  taube repositories list [--host NAME] [--json] (Experimental)",
      "  taube repositories prune --id CACHE_ID [--host NAME] [--apply] [--json] (Experimental)",
    ],
    flags: [],
  },
  hosts: {
    usage: [
      "  taube hosts [--passive] [--connected] [--json] (Experimental)",
      "  taube hosts check NAME [--install|--no-install] [--skip-auth] [--connected-only --master-generation GENERATION] [--json] (Experimental)",
      "  taube hosts connect NAME [--add-key] [--copy-key [KEY]] [--persist DURATION|forever] [--no-check] [--install|--no-install] [--skip-auth] [--json] (Experimental)",
      "  taube hosts disconnect NAME [--force] [--json] (Experimental)",
    ],
    flags: [],
    prose: [
      "Use --skip-auth to skip adapter login probes. On supported runtimes, bind check to the approved masterGeneration from hosts --connected --json.",
      "check discovers and verifies the remote launch environment, and offers to install Taube when the default launcher is missing: --install consents without a prompt and --no-install suppresses the question. connect opens an SSH connection in the terminal and runs check unless --no-check is set. DURATION defaults to 8h of idle time. Use forever to keep the connection until it closes. disconnect lets running commands finish, and --force closes it at once.",
    ],
  },
  "host-info": {
    usage: ["  taube host-info [--json] (Experimental)"],
    flags: [],
  },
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
      "  taube surfaces [--full] [--host local | --host NAME | --all-hosts]",
      "  taube surfaces [--full] [--models [--cwd DIR]] [--host local | --host NAME]",
      "  taube surfaces --registry",
      "  taube surfaces --caller",
      "  taube surfaces <target> --models [--cwd DIR] [--full] [--host local | --host NAME]",
    ],
    flags: ["models", "cwd", "host"],
    wording: {
      host: "  --host NAME     Experimental. Query one SSH host or use local to skip SSH discovery.",
      cwd: "  --cwd DIR       Set the working directory for --models on the selected machine.",
    },
    prose: [
      "surfaces lists local targets and their last known authentication status.",
      "Configured hosts appear separately. By default only approved connections and hosts with autoConnect are probed. Use --host local to skip host discovery, --host NAME for one receiver or --all-hosts to probe every host.",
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
    usage: ["  taube auth check <target> [--host NAME]"],
    flags: [],
    prose: ["auth check queries one ACP adapter and records its login status."],
  },
  "sessions fetch": {
    usage: [
      "  taube sessions fetch ID --host NAME [--into DIR] [--dispatcher ID] [--json]",
    ],
    flags: ["host", "into", "dispatcher"],
    prose: ["Fetch a pinned result into a local Git ref."],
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
      "For an open remote connection that advertises generationBoundSessions, use --host NAME --connected-only --master-generation GENERATION.",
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
  "sessions release-route": {
    usage: [
      `  taube sessions release-route --request-id NAME [--dispatcher ID] ${fallbackUsage}`,
    ],
    flags: ["request-id", "dispatcher", "caller-harness"],
    prose: [
      "Release a replay route only after the original receiver fences the attempt or confirms pruning.",
    ],
  },
  "sessions wait": {
    usage: [
      `  taube sessions wait --group NAME ${readScopeUsage} ${waitSelectionUsage} [--result-dir DIR]`,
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
      "Use --until-question without result options or --exact-turn to return when an open question is ready. Add --include-attachments to include authorized files up to 256 KiB in total.",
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
      "sessions watch --id ID streams live metadata, including setup and delivery changes, and exits when that run finishes. Use sessions wait --include-result to collect the result.",
    ],
  },
  "sessions questions": {
    usage: ["  taube sessions questions ID [--host NAME] [--dispatcher ID]"],
    flags: [],
    prose: ["List the questions and answers recorded for a session."],
  },
  "sessions answer": {
    usage: [
      "  taube sessions answer ID --question-id QID (--choose ID[,ID] | --text TEXT | --other TEXT) [--comment TEXT] [--attach FILE] [--host NAME] [--dispatcher ID]",
    ],
    flags: [],
    prose: [
      "Answer the session's open question. Repeat --attach for multiple files.",
    ],
  },
  "sessions attachment": {
    usage: [
      "  taube sessions attachment ID ATT -o DIR [--host NAME] [--dispatcher ID]",
    ],
    flags: [],
    prose: ["Fetch an attachment by its recorded ID into a local directory."],
  },
  "sessions permissions": {
    usage: [
      `  taube sessions permissions --group NAME [--dispatcher ID] [--wait] [--include-action] ${fallbackUsage}`,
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
  "sessions push": {
    usage: [
      "  taube sessions push ID [--host NAME] [--dispatcher ID | --mine]",
    ],
    flags: ["dispatcher", "mine", "all", "caller-harness"],
    prose: [
      "Retry publishing a finished run's pinned result without starting the agent.",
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
      `  taube dispatch --target SPEC --target SPEC ... --detach [--group NAME] [--host NAME] [--worktree | --shared-cwd] [--result-dir DIR] [--dispatcher ID] ${fallbackUsage}`,
      `  taube dispatch --session ID [--detach] [--result-file PATH] [--request-id NAME] [--prompt TEXT | --prompt-file FILE] [--output text|json] [--accept-edits | --no-accept-edits] [--queue-timeout-ms MS] ${permissionModeUsage} [--dispatcher ID] ${fallbackUsage}`,
      `  taube dispatch [<target>] --alias NAME [--detach] [--result-file PATH] [--prompt TEXT | --prompt-file FILE] [--output text|json] [--accept-edits | --no-accept-edits] [--queue-timeout-ms MS] ${permissionModeUsage} [--dispatcher ID] ${fallbackUsage}`,
      `  taube dispatch <target> [--installed-only] [--detach] [--result-file PATH] [--prompt TEXT | --prompt-file FILE] [--output text|json] [--model ID] [--effort LEVEL] [--session-mode ID | --accept-edits | --no-accept-edits] [--queue-timeout-ms MS] ${permissionModeUsage} [--cwd DIR] [--worktree [NAME]] [--worktree-base REF] [--dispatcher ID] [--request-id NAME] ${fallbackUsage}`,
    ],
    flags: [
      "host",
      "installed-only",
      "host-label",
      "host-wait-ms",
      "repo",
      "repo-local",
      "allow-project-launcher",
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
      "mcp-server",
      "require-caller-tool",
      "question-deadline",
      "target",
      "group",
      "shared-cwd",
      "result-dir",
      "worktree",
      "setup",
      "worktree-base",
      "session-mode",
      "dispatcher",
      "caller-harness",
      "request-id",
    ],
    prose: [
      "Remote dispatch requires --permission-mode deny. Use --host NAME for one receiver or --host auto for placement with a positional target.",
      "Use --cwd for an existing checkout. Both repository transfers replace --cwd and --worktree. For detached SSH jobs, save files with sessions wait.",
      "dispatch starts a conversation or sends a follow-up with --session or --alias.",
      "Assistant text streams to stdout. Taube writes its own notices to stderr.",
      "Foreground adapter failures can print buffered adapter stderr. Permission denials and interruptions discard the buffer.",
      "Set TAUBE_DEBUG=1 to stream adapter stderr live during foreground dispatch and auth checks.",
      "Partial turns and unanswered permission requests exit nonzero.",
    ],
    footer: "Omit --model and --effort to use the target defaults.",
  },
};

export function renderHelp(entries: HelpEntry[], global = false) {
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
  return parseCommandArgs({
    args,
    allowPositionals: true,
    options: surfacesOptions,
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

async function discoverHosts(localOnly: boolean, all: boolean) {
  if (localOnly || remoteRequest) return;
  const { hostSurfaces } = await import("./remote/surfaces.ts");
  return hostSurfaces(await readConfig(), all);
}

function checkRemoteSurfaces(command: string, args: (string | undefined)[]) {
  if (command === "surfaces" && args.includes("--all-hosts"))
    throw new Error("Usage: taube surfaces --all-hosts [--full]");
}

async function showSurfaces(args: string[], localOnly = false) {
  const parsed = parseSurfacesArgs(args);
  const { values, positionals } = parsed;
  if (values.help) {
    console.log(renderHelp([commandHelp.surfaces]));
    return 0;
  }
  if (
    values["all-hosts"] &&
    (values.registry ||
      values.models ||
      values.caller ||
      localOnly ||
      remoteRequest)
  )
    throw new Error("Usage: taube surfaces --all-hosts [--full]");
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
    const local = await surfaces({ full: values.full });
    const hosts = await discoverHosts(localOnly, !!values["all-hosts"]);
    console.log(JSON.stringify({ ...local, hosts }, null, 2));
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
  // Older receivers reject this entry before executing any host inspection.
  if (command === "_refresh-auth-v1" && targetId) {
    const { refreshAuth } = await import("./auth-check.ts");
    console.log(JSON.stringify(await refreshAuth([targetId, ...args])));
    return 0;
  }
  if (command === "_inspect-host-v1" && targetId === undefined) {
    // The read-only entry answers the same inspection as `host-info --json`,
    // including the authorized replay requests the caller passes in the
    // environment.
    const { showHostInfo } = await import("./commands/hosts-cli.ts");
    return showHostInfo();
  }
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
  const { values, positionals } = parseCommandArgs({
    args,
    allowPositionals: true,
    options: { host: { type: "string" } },
  });
  if (targetId !== "check" || positionals.length !== 1)
    throw new Error("Usage: taube auth check <target> [--host NAME].");
  if (values.host !== undefined && values.host !== "local") {
    const { checkRemoteAuth } = await import("./commands/hosts-cli.ts");
    return checkRemoteAuth(values.host, positionals[0]);
  }
  const { checkAuth } = await import("./auth-check.ts");
  const result = await checkAuth(positionals[0]);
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
  const binding = remoteRequest?.replayBinding;
  if (binding && binding !== "classic") {
    try {
      await (await import("./config/receiver-home.ts")).verifyReceiverHome(
        binding,
      );
    } catch (error) {
      (await import("./session-cli.ts")).printPreflightFailure(error);
      return 1;
    }
  }
  const { showSessions } = await import("./session-cli.ts");
  return showSessions(
    targetId === undefined ? [] : [targetId, ...args],
    targetId && Object.hasOwn(commandHelp, `sessions ${targetId}`)
      ? renderHelp([commandHelp[`sessions ${targetId}`]])
      : help,
    remoteRequest,
  );
}

function parseDispatchArgs(
  args: string[],
  permissionModeOptions: PermissionModule["permissionModeOptions"],
) {
  return parseCommandArgs({
    args: rewriteWorktreeArgs(args),
    options: dispatchOptions(permissionModeOptions),
  });
}

type DispatchArgs = ReturnType<typeof parseDispatchArgs>;

type DispatchRequest = ReturnType<typeof dispatchRequest> &
  Pick<DirectOptions, "mcpServers">;

const legacyModeNotice =
  "taube: --mode is deprecated. Use --session-mode; --mode stops working in a later release.";

// Validates dispatch flags in the order the CLI has always reported them.
function dispatchRequest(
  { values }: DispatchArgs,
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
  const { sessionMode, legacy } = modules.permission.parseSessionMode(settings);
  if (legacy) console.error(legacyModeNotice);
  const request = {
    source,
    sessionMode,
    output,
    detach,
    session,
    alias,
    settings,
    targetArg,
    target,
    resultFile: settings["result-file"] && resolve(settings["result-file"]),
    queueTimeoutMs: modules.queueTimeout(settings["queue-timeout-ms"]),
    questionDeadlineMs: questionDeadline(settings["question-deadline"]),
    requiredCallerTools: [
      ...new Set(
        [
          ...(settings["require-tool"] ?? []),
          ...(settings["require-caller-tool"] ?? []),
        ].map(requiredCallerTool),
      ),
    ],
    acceptEdits,
    allowances: modules.permission.parseAllowances(
      settings.allow,
      settings["no-allow"],
    ),
    permissionMode: modules.permission.parsePermissionMode(
      settings["permission-mode"],
    ),
  } as const;
  checkDispatchSelectors(request);
  return request;
}

function requiredCallerTool(name: string) {
  if (name === "ask_caller" || name === "progress" || name === "brief")
    return name;
  throw new Error(`Unknown caller tool: ${name}.`);
}

function checkDispatchSelectors({
  session,
  alias,
  settings,
  targetArg,
  target,
}: Pick<
  DispatchRequestFields,
  "session" | "alias" | "settings" | "targetArg" | "target"
>) {
  if (session !== undefined && alias !== undefined)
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
  automaticGroup: boolean;
  dispatchDefaults: DispatchDefaults;
  defaults?: Defaults;
  request: DispatchRequest;
  dispatcher: string | null;
  provenance: Awaited<ReturnType<SessionCli["dispatchProvenance"]>>;
  sessionCli: SessionCli;
};

function checkGroupOptions(request: DispatchRequest) {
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
}

async function dispatchGroupCommand(
  {
    request,
    dispatcher,
    provenance,
    defaults,
    automaticGroup,
    dispatchDefaults,
    sessionCli,
  }: DispatchContext,
  targets: string[],
) {
  checkGroupOptions(request);
  const { settings } = request;
  if (automaticGroup) {
    const { planGroup } = await import("./groups.ts");
    planGroup(targets, dispatcher, settings.group);
    const error = new Error(
      "Group dispatch does not support --host auto. Use --host NAME for the whole group, or dispatch each job separately with a positional target and --host auto.",
    );
    if (dispatchDefaults.values.output === "json")
      sessionCli.printPreflightFailure(error, "group_auto_unsupported");
    throw error;
  }
  const { dispatchGroup } = await import("./detach.ts");
  return dispatchGroup(
    import.meta.url,
    targets,
    settings.group,
    {
      ...request.source,
      installedOnly: settings["installed-only"],
      verifiedTransfer: remoteRequest?.verifiedTransfer,
      repository: remoteRequest?.repository,
      setup: settings.setup,
      allowProjectLauncher: settings["allow-project-launcher"],
      remote: !!remoteRequest,
      remoteAnswers: remoteRequest?.remoteAnswers,
      origin: remoteRequest?.origin,
      sshForwarded,
      ...provenance,
      dispatcher,
      cwd: settings.cwd,
      acceptEdits: request.acceptEdits,
      queueTimeoutMs: request.queueTimeoutMs,
      questionDeadlineMs: request.questionDeadlineMs,
      mcpServers: request.mcpServers,
      requiredCallerTools: request.requiredCallerTools,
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
  if (settings["mcp-server"])
    throw new Error("--mcp-server applies only to a new conversation.");
  if (
    request.questionDeadlineMs !== undefined ||
    request.requiredCallerTools?.length
  )
    throw new Error("Caller tool options apply only to a new dispatch.");
  if (settings.worktree !== undefined)
    throw new Error("--worktree applies only to a new conversation.");
  if (
    settings.cwd !== undefined ||
    settings.model !== undefined ||
    settings.effort !== undefined ||
    request.sessionMode
  )
    throw new Error(
      "--cwd, --model, --effort and --session-mode apply only to a new conversation.",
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
      remoteAnswers: remoteRequest?.remoteAnswers,
      origin: remoteRequest?.origin,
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
      routeGeneration: remoteRequest?.routeGeneration,
      replayBinding: remoteRequest
        ? (remoteRequest.replayBinding ?? "classic")
        : undefined,
      detachedEntry,
    },
  );
}

function cliSettings(request: DispatchRequest) {
  const { settings } = request;
  return {
    model: settings.model,
    effort: settings.effort,
    sessionMode: request.sessionMode,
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
      if (!request.settings["allow-project-launcher"])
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
    origin: remoteRequest?.origin,
    installedOnly: settings["installed-only"],
    relayResult: remoteRequest?.relayResult,
    resultFile: request.resultFile,
    verifiedTransfer: remoteRequest?.verifiedTransfer,
    repository: remoteRequest?.repository,
    setup: settings.setup,
    allowProjectLauncher: settings["allow-project-launcher"],
    remote: sshForwarded || !!remoteRequest,
    remoteAnswers: remoteRequest?.remoteAnswers,
    questionDeadlineMs: request.questionDeadlineMs,
    mcpServers: request.mcpServers,
    requiredCallerTools: request.requiredCallerTools,
    sshForwarded,
    memberId: remoteRequest?.reservation,
    routeGeneration: remoteRequest?.routeGeneration,
    replayBinding: remoteRequest
      ? (remoteRequest.replayBinding ?? "classic")
      : undefined,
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
  selected: (target: Target) => void,
) {
  const { installedAdapter, installedTarget } = await import(
    "./installed-target.ts"
  );
  const cwd = resolve(values.cwd ?? ".");
  let target: Target | undefined;
  if (id) {
    target = await installedTarget(id, cwd);
    selected(target);
    if (
      !values.alias &&
      !values["allow-project-launcher"] &&
      !workflowModeEnvelope(values.dispatcher, values["request-id"])
    )
      await installedAdapter(target, cwd);
  }
  for (const spec of values.target ?? []) {
    const member = await installedTarget(spec.split(",")[0], cwd);
    if (!values["allow-project-launcher"]) await installedAdapter(member, cwd);
  }
  return target;
}

function dispatchServers(parsed: DispatchArgs, configured: unknown) {
  const external = parsed.values["mcp-server"];
  const restricted =
    remoteRequest || sshForwarded || process.env.TAUBE_WORKFLOW_STEP;
  if (restricted && external)
    throw new Error(
      "--mcp-server requires a local dispatch outside workflows.",
    );
  return restricted ? undefined : cliMcpServers(external, configured);
}

function checkProjectLauncher(parsed: DispatchArgs) {
  if (
    parsed.values["allow-project-launcher"] &&
    (!(remoteRequest?.repository ?? remoteRequest?.verifiedTransfer) ||
      parsed.values["no-project-launcher"])
  )
    throw new Error(
      "--allow-project-launcher requires a managed --repo checkout.",
    );
}

async function prepareLocalDispatch(argv: string[], sessionCli: SessionCli) {
  const { findTarget } = await import("./targets.ts");
  const permission = await import("./permission.ts");
  const { queueTimeout } = await import("./session-queue.ts");
  const { promptSource } = await import("./prompt.ts");
  let output: string | undefined;
  let errorCode: string | undefined = "invalid_arguments";
  try {
    const args = argv[0]?.startsWith("--setup")
      ? (await import("./commands/remote-options.ts")).parseRemoteOptions(
          "dispatch",
          argv,
        ).args
      : argv;
    const targetArg = args[0]?.startsWith("-") ? undefined : args[0];
    const parsed = parseDispatchArgs(
      targetArg === undefined ? args : args.slice(1),
      permission.permissionModeOptions,
    );
    if (parsed.values.help) return;
    const requested = parsed.values.output;
    output = requested;
    checkProjectLauncher(parsed);
    const cliOutput =
      requested === "json" || requested === "text" ? requested : undefined;
    errorCode = "invalid_config";
    const config = remoteRequest ? undefined : await readConfig();
    const defaults = remoteRequest?.defaults ?? config?.defaults;
    const selected = (target?: Target) => {
      output = effectiveDefaults(defaults, target, { output: cliOutput }).values
        .output;
    };
    selected();
    errorCode = undefined;
    await (await import("./worktrees/setup.ts")).checkSetup(
      parsed.values,
      !!(remoteRequest?.repository ?? remoteRequest?.verifiedTransfer),
    );
    const target = parsed.values["installed-only"]
      ? await offlineDispatchTarget(parsed.values, targetArg, selected)
      : await findTarget(targetArg, { required: true });
    selected(target);
    errorCode = "invalid_arguments";
    const fields = dispatchRequest(parsed, targetArg, target, {
      permission,
      queueTimeout,
      promptSource,
    });
    const mcpServers = dispatchServers(parsed, config?.mcpServers);
    return { parsed, defaults, request: { ...fields, mcpServers }, target };
  } catch (error) {
    output ??= requestedOutput(argv);
    if (output === "json") sessionCli.printPreflightFailure(error, errorCode);
    throw error;
  }
}

async function detachedDispatcher(
  dispatcher: string | null,
  request: DispatchRequest,
  caller: ReturnType<typeof resolveCaller>,
) {
  if (dispatcher || remoteRequest?.replayBinding === "classic")
    return dispatcher;
  const { classifyReplay } = await import("./dispatch/request-receipt.ts");
  return classifyReplay({
    localSource: !!remoteRequest?.verifiedTransfer,
    detached: !!request.detach,
    requestId: request.settings["request-id"],
    alias: !!request.alias,
    group: !!request.settings.target,
  })
    ? callerDispatcher(caller)
    : dispatcher;
}

async function verifyDispatchBinding(
  sessionCli: SessionCli,
  request: DispatchRequest,
  scope: {
    caller: ReturnType<typeof resolveCaller>;
    dispatcher: string | null;
  },
) {
  const binding = remoteRequest?.replayBinding;
  try {
    if (binding && binding !== "classic")
      await (await import("./config/receiver-home.ts")).verifyReceiverHome(
        binding,
      );
    else if (!remoteRequest) await rejectLocalRelocation(request, scope);
    return true;
  } catch (error) {
    sessionCli.printPreflightFailure(error);
    return false;
  }
}

async function rejectLocalRelocation(
  request: DispatchRequest,
  {
    caller,
    dispatcher,
  }: { caller: ReturnType<typeof resolveCaller>; dispatcher: string | null },
) {
  const requestId = request.settings["request-id"];
  const { classifyReplay } = await import("./dispatch/request-receipt.ts");
  if (
    !dispatcher ||
    !requestId ||
    !classifyReplay({
      localSource: !!remoteRequest?.verifiedTransfer,
      detached: !!request.detach,
      requestId,
      alias: !!request.alias,
      group: !!request.settings.target,
    })
  )
    return;
  const { readReplayRoute } = await import("./remote/replay-route.ts");
  if (await readReplayRoute({ caller, dispatcher, requestId }))
    throw (await import("./dispatch-error.ts")).requestConflict();
}

function resolveDispatchCaller(
  flags: CallerFlags,
  output: "text" | "json",
  sessionCli: SessionCli,
) {
  try {
    return resolveCaller(process.env, flags);
  } catch (error) {
    if (output === "json" && error instanceof CallerError)
      sessionCli.printPreflightFailure(error);
    throw error;
  }
}

async function dispatchCommand(
  _command: string,
  first: string | undefined,
  rest: string[],
  automaticGroup = false,
) {
  const sessionCli = await import("./session-cli.ts");
  const prepared = await prepareLocalDispatch(
    first === undefined ? rest : [first, ...rest],
    sessionCli,
  );
  if (!prepared) {
    console.log(renderHelp([commandHelp.dispatch]));
    return 0;
  }
  const { parsed, defaults, request, target } = prepared;
  const dispatchDefaults =
    remoteRequest?.resolved ??
    effectiveDefaults(defaults, target, cliSettings(request));
  if (remoteRequest && dispatchDefaults.values.permissionMode === "caller")
    throw new Error("Remote dispatch requires --permission-mode deny.");
  const caller = resolveDispatchCaller(
    parsed.values,
    dispatchDefaults.values.output,
    sessionCli,
  );
  const scopedDispatcher = currentDispatcher(
    request.settings.dispatcher,
    caller,
  );
  const dispatcher = await detachedDispatcher(
    scopedDispatcher,
    request,
    caller,
  );
  if (
    !(await verifyDispatchBinding(sessionCli, request, { caller, dispatcher }))
  )
    return 1;
  const provenance = await sessionCli.dispatchProvenance(
    caller,
    parsed.values["installed-only"] && !!(request.session || request.alias),
  );
  try {
    return await routeDispatch({
      automaticGroup,
      dispatchDefaults,
      defaults,
      request,
      dispatcher,
      provenance,
      sessionCli,
    });
  } catch (error) {
    if (!(error instanceof DispatchError)) throw error;
    const { failure } = error;
    if (
      dispatchDefaults.values.output !== "json" ||
      (!isWorktreeFailure(failure) && failure.code !== "git_missing")
    )
      throw error;
    sessionCli.printPreflightFailure(error);
    return 1;
  }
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
  [
    "repositories",
    async (_, sub, args) =>
      (await import("./commands/repositories-cli.ts")).repositoriesCommand(
        sub,
        args,
      ),
  ],
  ...(["hosts", "host-info"] as const).map((name): [string, Command] => [
    name,
    async (cmd, first, args) =>
      (await import("./commands/hosts-cli.ts")).showHosts(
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

async function receiverDispatch(targetId: string | undefined, args: string[]) {
  const { validReceiverHomeId } = await import("./config/receiver-home.ts");
  if (
    !validReceiverHomeId(remoteRequest?.routeGeneration) ||
    !validReceiverHomeId(remoteRequest?.replayBinding)
  )
    throw new Error("Missing receiver home binding or route generation.");
  return dispatchCommand("dispatch", targetId, args);
}

// Only session commands, a session dispatch and an explicit host check may
// bind a command to an observed master generation.
function rejectsGenerationFlags(
  command: string | undefined,
  targetId: string | undefined,
  args: string[],
) {
  if (!command || ["sessions", "dispatch"].includes(command)) return false;
  if (command === "hosts" && targetId === "check") return false;
  return [targetId, ...args].some(
    (arg) => arg && /^--(?:connected-only|master-generation)(?:=|$)/.test(arg),
  );
}

function repositoryHelp(
  command: string | undefined,
  sub: string | undefined,
  args: string[],
) {
  if (!args.some((arg) => arg === "--help" || arg === "-h")) return;
  if (command === "sessions" && sub === "fetch")
    return commandHelp["sessions fetch"];
  if (command === "repositories") return commandHelp.repositories;
}
function internalCommand(
  command: string | undefined,
  targetId: string | undefined,
  args: string[],
) {
  if (command === "_repo-local")
    return import("./commands/local-transfer-cli.ts").then((m) =>
      m.receiverTransfer(targetId, args[0]),
    );
  const requested = repositoryHelp(command, targetId, args);
  if (requested) {
    console.log(renderHelp([requested]));
    return Promise.resolve(0);
  }
  if (command === "sessions" && targetId === "fetch")
    return import("./commands/fetch-cli.ts").then((m) => m.fetchCommand(args));
  if (command === "_replay-dispatch") return receiverDispatch(targetId, args);
  if (command === "sessions" && targetId === "release-route")
    return import("./commands/release-route-cli.ts").then((m) =>
      m.releaseRouteCommand(args),
    );
}
async function main([command, targetId, ...args]: string[]): Promise<number> {
  const internal = internalCommand(command, targetId, args);
  if (internal) return internal;
  if (rejectsGenerationFlags(command, targetId, args))
    throw new Error(
      "Generation-bound options require sessions, dispatch --session, or hosts check",
    );
  if (
    command &&
    ["dispatch", "surfaces", "sessions"].includes(command) &&
    [targetId, ...args].some(
      (a) =>
        a &&
        /^--(?:host(?:-wait-ms|-label)?|repo-local|repo|ref|connected-only|master-generation)(?:=|$)/.test(
          a,
        ),
    )
  ) {
    checkRemoteSurfaces(command, [targetId, ...args]);
    return (await import("./remote-cli.ts")).remoteCommand(
      command,
      targetId === undefined ? [] : [targetId, ...args],
      async (argv, req, automaticGroup) => {
        if (automaticGroup) {
          const [cmd, first, ...rest] = argv;
          return dispatchCommand(cmd, first, rest, automaticGroup);
        }
        if (command === "surfaces") return showSurfaces(argv.slice(1), true);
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
          "repositories",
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

async function admittedReceiverCommand(argv: string[]) {
  if (argv[0] !== "dispatch") return main(argv);
  const { receiveMuxReply } = await import("./commands/mux-reply-cli.ts");
  return receiveMuxReply(argv.slice(1), import.meta.url);
}

async function validateReceiverRepository(
  request: RemoteRequest,
  argv: string[],
) {
  if (!request.repository) return;
  const git = await import("./worktrees/repository-git.ts");
  try {
    git.validateRepositoryUrl(request.repository.url);
  } catch (error) {
    // Validation precedes dispatch argument parsing and target lookup.
    if (argv[0] !== "dispatch" && argv[0] !== "_replay-dispatch") throw error;
    const output =
      requestedOutput(argv.slice(1)) ??
      request.resolved?.values?.output ??
      request.defaults?.output;
    if (error instanceof DispatchError && output === "json")
      (await import("./session-cli.ts")).printPreflightFailure(error);
    throw error;
  }
}

// Older supported Node releases do not expose import.meta.main.
if (import.meta.main ?? true) {
  try {
    const argv = process.argv.slice(2);
    if (process.env.TAUBE_REMOTE_REQUEST) {
      const { parseOrigin } = await import("./sessions.ts");
      const request: RemoteRequest = JSON.parse(
        process.env.TAUBE_REMOTE_REQUEST,
      );
      await validateReceiverRepository(request, argv);
      remoteRequest = { ...request, origin: parseOrigin(request.origin) };
      delete process.env.TAUBE_REMOTE_REQUEST;
    }
    const { muxReceiverEntry, runMuxReceiver } = await import(
      "./remote/mux-receiver.ts"
    );
    process.exitCode =
      argv[0] === muxReceiverEntry
        ? await runMuxReceiver(argv.slice(1), admittedReceiverCommand)
        : await main(argv);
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
