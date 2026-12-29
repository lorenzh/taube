# Architecture

This overview maps the files of `src/` to their concerns, follows the main flows through them and names the constraints a change must keep. `test/architecture.test.ts` fails when a file of `src/` is missing here.

New modules go into folders of `src/` (see [Code structure](code-structure.md)); older modules still sit directly in `src/` and move into folders step by step. `bun run build` bundles the two CLI binaries, the contract and test-ACP exports, and the workflow evaluator and its sibling worker into `dist/`.

## Processes

A dispatch involves up to four kinds of process.

- **The CLI** is the `taube` command that a user or a host plugin starts. It parses arguments and either does the work itself or hands it to a runner.
- **The runner** owns one session. It starts the adapter, speaks ACP with it and writes the session record and the turn journal. A foreground dispatch is its own runner. A detached dispatch forks a runner and exits.
- **The adapter** is the ACP agent of the target, for example the Codex or Claude Code bridge. The runner starts it as a child process and talks to it over stdin and stdout.
- **Other CLI calls** (`sessions send`, `sessions wait`, `sessions permissions` and so on) reach a live runner through files in the Taube home and through loopback sockets that the runner opens.

No daemon exists. All shared state is in the [Taube home](#taube-home).

## Modules by concern

### Shared building blocks

| File | Owns |
| --- | --- |
| `shared/errors.ts` | `errorMessage`, the message of a caught value: `Error.message`, the string `message` of a plain object, or the value as a string. |
| `shared/record.ts` | `isRecord`, the guard for a plain object that is not an array. |
| `shared/exit-codes.ts` | `exitCodes`, the process exit codes of the CLI keyed by the cause that sets them. `direct-acp.ts`, `sessions.ts`, `session-cli.ts` and `workflow-cli.ts` use it, and the table in the CLI guide names each cause. |
| `shared/host-fix.ts` | Renders a host fix as text: `fixCommand` quotes its argv, `fixHint` adds the parenthesized run hint and `fixSuffix` appends whichever form a failure carries. `commands/hosts-cli.ts`, `remote-cli.ts` and `placement.ts` use it so that every surface names the same command. |

### Command line

New command modules go into `commands/` (see [Code structure](code-structure.md)).

| File | Owns |
| --- | --- |
| `cli.ts` | Entry point. Help texts, the command table, the early flags `--version` and `--print-home`, the internal worker entries, argument parsing for `dispatch` and routing to the other modules. |
| `commands/parse-args.ts` | Checks canonical argument tokens against the command schema. A second occurrence of a single-value string option fails before execution. |
| `commands/forwarded-options.ts` | Shares dispatch and surfaces option definitions between the local CLI and remote preflight. |
| `commands/session-options.ts` | Defines the option schema for each sessions subcommand, including which selectors can repeat. |
| `commands/dispatch-options.ts` | Data only: the help line of every flag and the rows of the dispatch option table in the CLI guide. `cli.ts` renders its help from it, and `bun run docs:generate` writes the table from it. It imports no other module. |
| `session-cli.ts` | The `sessions` subcommands: list, watch, wait, turns, send, compact, stop, resume, continue, permissions, permission and prune. Also `runDispatch` and `dispatchToSession`, which decide between a foreground run, a detached run, a queued follow-up and a resume. |
| `commands/session-questions.ts` | Lists and answers questions and retrieves session attachments. |
| `config-cli.ts` | The `config` command. |
| `remote-cli.ts` | Routes remote operations and handles caller-side dispatch preflight. |
| `commands/remote-options.ts` | Checks original tokens against the destination and transport schemas before stripping caller-only arguments or requesting a connection. |
| `commands/remote-admission.ts` | Reads the generation-bound options of a remote command and reports admission refusals. |
| `commands/remote-relay.ts` | Frames session attachments for the receiver and rejects flag combinations it cannot serve. |
| `commands/repositories-cli.ts` | Routes explicit repository inventory requests locally or to a named receiver. |
| `commands/hosts-cli.ts` | Renders active and passive host inventory and diagnostics, and handles `host-info`, connect and disconnect. |
| `worktree-args.ts` | Rewrites a bare `--worktree` flag so that `parseArgs` accepts it. |
| `prompt.ts` | Reads the prompt from `--prompt`, `--prompt-file` or stdin. |
| `home.ts` | Resolves the Taube home and builds the environment for child processes. |

### Workflows

#### Where do I change it?

- **Which definitions `taube workflow list` and `taube workflow show` find:** `cli.ts` routes to `workflow-cli.ts`, which delegates to `commands/workflow-inspect.ts`. Discovery and loading belong to `workflow/definitions.ts`; text and JSON rendering belong to the command.
- **What `taube workflow watch` reports:** `workflow-cli.ts` delegates to `workflow-watch.ts`. The watch reads the run journal and uses `RunProjection` in `workflow-projection.ts` to build the live summary it streams.
- **What `taube workflow wait` returns:** `workflow-cli.ts` reads the terminal result through `workflow-result.ts`. The result uses `run_finished` for the terminal status and any `run_output` from the same epoch for the workflow output. The engine can be `completed` while the workflow's output says `needs_decision` (see [#359](https://github.com/lorenzh/taube/issues/359)). Use the terminal result for business output, not the live summary.

#### Definitions and validation

| File | Owns |
| --- | --- |
| `commands/workflow-inspect.ts` | Render definition lists and details in text or JSON. |
| `workflow/definitions.ts` | Discover project and personal definitions, enforce containment and load metadata. |
| `workflow/selections.ts` | Inspect step fields and resolve typed settings from overrides or a saved snapshot. |
| `workflow/modes.ts` | Compute effective prompt permissions and carry checked launcher identities into dispatch. |
| `workflow/targets.ts` | Check effective launcher eligibility and restrict dynamic children to outer targets. |
| `workflow-schema.ts` | Extract and check structured replies and construct schema stubs. |
| `workflow-validate.ts` | Walk workflow scopes and compute the dispatch bound before target resolution. |
| `workflow-format.ts` | Check workflow structure against the shipped v1 schema. |
| `workflow-json.ts`, `workflow-input.ts` | Reject duplicate JSON keys and check declared and supplied inputs. |
| `workflow-expression.ts`, `workflow-template.ts` | Compile JSONata and collect lexical reads from expressions and prompt placeholders. |

#### Execution and persistence

| File | Owns |
| --- | --- |
| `workflow/preparation.ts` | Private dispatch acknowledgement for an established ACP conversation. |
| `workflow-detach.ts` | Start an independent workflow owner and collect its registration receipt. |
| `workflow-run.ts`, `workflow-dispatch.ts`, `workflow-lifecycle.ts` | Schedule workflow steps and dispatch local conversation turns. |
| `workflow-replay.ts` | Restore workflow checkpoints and reconcile failed attempts before continuation. |
| `workflow-stubs.ts` | Resolve stub replies against checked step definitions and execution paths. |
| `workflow-evaluator.ts`, `workflow-worker.ts`, `workflow-value.ts` | Serialize evaluations per run, enforce worker deadlines and check JSON result boundaries. |
| `workflow-journal.ts`, `workflow-store.ts` | Persist workflow events and manage run state and continuation. |
| `workflow-trees.ts`, `workflow-claims.ts`, `workflow-prune.ts` | Manage owned run checkouts, spread placement, worktree claims and pruning. |

#### Commands, observation and results

| File | Owns |
| --- | --- |
| `workflow-cli.ts` | Route workflow subcommands, parse their arguments, and print results. |
| `workflow-watch.ts`, `workflow-projection.ts`, `workflow-nodes.ts`, `workflow-public-event.ts` | Stream scoped summaries, step trees and public journal metadata. |
| `workflow-result.ts` | Derive the terminal result from the journal, publish it for that epoch, and recover it for readers. |
| `workflow-commands.ts` | Read run details and implement stop. |
| `workflow-decisions.ts` | Delivers explicit terminal decisions to the initiating caller and records one acknowledgement per run, epoch and event. |
| `workflow-permissions.ts` | Authorize the initiating caller and list pending requests across a run’s step sessions. |

### Configuration and caller identity

| File | Owns |
| --- | --- |
| `dispatch-defaults.ts` | Reads and validates `config.json`. Merges built-in defaults, configured defaults and command-line settings into the effective dispatch options. |
| `caller.ts` | Detects the calling host and its conversation from the environment and from the caller flags. |
| `permission.ts` | Permission mode, `--allow` allowances and the failure codes of a dispatch. |
| `tool-limits.ts` | Limits for tool call IDs and for the number of tools tracked per scope. |

### Targets, registry and installation

| File | Owns |
| --- | --- |
| `targets/availability.ts` | Maps launcher sources to availability and reads protocol 1 adapter evidence. |
| `targets.ts` | Finds a target by name or alias and builds the `surfaces` listing. |
| `registry.ts` | Fetches, validates and caches the ACP registry index. Picks the distribution for the current platform. |
| `registry-snapshot.ts`, `registry-snapshot.json` | The bundled registry index for offline use. `bun run registry:snapshot` refreshes the JSON. |
| `registry-overlay.ts`, `registry-overlay.json` | Taube's own additions to registry entries and the user overlay in `registry.json` (`registry add` and `registry remove`). |
| `npm-bins.ts`, `npm-bins.json` | Bin maps of the pinned npm packages, bundled and cached. |
| `path-adapter.ts` | Detects adapters and their prerequisites on `PATH` without running them. |
| `installed-target.ts` | Resolves installed-only eligibility and verifies recorded launchers using local files. |
| `adapter-mode.ts` | Maps explicit edit permissions for trusted adapter launchers. |
| `adapter.ts` | Resolves the launcher of a target: configured `argv`, the worktree's `.acpxrc.json`, an active install, `PATH` or a registry distribution. |
| `install.ts` | `taube install`: downloads and verifies binaries, installs npm packages into private directories and records the active installation. |
| `adapter-update.ts` | Background update check for installed adapters and the update hint of a foreground dispatch. |
| `auth-check.ts` | `taube auth`: probes an adapter for its authentication state. |
| `auth-state.ts` | The cached result of that probe. |
| `model-discovery.ts` | `surfaces --models`: opens an ACP session without a prompt and reads the advertised models and modes. |

### Dispatch and ACP

| File | Owns |
| --- | --- |
| `dispatch-error.ts` | Carries a classified dispatch failure alongside its diagnostic. |
| `dispatch/test-mcp.ts` | Runs the scripted adapter’s stateless discovery and list requests. |
| `remote/attachment-download.ts` | Verifies remote attachment bytes before publishing the local copy. |
| `dispatch/stateless-mcp.ts` | Validates and stamps MCP 2026-07-28 requests and results for caller tools. |
| `dispatch/caller-profile.ts` | Matches per-tool caller qualification evidence to an explicitly enabled installed profile. |
| `dispatch/question-context.ts` | Collects a bounded diff summary for a caller question. |
| `dispatch/brief-admission.ts` | Bounds the complete serialized brief tool result before profile registration. |
| `dispatch/caller-progress.ts` | Coalesces caller progress and flushes the last update on shutdown. |
| `dispatch/caller-mcp.ts` | Registers and serves the caller tools over MCP on the ACP connection. |
| `dispatch/mcp-servers.ts` | Validates external MCP registrations and transport support before opening a session. |
| `dispatch/caller-tools.ts` | Owns open questions, answer delivery and coalesced progress updates. |
| `direct-acp.ts` | The runner. `runDirectAcp` registers the session, waits for a slot, starts the adapter, runs turns, answers permission requests, accepts follow-ups and interrupts, and finishes the record. |
| `direct-session.ts` | The `DirectOptions` type of a dispatch and the ACP client steps before the first prompt: initialize, open or load a session, set model, effort and mode and verify them. |
| `acp-process.ts` | Starts and stops the adapter process and keeps the tail of its stderr. |
| `commands/release-route-cli.ts` | Request receiver evidence before releasing a caller-side route. |
| `dispatch/route-release.ts` | Persist receiver-side fences for released route generations. |
| `worktrees/repository-owner.ts` | Bind managed caches to receiver generations and persist preparation, transfer and delivery claims. |
| `worktrees/repository-registration.ts` | Create managed checkouts and roll back unchanged worktrees on failed registration. |
| `worktrees/repository-git.ts` | Enforce transfer limits, credential handling and Git configuration checks for managed caches. |
| `remote/setup-profile.ts` | Check receiver setup support before forwarding a dispatch. |
| `worktrees/setup.ts` | Resolve and run receiver-approved worktree setup profiles after queue admission. |
| `worktrees/recover-checkout.ts` | Verify a winning checkout or create it from its recorded Git store after an interruption. |
| `config/receiver-home.ts` | Durable receiver-home identity, bootstrap history and verification. |
| `remote/replay-route.ts` | Caller-side replay routes and receiver negotiation. |
| `remote/replay-inventory.ts` | Replay capability and registration state for host-info. |
| `remote/host-diagnostic.ts` | One line of guidance per host failure code. |
| `remote/placement-policy.ts` | Filters automatic placement candidates by labels and explicit connection authority before probing. |
| `remote/replay-select.ts` | Host selection, reservation and confirmation for a replayable dispatch. |
| `dispatch/request-receipt.ts` | Fingerprint explicit detached requests and look up their registration receipts in the dispatcher scope. |
| `detach.ts` | Detached dispatch: forks the runner, exchanges the registration over IPC and prints the receipt. Also group dispatch with several targets. |
| `groups.ts` | Plans and registers the members of a dispatch group and loads a group for the session commands. |
| `interrupt.ts` | The runner's interrupt state: one reserved interrupt at a time, its timeout and its journal entry. |
| `early-buffer.ts` | Holds ACP events that arrive before the session is established. |
| `final-response.ts` | Picks the final agent message of a turn from the message chunks. |
| `reported-model.ts` | Collects the model IDs that an adapter reports in usage updates. |
| `tool-scope.ts` | Decides which tool call updates a scope keeps and which it counts as omitted. |
| `result-file.ts` | Writes the result of a turn to `--result-file`. |

### Session store

| File | Owns |
| --- | --- |
| `sessions.ts` | The session record: its type, its file name, `startSession` with the owner lease and heartbeat, status updates, orphan detection and `listSessions`. |
| `sessions/brief-store.ts` | Stores the immutable opening brief for the caller tool and session retention. |
| `sessions/activity.ts` | Coalesces activity-only record writes and continuous watch updates for each run. |
| `sessions/context-window.ts` | Validates ACP context usage and cumulative cost, and compares context windows for storage and watch events. |
| `sessions/correlated-reply.ts` | Selects the terminal reply in an attempt’s correlated answer chain. |
| `sessions/question-pool.ts` | Reserves a per-home question slot until settlement or process exit. |
| `sessions/question-recovery.ts` | Commits closure of a pending question after a confirmed terminal session record. |
| `sessions/answer-submission.ts` | Stages answer attachments outside the control channel and verifies their caller, question and digest. |
| `sessions/submission-store.ts` | Pins staged attachment directories for writes and cleanup. |
| `sessions/answer-header.ts` | Authenticates the declared answer frame length before payload admission. |
| `sessions/question.ts` | Validates questions, answers, progress and question deadlines. |
| `sessions/attachment-frames.ts` | Encodes and verifies bounded binary SSH submission frames. |
| `sessions/attachments.ts` | Checks source files, stores attachments by content hash and prepares ACP content. |
| `sessions/wait-turn.ts` | Reads the result of one specific turn, including cancelled turns. |
| `session-lease.ts` | File locks. `withFileLock` takes a SQLite lock on a file; `withSessionLock` uses it for one session. |
| `sqlite.ts` | Loads `node:sqlite` once and hides its experimental warning. |
| `linux-boot.ts` | A host ID and boot history on Linux, used to tell whether a recorded runner can still be alive. |
| `session-queue.ts` | Session limits from `config.json`, slots and queue tickets. |
| `session-resume.ts` | The lock that allows one resume per native ACP session. |
| `sessions-prune.ts` | `sessions prune`: removes expired records and everything that belongs to them. |

### Turns and observation

| File | Owns |
| --- | --- |
| `turn-events.ts` | The event types of a turn: text, tool, selection and permission. |
| `turn-journal.ts` | Writes the turn journal of a runner. |
| `turn-history.ts` | Reads turn journals for `sessions turns`, for results and for permission lookups. |
| `session-watch.ts` | `sessions watch`: turns changes of session records and worktree change samples into an event stream. |
| `contract.ts` | The wire types of `sessions watch` and `sessions turns`, published as `@losoft/taube/contract`. It imports no other module. |
| `sessions-wait.ts` | `sessions wait` for sessions, groups and one exact turn. |
| `wait-conversation.ts` | Links runs that continue the same native session, so that a wait follows the latest one. |

### Channels to a live runner

| File | Owns |
| --- | --- |
| `session-channel.ts` | The session channel. The runner listens on a loopback TCP port; `sendSessionMessage`, `compactSession`, `stopSession` and `interruptSession` are the client side. |
| `permission-channel.ts` | The permission channel for caller mode. The runner listens on a loopback UDP port; `permissionCommand` is the client side. |
| `caller-permissions.ts` | The broker of pending permission requests in the runner (`CallerPermissions`) and the presentation of a request to the caller. |

### Worktrees

| File | Owns |
| --- | --- |
| `commands/repository-check.ts` | Checks one receiver’s access to a Git ref without starting an adapter. |
| `worktrees/repository-preflight.ts` | Classifies fetch failures and checks a push with Git’s dry run. |
| `worktrees/repository-inventory.ts` | Reads lightweight summaries, joins registrations to session records and publishes explicit measurements. |
| `worktrees/repository-evidence.ts` | Checks result and branch tips against recorded delivery in one generation. |
| `worktrees/repository-prune.ts` | Recheck receiver ownership, holds, registrations and delivery under the cache lock before retirement. |
| `worktrees/repository-scan.ts` | Walks managed files within a deadline and counts hard links once. |
| `worktrees/bundle.ts` | Select commits and stream and verify Git bundles. |
| `worktrees/local-transfer.ts` | Import local commits and hand claims to registration. |
| `remote/bundle-relay.ts` | Exchange bundles through the configured SSH launcher. |
| `commands/local-source.ts` | Validate local sources and check receiver registration before upload. |
| `commands/local-transfer-cli.ts` | Scope receiver-side uploads, downloads and acknowledgements. |
| `commands/fetch-cli.ts` | Publish verified results to caller-local refs. |
| `worktrees/delivery.ts` | Pins per-session results and records push and fetch acknowledgements. |
| `dispatch/test-git.ts` | Exercises committing, detaching and uncommitted changes in the scripted test adapter. |
| `worktree.ts` | Plans and creates a Git worktree for a dispatch, locks it and counts its changes. |
| `worktree-prune.ts` | Decides whether a worktree is still in use and removes it during prune. |

### Remote hosts

| File | Owns |
| --- | --- |
| `remote/qualification-policy.ts` | Records the exact evidenced runtime tuple and the reviewed release gate. |
| `remote/admission.ts` | Generation token, admission request and classified failure contract. |
| `remote/mux-reply.ts` | Validates the admitted full-reply form on both ends. |
| `commands/mux-reply-cli.ts` | Routes an admitted full reply and prints its delivery receipt. |
| `remote/mux.ts` | Starts the detached master driver and runs guarded probes and streaming relays. |
| `remote/mux-receiver.ts` | Owns operation-scoped receiver input and cancellation over SSH channel EOF. |
| `remote/mux-driver.d.ts` | Declares the embedded Python driver import. |
| `remote/mux-driver-asset.ts` | Embeds the Python driver parts in the Bun bundle and joins them in order. |
| `remote/mux-driver.py` | Verifies Linux peer identity on the command socket and runs generation-bound requests. |
| `remote/mux-launch.py` | Starts, approves and supervises a detached master, and holds the driver entry point. |
| `remote/ssh-errors.ts` | Shares typed SSH failures and channel refusal guidance between transports. |
| `commands/key-setup.ts` | Requests separate consent for SSH agent retention and public key installation. |
| `remote/key-copy.ts` | Inspects one public key, delegates installation to ssh-copy-id and verifies fresh public-key authentication. |
| `remote/key-agent.ts` | Checks the effective SSH agent and verifies an authenticated identity after consent. |
| `remote/connection.ts` | Opens and closes explicit SSH masters. |
| `remote/relay-output.ts` | Streams receiver output and tags structured receipts with the host. |
| `remote/tty.ts` | Resolves the terminal for interactive connect prompts. |
| `remote/control.ts` | Read-only SSH control inspection and explicit approval records. |
| `remote/auth.ts` | Runs explicit adapter login checks over the verified SSH route and validates the returned observations. |
| `ssh.ts` | Prepares SSH transports and runs remote probes and relays. |
| `remote/environment-probe.ts` | Frames POSIX login environment discovery and candidate verification. |
| `remote/host-check.ts` | Validates, publishes and revalidates remote launch environments. |
| `remote/host-setup.ts` | Binds explicit setup consent to a destination transaction and revalidates the resulting launch plan. |
| `remote/setup-transaction.ts` | Serializes, stages, verifies and publishes an exact-version remote npm installation. |
| `remote/host-info-reader.ts` | Reads compatible receiver protocol replies. |
| `remote/inspection.ts` | Establishes the shipped receiver's read-only inspection identity. |
| `remote/launch-state.ts` | Stores private launch plans and orders check publication. |
| `remote/mux-probe.ts` | Runs bounded discovery and separately framed setup operations with EOF cancellation on admitted mux channels. |
| `remote/probe-route.ts` | Routes probes through batch SSH or proven master admission. |
| `remote/ssh-probe.ts` | Runs bounded SSH subprocesses for remote probes. |
| `remote/surfaces.ts` | Lists configured hosts separately from local targets, using the placement approval policy. |
| `host-status.ts` | The status of a host: slots, adapters, repositories and disk. `host-info` and the internal read-only entry `_inspect-host-v1` print it for the local machine; `describe` reads it from a remote host. |
| `placement.ts` | `--host auto`: chooses a host and holds a reservation for it. |
| `remote-results.ts` | Receives the result that a remote run relays and writes the local result file. |

### Synthetic adapter

| File | Owns |
| --- | --- |
| `test-acp.ts` | `createTestAgent`: an ACP agent that replays a scenario. It is a public export for tests of Taube and of its consumers. |
| `taube-test-acp.ts` | The `taube-test-acp` bin. It connects that agent to stdin and stdout. |

## Flows

### Foreground dispatch

1. `cli.ts` `main` checks for remote flags, runs the early entries and looks the command up in its table. `dispatchCommand` finds the target (`targets.ts`), parses the arguments, computes the effective defaults (`dispatch-defaults.ts`) and resolves the caller (`caller.ts`).
2. `routeDispatch` builds the `DirectOptions` and calls `runDispatch` in `session-cli.ts`. Without `--detach` this imports `direct-acp.ts` and calls `runDirectAcp` in the same process.
3. `runDirectAcp` reads the prompt, opens the session channel and plans the worktree if one is requested. It resolves the launcher (`adapter.ts`) and publishes the session record (`sessions.ts`).
4. If `config.json` sets a session limit, the run takes a queue ticket and waits for a slot (`session-queue.ts`). The record has the status `queued` until then and `running` afterwards.
5. The runner opens the turn journal (`turn-journal.ts`), starts the adapter (`acp-process.ts`), opens an ACP session and applies model, effort and mode (`direct-session.ts`).
6. It sends `session/prompt`. Session updates become journal entries, and a foreground run prints the text. When the turn ends, the runner takes the next queued follow-up or finishes.
7. `finish` closes the journal, writes the result file, publishes the terminal status (`completed`, `failed` or `interrupted`) and releases the slot. The exit status of the CLI is the outcome's exit code.

A new dispatch always opens a fresh ACP session.

### Detached dispatch

1. With `--detach`, `runDispatch` calls `dispatchDetached` in `detach.ts`.
2. It reads the prompt and forks the CLI entry as a detached child with the argument `_dispatch-worker` and an IPC channel. It sends the target and the options over IPC.
3. In the child, `runEarly` in `cli.ts` sees `_dispatch-worker` and calls `runDetachedWorker`, which calls `runDirectAcp` with a registration callback.
4. The runner registers the session as in a foreground dispatch. When the record, the queue position and the journal exist, it sends the session ID, the worktree and the queue position to the parent.
5. The parent prints the JSON receipt with `status: "registered"`. For an explicit request ID, the runner saves the receipt in a private registration associated with the session and continues even if the parent disconnects. Other detached runs wait for the parent's `start` acknowledgement.

Explicit request IDs serialize registration in the receiver's dispatcher scope. The session record claims the ID before worktree creation and adapter launch. A matching retry reads the saved receipt and leaves execution to the original worker.

A group dispatch (`--target` several times) follows the same steps once per member. `groups.ts` claims the group first, and all members register before the parent prints one receipt.

### Follow-up to a running session

1. `dispatch --session ID` and `dispatch --alias NAME` reach `dispatchToSession` in `session-cli.ts`. It finds the latest run of the conversation among the session records.
2. If that run is active, `sendSessionMessage` in `session-channel.ts` reads the runner's descriptor from `channels/`, connects to its loopback port and sends the encrypted prompt. `sessions send` calls `sendSessionMessage` directly and only accepts a running session.
3. In the runner, `acceptFollowUp` puts the message into its `FollowUpQueue` and writes a `queued` entry to the journal. The queue holds at most 16 messages. The caller receives `status: "queued"` and a message ID.
4. When the current turn ends, the runner sends the next queued message as a new `session/prompt` on the same ACP session.
5. If the run has already ended, a `dispatch` follow-up becomes a resume: `runResumedSession` starts a new run with a new session record that points to its source in `resumedFromSessionId`. The runner takes the resume lock (`session-resume.ts`) and loads the native session with `session/load` or `session/resume`.

`sessions stop`, `sessions compact` and `sessions send --interrupt` use the same channel. An interrupt cancels the running turn and continues the run with the interrupt's message (`interrupt.ts`).

### Permission request

The adapter asks with the ACP request `session/request_permission`. `onPermissionRequest` in `direct-acp.ts` answers it in this order.

1. If an `--allow` allowance matches the tool call and the adapter offers an `allow_once` option, the runner selects that option (`permission.ts`).
2. In permission mode `deny`, the default, the runner cancels every other request. The run fails with `permission_required`.
3. In permission mode `caller`, the runner hands the request to `CallerPermissions`, sets `permissionPending` in the session record and writes a permission event with its expiry to the journal. A request waits 60 seconds by default.
4. The caller lists pending requests and answers one with `taube sessions permissions`. `permissionCommand` in `permission-channel.ts` reads the descriptor from `permissions/` and sends the sealed command to the runner's UDP port. The descriptor name depends on the session, the caller and the dispatcher, so another conversation cannot answer.
5. The runner returns the selected option to the adapter and records the decision in the journal.

### Dispatch to a remote host

1. `main` in `cli.ts` sees `--host`, `--repo` or `--ref` on `dispatch`, `surfaces` or `sessions` and calls `remoteCommand` in `remote-cli.ts`.
2. `--host local` without a repository runs the command locally. Otherwise `remote-cli.ts` reads the hosts from `config.json` and refuses permission mode `caller`, which cannot cross SSH.
3. With `--host auto`, `place` in `placement.ts` reads the status of each host (`host-status.ts`), picks one with a free slot and an authenticated adapter and records a reservation in `placement.json`.
4. `prepareRelay` in `ssh.ts` prepares the transport and prompt file before handing off to `taube` on the host. The environment variable `TAUBE_REMOTE_REQUEST` carries the resolved defaults, the repository and the reservation.
5. On the host, `cli.ts` reads `TAUBE_REMOTE_REQUEST` and dispatches as usual. For `--repo`, `planRemoteWorktree` in `worktree.ts` fetches the ref into a bare repository under `repositories/` and creates a worktree with the branch `taube/run-ID`. After a completed run the runner pushes that branch to `origin`.
6. The local process copies the remote output. `remote-results.ts` turns a relayed result into the local result file.

The session record, the journal and the worktree of a remote run live in the Taube home of the remote host.

## Taube home

`home.ts` resolves the home: `LOSOFT_TAUBE_HOME` if set, otherwise `~/.taube`. `taube --print-home` prints it. The home holds these entries.

| Path | Content | Module |
| --- | --- | --- |
| `config.json` | Defaults, hosts and session limits. | `dispatch-defaults.ts` |
| `workflows/` | Personal definition files and private run journals in separate `wf-<uuid>/` directories. | `workflow/definitions.ts`, `workflow-journal.ts` |
| `sessions/` | One JSON file per run: the session record with its owner. The name is `ID.json`, or `request-HASH.json` for a run with a request ID or alias. | `sessions.ts` |
| `receiver-identity/` | Private intent, identity and completed bootstrap history. | `config/receiver-home.ts` |
| `request-registrations/` | Private fingerprints, immutable receipts and start authorization associated with session records. | `dispatch/request-receipt.ts` |
| `request-routes/` | Caller-side receiver bindings retained independently of placement slots. | `remote/replay-route.ts` |
| `request-locks/` | Bounded set of SQLite lock files for detached request registration. Receipts stay in `request-registrations/`. | `dispatch/request-receipt.ts` |
| `leases/` | Per run a lease file that the runner touches every 15 seconds, and its lock file. | `sessions.ts`, `session-lease.ts` |
| `attachments/ID/` | Stores question and answer attachments under their SHA-256 IDs. | `sessions/attachments.ts` |
| `submissions/ID/` | Stages private answer manifests and binary payloads until the broker reads them. | `sessions/answer-submission.ts` |
| `turns/` | `ID.ndjson`, the turn journal of a run. | `turn-journal.ts` |
| `worktree-changes/` | `ID.ndjson`, the change samples of a run's worktree. | `sessions.ts` |
| `channels/` | `ID.json`, the descriptor of a live session channel. | `session-channel.ts` |
| `permissions/` | The descriptors of live permission channels. | `permission-channel.ts` |
| `groups/` | The claims of dispatch groups. | `groups.ts` |
| `slots/local/`, `queue/local/` | Held slots and queue tickets. | `session-queue.ts` |
| `resume-locks/`, `worktree-locks/`, `adapter-locks/` | Lock files. | `session-resume.ts`, `worktree.ts`, `install.ts` |
| `repositories/` | Bare repositories and worktrees of `--repo` dispatches. | `worktree.ts` |
| `repository-sizes.json` | Explicit size estimates tied to each cache directory and generation. | `worktrees/repository-inventory.ts` |
| `adapters/` | Private adapter installations with `active.json` and `update.json`. | `install.ts`, `adapter-update.ts` |
| `auth/` | Cached authentication checks per target. | `auth-state.ts` |
| `registry-v1.json`, `registry.json`, `cache/npm-bins.json` | The cached registry index, the user overlay and the cached npm bin maps. | `registry.ts`, `registry-overlay.ts`, `npm-bins.ts` |
| `ssh/` | Control sockets of remote hosts. | `ssh.ts` |
| `hosts/` | `NAME.json`, the private launch plan of a checked host with its `NAME.json.scope` binding and lock. | `remote/launch-state.ts` |
| `placement.json`, `host-status.json` | Reservations of `--host auto` and cached host status. | `placement.ts`, `host-status.ts` |

A worktree of a local dispatch is not in the home. `worktree.ts` creates it under `.worktrees/` in the repository root.

### Session records

A record stores the status (`queued`, `running`, `completed`, `failed` or `interrupted`), the target, the working directory, the dispatcher and caller, the selection of model and effort, the worktree and the ACP session ID. Every update replaces the file by a rename (`publishJson`), so a reader never sees a partial record. A runner that lost its lease stops writing. `sessions.ts` derives the state of a record whose runner died from the lease, the process and the boot history.

### Turn journals

The journal is an append-only NDJSON file that only the runner of the session writes. Its entries are `start` and `end` of a turn, `text`, tool and permission events, `omitted` counts and the `queued`, `sending` and `discarded` states of follow-up messages. `sessions turns`, `sessions wait --include-result` and result files read the journal through `turn-history.ts`.

### Worktree change samples

For a run with a worktree, the runner appends a sample to `worktree-changes/ID.ndjson` after a turn and at the end of the run. A sample has a sequence number, the turn, the status, a timestamp and the counts from `changes` in `worktree.ts`, such as commits, files, added and removed lines. The session record keeps the latest counts. `session-watch.ts` reads the samples for `sessions watch`.

## Constraints

- **Startup paths.** `--version`, `--print-home`, help and `sessions list`, `watch` and `wait` must not load the ACP SDK, Zod, installation or model discovery. `cli.ts` loads command handlers dynamically and keeps the shared argument parser and option definitions lightweight. Only `direct-acp.ts`, `direct-session.ts`, `auth-check.ts`, `model-discovery.ts`, `test-acp.ts` and `taube-test-acp.ts` import the SDK at run time. Other modules import them with `import type` or dynamically. `test/startup.test.ts` walks the static imports of the built bin and fails when they reach the SDK or Zod. Measure a startup change as described in the [development guide](README.md#measuring-cli-startup).
- **Node only.** The published bin runs under Node. `src/` does not use Bun APIs.
- **One writer per session.** Only the runner that holds the lease writes the session record, the journal and the change samples. Other processes send a request through a channel.
- **Public contracts.** Other tools read the output of `sessions watch` and `sessions turns`, and the CLI reads records that an older version wrote. `contract.ts` holds the types of both streams and is published as `@losoft/taube/contract`; the producers are typed against it, and `test/contract.test.ts` checks real output against it. The [release checklist](releasing.md#release-checklist) requires a check of downstream consumers when a public contract changes.
- **Private files.** Session data, channel descriptors and journals contain prompts and keys. Their directories have mode `0o700` and their files `0o600`. The channels check this before use.
- **Loopback only.** The channels listen on `127.0.0.1` and encrypt every message with a key from the descriptor file.
- **ACP.** Dispatch uses the pinned ACP SDK. A new dispatch opens a fresh session. A follow-up to a running session queues a turn on its existing runner.

[Development guide](README.md) · [Releasing](releasing.md) · [Taube README](../../README.md)
