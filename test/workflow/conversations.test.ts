import { expect, test } from "bun:test";
import reviewOwnership from "../../plugins/taube/skills/taube-docs/references/examples/review-ownership.json";
import type { Fields } from "../../src/workflow-format.ts";
import {
  validateSubworkflow,
  validateWorkflow,
} from "../../src/workflow-validate.ts";

const { steps } = reviewOwnership.steps.rounds;
const { implement, verify, repair } = steps;

function loop(body: Fields) {
  return { version: 1, steps: { rounds: { repeat: { max: 2 }, steps: body } } };
}

function validate(workflow: object) {
  return validateWorkflow(JSON.stringify(workflow), ".", [], true, {
    planAtRun: true,
  });
}

const firstReview = {
  agent: "claude",
  readOnly: true,
  prompt: "Review the current change.",
};
const secondReview = {
  readOnly: true,
  continue: "firstReview",
  prompt: "Recheck the current change against your earlier findings.",
};

const cases = {
  "implement, blind verify and repair": reviewOwnership,
  "review and recheck": loop({
    firstReview: { ...firstReview, continue: "firstReview" },
    secondReview,
  }),
  "independent second reviewer on a different agent": loop({
    firstReview,
    secondReview: {
      ...firstReview,
      agent: "codex",
      prompt: "Give an independent opinion on the current change.",
    },
  }),
  "independent review spread": loop({
    inspectFiles: {
      ...firstReview,
      spread: '["README.md"]',
      prompt: `Review \${$item} independently.`,
    },
  }),
  "moderated debate": loop({
    reviewerA: {
      agent: "claude",
      continue: "reviewerA",
      readOnly: true,
      prompt: "Make the case for the proposed change.",
    },
    reviewerB: {
      agent: "codex",
      continue: "reviewerB",
      readOnly: true,
      prompt: `Challenge this argument: \${$reviewerA}`,
    },
    mediator: {
      agent: "claude",
      continue: "mediator",
      readOnly: true,
      prompt: `Summarize points of agreement and disagreement: \${$reviewerA}\n\${$reviewerB}`,
    },
  }),
};

test.each(Object.entries(cases))("validates %s", async (_name, workflow) => {
  const { result } = await validate(workflow);
  expect(result.problems).toEqual([]);
  expect(result.ok).toBe(true);
});

test("resolves the inherited repair target and allows a follow-up after the repeat", async () => {
  const { result } = await validate({
    version: 1,
    steps: {
      ...reviewOwnership.steps,
      summarize: { continue: "implement", prompt: "Summarize your changes." },
    },
  });
  expect(result.problems).toEqual([]);
  expect(result.steps[0].steps).toContainEqual(
    expect.objectContaining({ id: "repair", agent: "claude" }),
  );
  expect(result.steps[1]).toMatchObject({ id: "summarize", agent: "claude" });
});

const invalidCases = [
  [
    "recheck requests a different agent",
    loop({ firstReview, secondReview: { ...secondReview, agent: "codex" } }),
    "steps.rounds.steps.secondReview.agent",
    "continue-inherits",
  ],
  [
    "self-continuation outside a repeat",
    { version: 1, steps: { implement } },
    "steps.implement.continue",
    "continue",
  ],
  [
    "self-continuation on a spread",
    loop({ implement: { ...implement, spread: "[1]" }, verify }),
    "steps.rounds.steps.implement.continue",
    "continue",
  ],
  [
    "continuation from a spread",
    loop({
      inspectFiles: { ...verify, spread: '["README.md"]' },
      recheck: { continue: "inspectFiles", prompt: "Recheck the findings." },
    }),
    "steps.rounds.steps.recheck.continue",
    "continue",
  ],
  [
    "missing owner",
    loop({ ...steps, repair: { ...repair, continue: "missing" } }),
    "steps.rounds.steps.repair.continue",
    "continue",
  ],
  [
    "later owner",
    loop({ ...steps, repair: { ...repair, continue: "later" }, later: verify }),
    "steps.rounds.steps.repair.continue",
    "continue",
  ],
  [
    "missing agent on a fresh prompt",
    loop({ ...steps, verify: { prompt: verify.prompt } }),
    "steps.rounds.steps.verify.agent",
    "agent",
  ],
  [
    "missing agent on a self-continuing prompt",
    loop({
      ...steps,
      implement: { continue: "implement", prompt: implement.prompt },
    }),
    "steps.rounds.steps.implement.agent",
    "agent",
  ],
  ...Object.entries({
    agent: "codex",
    model: "selected-model",
    effort: "high",
  }).map(
    ([field, value]) =>
      [
        `inherited prompt declares ${field}`,
        loop({ ...steps, repair: { ...repair, [field]: value } }),
        `steps.rounds.steps.repair.${field}`,
        "continue-inherits",
      ] as const,
  ),
] as const;

