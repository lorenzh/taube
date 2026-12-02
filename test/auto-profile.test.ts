import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
  effectiveDifficulty,
  type Profile,
  profileBrief,
} from "../src/auto/profile.ts";

const secret = 'fictional-"credential';
const brief = "  Inspect\nthis.\n";
const answer: Profile = {
  kind: "review",
  difficulty: "medium",
  confidence: 0.5,
  failure_cost: "low",
  failure_reason: "none",
  needs: { write: false, shell: true, web: false },
  acceptance_criteria: [{ text: "ok", required: true, checkable_by: "diff" }],
  task_type: "review",
};
function envelope(profile: unknown = answer) {
  return {
    model: "actual",
    choices: [{ message: { content: JSON.stringify(profile) } }],
  };
}
let count: number;
let server: ReturnType<typeof Bun.serve>;
let respond: (request: Request) => Promise<Response> | Response;
beforeEach(() => {
  count = 0;
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      count++;
      return respond(req);
    },
  });
});
afterEach(() => server.stop(true));
function profile(key = secret) {
  return profileBrief(
    {
      type: "openai-compatible",
      baseUrl: new URL("/v1/", server.url).href,
      model: "configured",
      keyEnv: "TEST_KEY",
    },
    brief,
    { TEST_KEY: key },
  );
}
test("profile request carries unchanged brief, bearer key and strict schema", async () => {
  let received: Request | undefined;
  type SchemaNode = {
    properties?: Record<string, SchemaNode>;
    required: string[];
    additionalProperties?: boolean;
    items?: SchemaNode;
  };
  let body!: {
    messages: unknown;
    model: string;
    response_format: {
      type: string;
      json_schema: { strict: boolean; schema: SchemaNode };
    };
  };
  respond = async (req) => {
    received = req;
    body = await req.json();
    return Response.json(envelope());
  };
  const result = await profile();
  expect(count).toBe(1);
  expect(received?.method).toBe("POST");
  expect(new URL(received?.url ?? "").pathname).toBe("/v1/chat/completions");
  expect(received?.headers.get("authorization")).toBe(`Bearer ${secret}`);
  expect(body.messages).toEqual([
    { role: "system", content: expect.any(String) },
    { role: "user", content: brief },
  ]);
  expect(body.model).toBe("configured");
  expect(body.response_format.type).toBe("json_schema");
  expect(body.response_format.json_schema.strict).toBe(true);
  const schema = body.response_format.json_schema.schema;
  expect(schema.required.sort()).toEqual(Object.keys(answer).sort());
  function check(node: SchemaNode) {
    for (const key of Object.keys(node))
      expect([
        "type",
        "properties",
        "enum",
        "required",
        "additionalProperties",
        "items",
      ]).toContain(key);
    if (node.properties) {
      expect(node.additionalProperties).toBe(false);
      expect(node.required.slice().sort()).toEqual(
        Object.keys(node.properties).sort(),
      );
      for (const field of Object.values(node.properties)) check(field);
    }
    if (node.items) check(node.items);
  }
  check(schema);
  expect(result.answer).toEqual(answer);
  expect(result.model).toBe("actual");
  expect(result.durationMs).toBeGreaterThanOrEqual(0);
  expect(JSON.stringify(result)).not.toContain(secret);
});
test.each([undefined, null, "", "   "])(
  "valid answer uses configured model when provider ID is absent or blank",
  async (model) => {
    respond = () => Response.json({ ...envelope(), model });
    expect((await profile()).model).toBe("configured");
    expect(count).toBe(1);
  },
);
test.each(["failure_cost", "review", "true", "0.5", "{}"])(
  "fixed protocol text matching credential %s accepts the first valid answer",
  async (key) => {
    respond = () => Response.json({ choices: envelope().choices });
    const result = await profile(key);
    expect(result.answer).toEqual(answer);
    expect(result.model).toBe("configured");
    expect(count).toBe(1);
  },
);
test("field name credential echoed inside criterion text is rejected", async () => {
  const key = "failure_cost";
  respond = () =>
    Response.json(
      envelope({
        ...answer,
        acceptance_criteria: [
          { ...answer.acceptance_criteria[0], text: `check ${key} here` },
        ],
      }),
    );
  await expect(profile(key)).rejects.toThrow(/^InvalidAnswerError$/);
  expect(count).toBe(2);
});
const invalid: [string, unknown][] = [
  ["invalid envelope JSON", "raw"],
  ["missing", {}],
  ["empty", { choices: [{ message: { content: "" } }] }],
  [
    "refusal",
    {
      choices: [
        { message: { refusal: "no", content: JSON.stringify(answer) } },
      ],
    },
  ],
  ["non-text", { choices: [{ message: { content: answer } }] }],
  ["invalid JSON", { choices: [{ message: { content: "{" } }] }],
  ["missing field", envelope({ ...answer, kind: undefined })],
  ["extra field", envelope({ ...answer, x: true })],
  [
    "nested extra",
    envelope({ ...answer, needs: { ...answer.needs, x: true } }),
  ],
  [
    "type mismatch",
    envelope({ ...answer, needs: { ...answer.needs, write: 1 } }),
  ],
  ...[
    "kind",
    "difficulty",
    "failure_cost",
    "failure_reason",
    "task_type",
    "confidence",
  ].map(
    (key) => [key, envelope({ ...answer, [key]: "bad" })] as [string, unknown],
  ),
  ["confidence bound", envelope({ ...answer, confidence: 1.1 })],
  [
    "criterion bound",
    envelope({
      ...answer,
      acceptance_criteria: Array(9).fill(answer.acceptance_criteria[0]),
    }),
  ],
  ...[
    { text: "" },
    { text: "😀".repeat(201) },
    { required: "true" },
    { checkable_by: "peer" },
    { extra: true },
  ].map(
    (change) =>
      [
        "criterion",
        envelope({
          ...answer,
          acceptance_criteria: [
            { ...answer.acceptance_criteria[0], ...change },
          ],
        }),
      ] as [string, unknown],
  ),
  ["echoed credential", { ...envelope(), model: secret }],
  [
    "credential in answer",
    envelope({
      ...answer,
      acceptance_criteria: [{ ...answer.acceptance_criteria[0], text: secret }],
    }),
  ],
];
test.each(invalid)("one fresh request after %s", async (_, bad) => {
  const timeout = spyOn(AbortSignal, "timeout");
  try {
    respond = () =>
      count === 1
        ? bad === "raw"
          ? new Response(secret)
          : Response.json(bad)
        : Response.json(envelope());
    expect((await profile()).answer).toEqual(answer);
    expect(count).toBe(2);
    expect(timeout.mock.calls).toEqual([[20000], [20000]]);
    expect(timeout.mock.results[0].value).not.toBe(
      timeout.mock.results[1].value,
    );
  } finally {
    timeout.mockRestore();
  }
});
test("second invalid answer fails with sanitized error class", async () => {
  respond = () => new Response(secret);
  await expect(profile()).rejects.toThrow(/^InvalidAnswerError$/);
  expect(count).toBe(2);
});
test("status failure is terminal and omits body", async () => {
  respond = () => new Response(secret, { status: 429 });
  await expect(profile()).rejects.toThrow(/^HTTP 429$/);
  expect(count).toBe(1);
});
test("transport failure is terminal", async () => {
  const fetch = spyOn(globalThis, "fetch").mockRejectedValue(
    new TypeError(secret),
  );
  try {
    await expect(profile()).rejects.toThrow(/^TypeError$/);
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    fetch.mockRestore();
  }
});
test("deadline includes stalled response body", async () => {
  const controller = new AbortController();
  const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(
    controller.signal,
  );
  respond = () =>
    new Response(
      new ReadableStream({
        start(stream) {
          stream.enqueue(new TextEncoder().encode("{"));
          setTimeout(() => controller.abort(), 30);
        },
      }),
    );
  try {
    await expect(profile()).rejects.toThrow(/^TimeoutError$/);
    expect(count).toBe(1);
  } finally {
    timeout.mockRestore();
  }
});
test("difficulty changes strictly below 0.5 and saturates at hard", () => {
  expect(effectiveDifficulty({ difficulty: "easy", confidence: 0.49 })).toBe(
    "medium",
  );
  expect(effectiveDifficulty({ difficulty: "medium", confidence: 0.49 })).toBe(
    "hard",
  );
  expect(effectiveDifficulty({ difficulty: "hard", confidence: 0 })).toBe(
    "hard",
  );
  expect(effectiveDifficulty({ difficulty: "easy", confidence: 0.5 })).toBe(
    "easy",
  );
});
