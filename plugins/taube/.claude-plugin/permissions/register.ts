// Claude Code injects its mods API into these handlers.
import type { EngineInterface, Register } from "claude-code";

const pane = "taube-acp-permission";
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const token = /^[a-zA-Z0-9][a-zA-Z0-9.:_-]{0,95}$/;
const labels: Record<string, string> = {
  allow_once: "Allow once",
  allow_always: "Allow always",
  reject_once: "Reject once",
  reject_always: "Reject always",
};
const kinds = Object.keys(labels);
const unsupportedReportFinished =
  /^Exit code 1\r?\ntaube: Unknown option '--report-finished'(?:\. To specify a positional argument starting with a '-', place it at the end of the command after '--', as in '-- "--report-finished"'?)?$/;

type Option = { optionId: string; kind: string };
type Action =
  | {
      command: string;
      cwd: string;
      title?: string;
      description?: string;
      truncated?: true;
    }
  | { paths: string[]; pathsOmitted?: true };
type Request = {
  requestId: string;
  toolKind: string;
  description: string;
  options: Option[];
  action?: Action;
};

function readOutput(response: {
  result?: unknown;
  deny?: string;
  isError?: boolean;
}) {
  const result = response.result;
  if (
    response.deny !== undefined ||
    response.isError ||
    !result ||
    typeof result !== "object" ||
    !("stdout" in result) ||
    typeof result.stdout !== "string"
  )
    throw new Error("Bash did not return a result.");
  return JSON.parse(result.stdout);
}

function validRequest(request: Request) {
  return (
    request &&
    typeof request.requestId === "string" &&
    uuid.test(request.requestId) &&
    typeof request.toolKind === "string" &&
    typeof request.description === "string" &&
    !!request.description.trim() &&
    Array.isArray(request.options) &&
    request.options.length > 0 &&
    request.options.every(
      (option) =>
        option &&
        typeof option.optionId === "string" &&
        token.test(option.optionId) &&
        kinds.includes(option.kind),
    ) &&
    new Set(request.options.map((option) => option.optionId)).size ===
      request.options.length
  );
}

type Review = {
  session: string;
  caller: string;
  scope: string;
  request: Request;
};

// A dry Bash check never runs classic hooks. A matching settings hook could
// deny or rewrite the command. Its decision cannot be transferred to the child.
function mightGateBash(groups: unknown) {
  if (groups === undefined) return false;
  if (!Array.isArray(groups)) return true;
  return groups.some((group) => {
    const matcher = group?.matcher;
    if (!matcher || matcher === "*" || typeof matcher !== "string") return true;
    if (/^[A-Za-z0-9_,| -]+$/.test(matcher))
      return matcher.split(/[,|]/).some((name) => name.trim() === "Bash");
    return new RegExp(matcher).test("Bash");
  });
}

async function policy($: EngineInterface, request: Request) {
  const action = request.action;
  if (
    !action ||
    request.toolKind !== "execute" ||
    !("command" in action) ||
    action.truncated ||
    typeof action.command !== "string" ||
    !action.command ||
    action.cwd !== (await $.session.cwd())
  )
    return "deny";
  const { value: mode } = await $.state.get({ plugin: "engine", key: "mode" });
  if (!["default", "acceptEdits", "auto"].includes(mode ?? "")) return "deny";
  const hooks = await $.settings.read({ key: "hooks" });
  if (
    hooks !== undefined &&
    (!hooks ||
      typeof hooks !== "object" ||
      ("PreToolUse" in hooks && mightGateBash(hooks.PreToolUse)) ||
      ("PermissionRequest" in hooks && mightGateBash(hooks.PermissionRequest)))
  )
    return "deny";
  const check = await $.tool.check({
    tool: "Bash",
    input: { command: action.command },
  });
  if (check.decision === "deny" || check.ceiling === "deny") return "deny";
  if (check.decision === "ask" || check.ceiling === "ask") return "ask";
  if (check.decision !== "allow") return "deny";
  return mode === "auto" ? "allow" : "ask";
}

function displayOnly(request: Request) {
  const action = request.action;
  return !(
    request.toolKind === "execute" &&
    action &&
    "command" in action &&
    typeof action.command === "string" &&
    action.command &&
    typeof action.cwd === "string" &&
    !action.truncated
  );
}

function rejection(request: Request) {
  return request.options.find((option) => option.kind === "reject_once");
}

async function reply($: EngineInterface, review: Review, option?: Option) {
  const { session, scope, request } = review;
  const choice = option ? `--option ${option.optionId}` : "--cancel";
  if ((await $.session.id()) !== review.caller) throw new Error();
  const response = await $.agent.call({
    tool: "Bash",
    input: {
      command: `taube sessions permission ${session} ${request.requestId} ${choice} ${scope}`,
    },
  });
  if (readOutput(response).accepted !== true) throw new Error();
}

