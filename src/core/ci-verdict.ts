import type { Model, ScenarioResult } from "../types";

/**
 * True only when every model ran every scenario and passed every task in every run.
 * A skipped run (bad key, refused request, failed setup) or a model with no run at all
 * (the MCP did not connect) tested nothing, so it is not a pass.
 */
export function allPassed(results: Record<string, ScenarioResult>, models: Model[]): boolean {
  return Object.values(results).every((sr) =>
    models.every((m) => {
      const runs = sr.models[m.id] ?? [];
      return runs.length > 0 && runs.every((r) => !r.skipped && r.score >= r.total);
    })
  );
}