test.each(invalidCases)("rejects %s", async (_name, workflow, path, rule) => {
  const { result } = await validate(workflow);
  expect(result.ok).toBe(false);
  expect(result.problems).toEqual([expect.objectContaining({ path, rule })]);
});

test("a generated invocation can use outer values but cannot continue an outer owner", async () => {
  const child = {
    steps: {
      generated: { continue: "review", prompt: `Recheck: \${$review}` },
    },
  };
  const outer = await validate({
    version: 1,
    inputs: { child: { type: "json", default: child } },
    steps: { review: firstReview, invoke: { workflow: "$inputs.child" } },
  });
  expect(outer.result.problems).toEqual([]);
  const checkChild = (definition: object) =>
    validateSubworkflow(definition, outer, new Set(["review"]), 0, ".", {});
  await expect(checkChild(child)).rejects.toThrow(
    "steps.generated.continue (continue)",
  );
  await expect(
    checkChild({
      steps: { generated: { ...firstReview, prompt: `Recheck: \${$review}` } },
    }),
  ).resolves.toMatchObject({ steps: { generated: { agent: "claude" } } });
  await expect(
    checkChild({ steps: { generated: { ...firstReview, agent: "codex" } } }),
  ).rejects.toThrow("steps.generated.agent (target)");
});

test.each([
  [
    "missing continue",
    { review: { ...firstReview, followUpPrompt: "Recheck." } },
    "steps.rounds.steps.review.followUpPrompt",
  ],
  [
    "non-string template",
    {
      review: firstReview,
      again: {
        ...secondReview,
        continue: "review",
        followUpPrompt: ["Recheck."],
      },
    },
    "steps.rounds.steps.again.followUpPrompt",
  ],
  [
    "unknown binding",
    {
      review: firstReview,
      again: {
        ...secondReview,
        continue: "review",
        followUpPrompt: `Recheck \${$missing}`,
      },
    },
    "steps.rounds.steps.again.followUpPrompt",
  ],
  [
    "wrong step kind",
    { review: { transform: "1", followUpPrompt: "Recheck." } },
    "steps.rounds.steps.review.followUpPrompt",
  ],
] as const)("rejects followUpPrompt with %s", async (_name, body, path) => {
  const { result } = await validate(loop(body));
  expect(result.problems).toContainEqual(expect.objectContaining({ path }));
});

test("rejects a focused self-continuation when a step can run only once", async () => {
  const definition = loop({
    review: { ...firstReview, continue: "review", followUpPrompt: "Recheck." },
  });
  definition.steps.rounds.repeat.max = 1;
  const { result } = await validate(definition);
  expect(result.problems).toEqual([
    expect.objectContaining({
      path: "steps.rounds.steps.review.followUpPrompt",
      rule: "continue",
    }),
  ]);
});

test("generated prompts must establish local ownership to use followUpPrompt", async () => {
  const outer = await validate({ version: 1, steps: { review: firstReview } });
  for (const step of [
    { ...firstReview, followUpPrompt: "Recheck." },
    { ...secondReview, continue: "review", followUpPrompt: "Recheck." },
  ]) {
    await expect(
      validateSubworkflow(
        { steps: { generated: step } },
        outer,
        new Set(["review"]),
        1,
        ".",
        {},
      ),
    ).rejects.toThrow("steps.generated.");
  }
});
