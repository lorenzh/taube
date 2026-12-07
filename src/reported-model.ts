// Add a key only with a captured usage_update from the adapter that emits it.
const usageModelKeys = ["_claude/model"];

export type ModelReport = {
  reportedModelSource: "adapter" | "unavailable" | "ambiguous";
  reportedModel?: string;
  reportedModels?: string[];
};

export class UsageModels {
  private ids = new Set<string>();

  clear() {
    this.ids.clear();
  }

  observe(meta: Record<string, unknown> | null | undefined) {
    for (const key of usageModelKeys) {
      const id = meta?.[key];
      if (
        this.ids.size < 8 &&
        typeof id === "string" &&
        /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,199}$/u.test(id)
      )
        this.ids.add(id);
    }
  }

  report(): ModelReport {
    const ids = [...this.ids];
    if (ids.length === 0) return { reportedModelSource: "unavailable" };
    if (ids.length === 1)
      return { reportedModelSource: "adapter", reportedModel: ids[0] };
    return { reportedModelSource: "ambiguous", reportedModels: ids };
  }
}
