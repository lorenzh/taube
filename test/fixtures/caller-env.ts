import { callerSignalVars, unsetVars } from "./inherited-env.ts";
import "./offline-registry.ts";

// CLI tests choose their own launch environment, even inside another host.
export const noCaller = unsetVars(callerSignalVars);

// A detected caller for CLI tests that exercise unrelated behavior.
export const detectedCallerEnv = { ...noCaller, GROK_SESSION_ID: "fixture" };
