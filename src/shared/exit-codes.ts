// The process exit codes of the CLI, keyed by the cause that sets them. The
// table in cli.md names each cause, and test/docs/exit-codes.test.ts checks it.
export const exitCodes = {
  success: 0,
  // Taube rejected the request, or the dispatch failed for another reason.
  failure: 1,
  // The adapter ended the prompt early, for example at the token limit.
  adapterStoppedEarly: 1,
  // `sessions send --interrupt` needed a forced stop.
  forcedStop: 2,
  // Workflow inspection, validation or execution found an invalid definition or input.
  invalidWorkflow: 2,
  // `sessions stop`, SIGINT or `workflow stop` ended the run.
  stopRequested: 130,
  adapterCancelled: 130,
  // The runner lost its session record or its owner died.
  ownerLost: 130,
  // An interrupt did not end the turn within its grace period.
  interruptTimeout: 130,
} as const;
