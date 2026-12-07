import { expect, test } from "bun:test";
import { UsageModels } from "../src/reported-model.ts";

test.each([
  ["claude-agent-acp-0.115.0", "opus", "claude-opus-5-5"],
  ["codex-acp-2.13.0", "gpt-6.1-sol", undefined],
  ["grok-1.0.104", "grok-4.7", undefined],
])(
  "%s capture distinguishes selection from usage evidence",
  async (adapter, selected, concrete) => {
    const { sessionNew, usageUpdates } = await Bun.file(
      `${import.meta.dir}/fixtures/reported-model/${adapter}.json`,
    ).json();
    expect(
      sessionNew.result.configOptions.find(
        (option: { category: string }) => option.category === "model",
      ).currentValue,
    ).toBe(selected);
    const models = new UsageModels();
    for (const { params } of usageUpdates) {
      expect(params.update.sessionUpdate).toBe("usage_update");
      models.observe(params.update._meta);
    }
    expect(models.report()).toEqual(
      concrete
        ? { reportedModelSource: "adapter", reportedModel: concrete }
        : { reportedModelSource: "unavailable" },
    );
  },
);
