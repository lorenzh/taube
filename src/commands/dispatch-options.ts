// Option names and help text of the CLI, and the rows of the dispatch option
// table in cli.md. cli.ts renders the help from flagHelp. The script behind
// `bun run docs:generate` renders the rows into the guide. A test keeps the
// rows, flagHelp and the dispatch help in step. The module holds data only and
// imports nothing, so cli.ts can load it on every start.

// One help line per flag. renderHelp in cli.ts prints them in this order.
export const flagHelp = {
  "installed-only":
    "  --installed-only  Require a verified local launcher. Skip downloads and updates.",
  host: "  --host NAME       Experimental. Run on a configured SSH host. Use auto only with a positional dispatch target.",
  "repo-local":
    "  --repo-local DIR [--ref REF]  Experimental. Send a commit (default HEAD) and its history to a named host for one new job.",
  into: "  --into DIR  Fetch into this local repository.",
  repo: "  --repo URL --ref REF   Experimental. Fetch a ref into a fresh worktree and push the run branch on completion, even without new commits.",
  "allow-project-launcher":
    "  --allow-project-launcher   Trust the managed checkout’s .acpxrc.json adapter command.",
  "host-label":
    "  --host-label LABEL   Experimental. Require this label for placement (repeatable).",
  "host-wait-ms":
    "  --host-wait-ms MS    Experimental. Wait for placement capacity (default 0).",
  "result-file": "  --result-file PATH  Save the latest turn’s answer to PATH.",
  "result-dir":
    "  --result-dir DIR    Save each returned session’s answer in DIR.",
  setup: "  --setup PROFILE  Run an approved profile in the new worktree.",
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
    "  --permission-mode MODE  Cancel ACP permission requests (deny) or wait up to 60s for the caller (caller).\n                   Follow-ups inherit the source run's recorded permission mode. Defaults to deny without one.\n                   Override when starting a new run. Queued prompts use the running session's policy.",
  "session-mode":
    "  --session-mode ID   Request an advertised session mode. Also accepted as the\n                   deprecated --mode ID, which warns on stderr.",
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
  any: "  --any            Return all finished selections as soon as one finishes. Track pendingSessionIds and names awaiting registration in pendingRequestIds.\n                   Successful waits include pendingRequests ({sessionId, requestId, label} per pending session ID). Older receivers can omit it.",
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
  "mcp-server":
    "  --mcp-server JSON  Add an ACP MCP server to a new local conversation (repeatable).",
  "require-caller-tool":
    "  --require-caller-tool NAME, --require-tool NAME\n                   Require ask_caller, progress or brief before the first prompt (repeatable).",
  "question-deadline":
    "  --question-deadline DURATION  Apply the recommendation after this time if nobody answers (for example 30s).",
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

export type Flag = keyof typeof flagHelp;

// A row of the dispatch option table. A row may group flags that belong
// together. `option` and `doc` are Markdown; escape a pipe as `\|`.
export type OptionRow = {
  flags: Flag[];
  option: string;
  default: string;
  doc: string;
};

export const dispatchOptionRows: OptionRow[] = [
  {
    flags: ["prompt"],
    option: "`--prompt TEXT`",
    default: "Read stdin to EOF",
    doc: "Send this argument as the full instruction.",
  },
  {
    flags: ["prompt-file"],
    option: "`--prompt-file FILE`",
    default: "Read stdin to EOF",
    doc: "Read the entire UTF-8 file as the instruction. Relative paths start in the calling shell’s directory, including when you set `--cwd`. Choose one input flag.",
  },
  {
    flags: ["mcp-server"],
    option: "`--mcp-server JSON`",
    default: "`mcpServers` in config.json",
    doc: "Supply an HTTP, SSE or stdio MCP server for a new local conversation. Repeat to replace the configured list.",
  },
  {
    flags: ["require-caller-tool"],
    option: "`--require-caller-tool NAME`",
    default: "Unset",
    doc: "Fail before prompting if the adapter did not register the requested caller tool. Repeat to require multiple tools.",
  },
  {
    flags: ["question-deadline"],
    option: "`--question-deadline DURATION`",
    default: "Wait for the caller",
    doc: "Apply the recommendation after the question has been pending for this duration, for example `30s`.",
  },
  {
    flags: ["allow"],
    option: "`--allow KIND` or `--allow execute:GLOB`",
    default:
      "Recorded allowances for follow-ups, otherwise the [configured](configuration.md#configure-dispatch-defaults) allowances",
    doc: "Repeat to grant multiple allowances on dispatch, resume or continue. On a new dispatch they add to the configured allowances. On a follow-up that starts a new run they replace the inherited list. A follow-up queued on a running session keeps its allowances; a different list fails.",
  },
  {
    flags: ["permission-mode"],
    option: "`--permission-mode deny\\|caller`",
    default:
      "Recorded permission mode for follow-ups, otherwise the configured permission mode or `deny`",
    doc: "Choose who answers ACP permission requests for the new run. Also available on `sessions resume` and `sessions continue`.",
  },
  {
    flags: ["accept-edits", "no-accept-edits"],
    option: "`--accept-edits` or `--no-accept-edits`",
    default:
      "Recorded request on resume, otherwise the configured or adapter session mode",
    doc: "Require the adapter to confirm the corresponding session mode before sending the prompt. See [Permissions](permissions.md). Running sessions reject both flags.",
  },
  {
    flags: ["no-allow"],
    option: "`--no-allow`",
    default: "Omitted",
    doc: "Clear configured or inherited allowances. Conflicts with `--allow`. Running sessions reject this flag.",
  },
  {
    flags: ["detach"],
    option: "`--detach`",
    default: "Off",
    doc: "Return a JSON registration receipt and continue the dispatch in a local background worker.",
  },
  {
    flags: ["request-id"],
    option: "`--request-id NAME`",
    default: "Unset",
    doc: "Give this dispatch a caller-chosen handle in its dispatcher scope. Choose a new name for each job.",
  },
  {
    flags: ["output"],
    option: "`--output FORMAT`",
    default: "Configured output or `text`",
    doc: "Stream the assistant’s text, or use `json` for one structured result on completion.",
  },
  {
    flags: ["cwd"],
    option: "`--cwd DIR`",
    default: "Current directory",
    doc: "Working directory for the adapter and the new session. Relative paths start from the current directory.",
  },
  {
    flags: ["model"],
    option: "`--model ID`",
    default: "Configured target model, otherwise the target session default",
    doc: "A model ID advertised by the target adapter.",
  },
  {
    flags: ["effort"],
    option: "`--effort LEVEL`",
    default: "Configured target effort, otherwise the target session default",
    doc: "A value from the adapter’s `thought_level` setting. Taube also recognizes the uncategorized legacy IDs `reasoning_effort` and `effort`.",
  },
  {
    flags: ["dispatcher"],
    option: "`--dispatcher ID`",
    default: "Dispatcher from the environment, when available",
    doc: "Group dispatches and scope request IDs and session lookups.",
  },
  {
    flags: ["session-mode"],
    option: "`--session-mode ID`",
    default: "Configured target `sessionMode`, otherwise the adapter default",
    doc: "Request an advertised session mode, independently of `--permission-mode`. See [Session mode and permission mode](permissions.md#session-mode-and-permission-mode). Choose one of `--session-mode`, `--accept-edits` and `--no-accept-edits`. The deprecated `--mode ID` is still accepted as an alias: it warns on stderr, and a different value next to `--session-mode` fails.",
  },
  {
    flags: ["result-file"],
    option: "`--result-file PATH`",
    default: "Unset",
    doc: "Save the latest turn’s answer to PATH. See [Wait and collect results](parallel-jobs.md#wait-and-collect-results).",
  },
  {
    flags: ["setup"],
    option: "`--setup PROFILE`",
    default: "Off",
    doc: "Run an approved setup profile in each new worktree before launching the adapter.",
  },
  {
    flags: ["worktree"],
    option: "`--worktree [NAME]`",
    default: "Off",
    doc: "Run the new conversation in its own Git worktree. See [Dispatch in a git worktree](#dispatch-in-a-git-worktree).",
  },
  {
    flags: ["host"],
    option: "`--host NAME\\|auto`",
    default: "Local",
    doc: "[**Experimental**](remote-hosts.md#remote-hosts). Run on a configured SSH host. Use `auto` with a positional target to let Taube pick a host.",
  },
  {
    flags: ["host-label", "host-wait-ms"],
    option: "`--host-label LABEL`, `--host-wait-ms MS`",
    default: "No label, `0`",
    doc: "[**Experimental**](remote-hosts.md#remote-hosts). With `--host auto`, require a host label (repeatable) or wait for a free slot.",
  },
  {
    flags: ["repo-local"],
    option: "`--repo-local DIR [--ref REF]`",
    default: "Off",
    doc: "Send a committed snapshot and its history to a named host. Defaults to HEAD.",
  },
  {
    flags: ["repo"],
    option: "`--repo URL --ref REF`",
    default: "Unset",
    doc: "[**Experimental**](remote-hosts.md#remote-hosts). Use only with approval to [publish the run branch](remote-hosts.md#deliver-a-branch), even without new commits. Fetch into a fresh worktree in place of `--cwd` and `--worktree`.",
  },
  {
    flags: ["allow-project-launcher"],
    option: "`--allow-project-launcher`",
    default: "Off",
    doc: "[**Experimental**](remote-hosts.md#remote-hosts). Allow `agents.*.argv` in the fetched `.acpxrc.json` to replace the host adapter command for this `--repo` or `--repo-local` dispatch. Use an isolated account for untrusted repositories.",
  },
  {
    flags: ["caller-harness"],
    option: "`--caller-harness NAME --caller-session-id ID`",
    default: "Automatic detection",
    doc: "Supply the calling harness and its conversation ID together after `caller_required` or `caller_ambiguous`. Also available on `sessions resume` and `sessions continue`.",
  },
  {
    flags: ["installed-only"],
    option: "`--installed-only`",
    default: "Off",
    doc: "Require a local launcher and skip downloads, repairs and background update checks. The text above the table lists what counts as installed.",
  },
  {
    flags: ["session"],
    option: "`--session ID`",
    default: "Unset",
    doc: "Send a follow-up to an existing Taube conversation. Give no target and choose one of `--session` and `--alias`. See [Follow-ups and interrupts](follow-ups.md#send-a-prompt-to-an-existing-conversation).",
  },
  {
    flags: ["alias"],
    option: "`--alias NAME`",
    default: "Unset",
    doc: "Select the latest linked run in this caller conversation and project, or start a new alias when you also give a target. Conflicts with `--request-id` and `--session`.",
  },
  {
    flags: ["queue-timeout-ms"],
    option: "`--queue-timeout-ms MS`",
    default: "Configured `queueTimeoutMs`",
    doc: "Limit the time a queued session waits for a slot. See [Limit concurrent sessions](configuration.md#limit-concurrent-sessions).",
  },
  {
    flags: ["target"],
    option: "`--target SPEC`",
    default: "Unset",
    doc: "Add `TARGET[,model=ID][,effort=LEVEL][,label=NAME]` to a group dispatch. Repeat for each participant and add `--detach`. See [Send the same brief to a group](parallel-jobs.md#send-the-same-brief-to-a-group).",
  },
  {
    flags: ["group"],
    option: "`--group NAME`",
    default: "Generated `g-<8 hex>`",
    doc: "Name the group of a dispatch with several `--target` specifications. The name is unique within its dispatcher.",
  },
  {
    flags: ["shared-cwd"],
    option: "`--shared-cwd`",
    default: "Off",
    doc: "Let write-capable group members share one directory instead of using `--worktree`. Needs several `--target` specifications.",
  },
  {
    flags: ["result-dir"],
    option: "`--result-dir DIR`",
    default: "Unset",
    doc: "Save the answer of each group member in DIR. Needs several `--target` specifications; use `--result-file` for one session.",
  },
  {
    flags: ["worktree-base"],
    option: "`--worktree-base REF`",
    default: "HEAD of the current checkout",
    doc: "Start the `--worktree` at REF. Requires `--worktree`.",
  },
];