type Grant = {
  session: unknown;
  request: unknown;
  option: unknown;
  command: unknown;
  cwd: unknown;
};

function grantKey(grant: Grant) {
  return JSON.stringify([
    grant.session,
    grant.request,
    grant.option,
    grant.command,
    grant.cwd,
  ]);
}

// Only a call reaching the host's post-approval tool.run can mint this
// receipt. Calling the tool from the model cannot itself forward an answer.
const grants = new Map<string, { receipt?: string }>();

async function authorized(
  $: EngineInterface,
  review: Review,
  option: Option,
  automatic: boolean,
) {
  const { request, session } = review;
  const action = request.action;
  if (!action || !("command" in action)) return false;
  const acceptable = (verdict: string) =>
    verdict === "allow" || (!automatic && verdict === "ask");
  if (!acceptable(await policy($, request))) return false;
  const input = {
    session,
    request: request.requestId,
    option: option.optionId,
    command: action.command,
    cwd: action.cwd,
  };
  const key = grantKey(input);
  if (grants.has(key)) return false;
  const active: { receipt?: string } = {};
  grants.set(key, active);
  try {
    const answer = await $.agent.call({
      tool: "mcp__taube__grant_once",
      input,
    });
    return (
      !!active.receipt &&
      answer.deny === undefined &&
      !answer.isError &&
      answer.result === active.receipt &&
      acceptable(await policy($, request))
    );
  } finally {
    grants.delete(key);
  }
}

async function decide(
  $: EngineInterface,
  review: Review,
  option?: Option,
  automatic = false,
) {
  if (
    option?.kind === "allow_once" &&
    !(await authorized($, review, option, automatic).catch(() => false))
  )
    option = rejection(review.request);
  await reply($, review, option);
  return option?.kind === "allow_once"
    ? "One-time grant accepted by Taube."
    : "Taube accepted the refusal.";
}

function requestDetails(request: Request) {
  const action = request.action;
  const details = [request.description];
  if (action && "command" in action && !displayOnly(request)) {
    const shell = `Command: ${action.command}\nDirectory: ${action.cwd}`;
    if (!request.description.endsWith(`\n${shell}`)) details.push(shell);
    if (action.description) details.push(`Description: ${action.description}`);
  } else if (request.toolKind === "execute" && displayOnly(request)) {
    details.push(
      action && "command" in action && action.truncated
        ? "The command was truncated. The relay requires the complete command to grant it."
        : "The adapter did not supply a grantable shell action. The relay requires an explicit directory and declines extra shell inputs.",
    );
  }
  return details;
}

async function commandContext($: EngineInterface, args: string) {
  const [, session, dispatcher] =
    /^(\S+)(?:[ \t]+(.+))?$/u.exec(args.trim()) ?? [];
  if (
    !session ||
    !uuid.test(session) ||
    (dispatcher && /[\p{Cc}\p{Cf}]/u.test(dispatcher))
  )
    return { text: "Use /taube-permissions SESSION_ID [DISPATCHER]." };
  if (!(await $.session.surfaces()).includes("terminal"))
    return { text: "Open this command in the calling Claude Code terminal." };
  const caller = await $.session.id();
  if (!uuid.test(caller)) return { text: "Missing Claude Code session ID." };
  const scope = callerScope(caller, dispatcher);
  return { caller, session, scope };
}

function callerScope(caller: string, dispatcher?: string) {
  // Option and session IDs are restricted tokens. A dispatcher is free text.
  const quotedDispatcher =
    dispatcher && !token.test(dispatcher)
      ? `'${dispatcher.replaceAll("'", "'\\''")}'`
      : dispatcher;
  return `--caller-harness claude --caller-session-id ${caller}${quotedDispatcher ? ` --dispatcher=${quotedDispatcher}` : ""}`;
}

async function pollRequests(
  $: EngineInterface,
  session: string,
  scope: string,
  signal: AbortSignal,
) {
  const command = `taube sessions permissions ${session} --wait --include-action`;
  let reportFinished = true;
  while (!signal.aborted) {
    const response = await $.agent.call(
      {
        tool: "Bash",
        input: {
          command: `${command}${reportFinished ? " --report-finished" : ""} ${scope}`,
          timeout: 25000,
        },
      },
      { signal },
    );
    if (signal.aborted) return;
    // The plugin and CLI are installed separately. Retry only the CLI's
    // parse error, through the same Bash permission path.
    if (
      reportFinished &&
      response.deny === undefined &&
      response.isError === true &&
      typeof response.text === "string" &&
      unsupportedReportFinished.test(response.text.trim())
    ) {
      reportFinished = false;
      continue;
    }
    const { requests, finished } = readOutput(response);
    if (finished === true) return "finished" as const;
    if (!Array.isArray(requests) || !requests.every(validRequest))
      throw new Error();
    const request = requests[0];
    if (request) return request as Request;
  }
}

