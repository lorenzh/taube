// Route release requires evidence from the original receiver, independent of placement.
import { parseArgs } from "node:util";
import { callerOptions, resolveCaller } from "../caller.ts";
import { readConfig } from "../dispatch-defaults.ts";
import { dropReservation } from "../placement.ts";
import {
  proveRouteRelease,
  readReplayRoute,
  removeReplayRoute,
  withReplayRoute,
} from "../remote/replay-route.ts";
import { currentDispatcher, printPreflightFailure } from "../session-cli.ts";

export async function releaseRouteCommand(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      ...callerOptions,
      dispatcher: { type: "string" },
      "request-id": { type: "string" },
    },
  });
  const requestId = values["request-id"];
  if (!requestId?.trim())
    throw new Error("Use sessions release-route --request-id NAME.");
  const caller = resolveCaller(process.env, values);
  const dispatcher =
    currentDispatcher(values.dispatcher, caller) ??
    `${caller.host}:${caller.conversationId}`;
  const scope = { caller, dispatcher, requestId };
  try {
    const receipt = await withReplayRoute(scope, async () => {
      const route = await readReplayRoute(scope);
      if (!route) return { requestId, status: "no_route" };
      const config = (await readConfig()).hosts?.[route.host];
      const status = await proveRouteRelease(route, scope, {
        config,
        flags: values,
      });
      if (route.attempt) await dropReservation(route.attempt.id, route.host);
      await removeReplayRoute(scope);
      return { requestId, host: route.host, status };
    });
    console.log(JSON.stringify(receipt));
    return 0;
  } catch (error) {
    printPreflightFailure(error);
    return 1;
  }
}
