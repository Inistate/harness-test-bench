import * as fs from "fs";
import * as path from "path";
import type { ScenarioResult, Model, Scenario } from "../types";

function escapeXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function writeJUnit(
  results: Record<string, ScenarioResult>,
  models: Model[],
  scenarios: Scenario[],
  outputPath: string
): void {
  const lines: string[] = ['<?xml version="1.0" encoding="UTF-8"?>', "<testsuites>"];

  for (const [scenarioId, scenarioResult] of Object.entries(results)) {
    const scenario = scenarios.find((s) => s.id === scenarioId);
    const testcases: string[] = [];
    let totalTests = 0;
    let totalFailures = 0;
    let totalTime = 0;

    for (const model of models) {
      const modelName = model.name;
      const runs = scenarioResult.models[model.id] ?? [];
      const validRuns = runs.filter((r) => !r.skipped);

      // A run that was skipped tested nothing: it is a failure, with the reason.
      const notRun = runs.length === 0
        ? ["no run: the MCP server did not connect"]
        : runs.filter((r) => r.skipped).map((r) => r.skip_reason ?? "no reason given");
      if (notRun.length > 0) {
        const msg = escapeXml(`Skipped: ${notRun.join("; ")}`);
        testcases.push(
          `    <testcase name="${escapeXml(`[${modelName}] (${validRuns.length === 0 ? "did not run" : "some runs skipped"})`)}" classname="${escapeXml(scenarioId)}" time="0"><failure message="${msg}">${msg}</failure></testcase>`
        );
        totalTests++;
        totalFailures++;
      }

      const taskIds = new Set(validRuns.flatMap((r) => Object.keys(r.tasks)));

      for (const taskId of taskIds) {
        const taskResults = validRuns.map((r) => r.tasks[taskId]).filter(Boolean);
        if (taskResults.length === 0) continue;

        totalTests++;

        const taskName = scenario?.tasks.find((t) => t.id === taskId)?.name ?? taskId;
        const anyFailed = taskResults.some((t) => t.skipped || t.success === false);
        const avgLatency =
          taskResults.reduce((s, t) => s + (t.latency_ms ?? 0), 0) / taskResults.length;
        const allIssues = taskResults.flatMap((t) =>
          t.skipped ? [`Skipped: ${t.reason ?? "no reason given"}`] : t.issues ?? []
        );

        totalTime += avgLatency / 1000;

        const tcName = escapeXml(`[${modelName}] ${taskName}`);
        const tcClass = escapeXml(scenarioId);
        const tcTime = (avgLatency / 1000).toFixed(3);

        if (anyFailed) {
          const msg = escapeXml(allIssues.join("; "));
          testcases.push(
            `    <testcase name="${tcName}" classname="${tcClass}" time="${tcTime}"><failure message="${msg}">${msg}</failure></testcase>`
          );
          totalFailures++;
        } else {
          testcases.push(
            `    <testcase name="${tcName}" classname="${tcClass}" time="${tcTime}"/>`
          );
        }
      }
    }

    lines.push(
      `  <testsuite name="${escapeXml(scenarioResult.scenario)}" tests="${totalTests}" failures="${totalFailures}" skipped="0" time="${totalTime.toFixed(3)}">`
    );
    lines.push(...testcases);
    lines.push("  </testsuite>");
  }

  lines.push("</testsuites>");

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, lines.join("\n"), "utf8");
}