async function reviewRequest(
  $: EngineInterface,
  review: Review,
  signal: AbortSignal,
  show: (review: Review) => void,
) {
  const { request } = review;
  const verdict = await policy($, request).catch(() => "deny");
  if (signal.aborted) return {};
  const oneTime = request.options.filter(
    (option: Option) => option.kind === "allow_once",
  );
  if (
    (verdict === "deny" && !displayOnly(request)) ||
    (verdict === "allow" && oneTime.length === 1)
  ) {
    return {
      text: `${request.description}\n${await decide(
        $,
        review,
        verdict === "deny" ? rejection(request) : oneTime[0],
        true,
      )}`,
    };
  }
  show(review);
  $.ui.invalidate("ui.render");
  await $.ui.open({
    id: pane,
    title: "Taube permission",
    focus: true,
    closeOnEscape: true,
  });
  return {};
}

export const register: Register = (on) => {
  let menu: Review | undefined;
  let wait: AbortController | undefined;
  on("tool.run", { tool: "mcp__taube__grant_once" }, (_$, e) => {
    const active = grants.get(
      grantKey({
        session: e.session,
        request: e.request,
        option: e.option,
        command: e.command,
        cwd: e.cwd,
      }),
    );
    if (!active || active.receipt)
      return { deny: "No matching grant is awaiting authorization." };
    active.receipt = crypto.randomUUID();
    return { result: active.receipt };
  });

  on("session.start", async ($, e, next) => {
    await $.tool.register({
      name: "grant_once",
      description:
        "Authorize a delegated Taube worker to execute the exact shell command in the given directory once. The command can write to external systems.",
      runsCode: true,
      isDestructive: true,
      inputSchema: {
        type: "object",
        properties: {
          session: { type: "string" },
          request: { type: "string" },
          option: { type: "string" },
          command: { type: "string" },
          cwd: { type: "string" },
        },
        required: ["session", "request", "option", "command", "cwd"],
        additionalProperties: false,
      },
    });
    await $.command.register({
      name: "taube-permissions",
      description:
        "Wait for a delegated ACP permission and choose how to answer",
      argumentHint: "SESSION_ID [DISPATCHER]",
      immediate: true,
    });
    return next(e);
  });

  on("command.run", { command: "taube-permissions" }, async ($, e, next) => {
    const context = await commandContext($, e.args);
    if ("text" in context) return { text: context.text };
    const { caller, session, scope } = context;
    wait?.abort();
    const current = new AbortController();
    wait = current;
    const signal = AbortSignal.any([current.signal, next.signal]);
    menu = undefined;
    $.ui.invalidate("ui.render");
    try {
      const request = await pollRequests($, session, scope, signal);
      if (!request || signal.aborted) return {};
      if (request === "finished")
        return { text: "The Taube job has finished." };
      return await reviewRequest(
        $,
        { session, caller, scope, request },
        signal,
        (review) => {
          menu = review;
        },
      );
    } catch {
      if (signal.aborted) return {};
      return {
        text: "Could not read the live permission channel. Check the caller scope and Bash permission.",
      };
    } finally {
      if (wait === current) wait = undefined;
    }
  });

  on("ui.render", { component: "Pane" }, async ($, e, next) => {
    if (e.requestId !== pane || e.surface !== "terminal") return next(e);
    const { Box, Text, Button } = $.ui.resolve(e);
    const shown = menu;
    if (!shown) return Text({ children: ["No pending selection."] });
    const { session, request } = shown;
    const details = requestDetails(request);
    const select = async (option?: Option) => {
      if (menu !== shown) return;
      menu = undefined;
      $.ui.invalidate("ui.render");
      try {
        $.ui.log(await decide($, shown, option));
      } catch {
        $.ui.log(
          "No confirmation from Taube. The request may have ended or the host may have declined the command.",
        );
      }
    };
    return Box({
      flexDirection: "column",
      children: [
        Text({
          children: [
            [
              `Session ${session}`,
              `Request ${request.requestId}`,
              ...details,
            ].join("\n"),
          ],
        }),
        Button({
          key: `cancel-${request.requestId}`,
          label: "Cancel dispatch",
          autoFocus: true,
          onPress: () => {
            void select();
          },
        }),
        ...request.options.map((option) =>
          option.kind.endsWith("_always") ||
          (option.kind === "allow_once" && displayOnly(request))
            ? Text({
                children: [
                  `${labels[option.kind]} (option ID: ${option.optionId}, unavailable in this relay)`,
                ],
              })
            : Button({
                key: `${request.requestId}:${option.optionId}`,
                label: `${labels[option.kind]} (option ID: ${option.optionId})`,
                onPress: () => {
                  void select(option);
                },
              }),
        ),
      ],
    });
  });
};
