import type { ProfileAdapter } from "./config.ts";

type Decision<T> = {
  instruction: string;
  input: string;
  schema: object;
  deadlineMs: number;
  validate: (value: unknown) => value is T;
  freeText: (answer: T) => string[];
};

export async function decide<T>(
  adapter: ProfileAdapter,
  task: Decision<T>,
  env = process.env,
) {
  const key = Object.hasOwn(env, adapter.keyEnv)
    ? env[adapter.keyEnv]
    : undefined;
  if (!key?.trim()) throw new Error("Missing profile adapter keyEnv.");
  const started = performance.now();
  const body = JSON.stringify({
    model: adapter.model,
    messages: [
      { role: "system", content: task.instruction },
      { role: "user", content: task.input },
    ],
    response_format: {
      type: "json_schema",
      json_schema: { name: "profile", strict: true, schema: task.schema },
    },
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    const signal = AbortSignal.timeout(task.deadlineMs);
    let raw: string;
    let response: Response;
    try {
      response = await fetch(
        `${adapter.baseUrl.replace(/\/+$/, "")}/chat/completions`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${key}`,
            "content-type": "application/json",
          },
          body,
          signal,
          redirect: "manual",
        },
      );
      raw = response.ok ? await response.text() : "";
    } catch (error) {
      throw new Error(
        signal.aborted
          ? "TimeoutError"
          : error instanceof TypeError
            ? "TypeError"
            : "TransportError",
      );
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new Error(`HTTP ${response.status}`);
    }
    try {
      const reply = JSON.parse(raw);
      const message = Array.isArray(reply?.choices)
        ? reply.choices[0]?.message
        : undefined;
      if (message?.refusal || typeof message?.content !== "string") continue;
      const answer: unknown = JSON.parse(message.content);
      const provider = reply.model;
      if (provider != null && typeof provider !== "string") continue;
      const model = provider?.trim() ? provider : adapter.model;
      if (
        task.validate(answer) &&
        !model.includes(key) &&
        !task.freeText(answer).some((text) => text.includes(key))
      )
        return {
          answer,
          model: model as string,
          durationMs: performance.now() - started,
        };
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  throw new Error("InvalidAnswerError");
}
