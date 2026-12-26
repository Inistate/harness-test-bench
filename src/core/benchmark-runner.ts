import { OpenRouter, fromChatMessages, stepCountIs } from "@openrouter/agent";
import type { Tool } from "@openrouter/agent";
import * as fs from "fs";
import * as path from "path";
import { execSync } from "child_process";
import { MCPBridge } from "../bridges/mcp-bridge";
import type { BenchmarkConfig, IBridge, Model, ModelRunResult, RawMcpTool, ResultFile, Scenario, ScenarioResult, TaskResult, ToolCall } from "../types";
import { DEFAULT_JUDGE_MODEL, judge } from "./llm-judge";
import { logger } from "./logger";
import { isOpenAIModel, openAIBaseUrl, openAIKey, openAINativeId } from "./openai-direct";
import { readResponse, responsesRequestBody, responsesTools } from "./openai-responses";
import type { ResponsesResult } from "./openai-responses";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// Fetch generation cost from /generations/{id} endpoint, which is more accurate than completion endpoint
async function fetchGenerationCost(generationIds: Array<string>): Promise<{cost: number, inputTokens: number, outputTokens: number}> {
  
  const options = {method: 'GET', headers: {Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`}};
  let totalCost = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  // slight delay to ensure generation is registered in OpenRouter system
  // exponential backoff
  for (const generationId of generationIds) {
    if (generationId === "unknown") continue;
    for (let i = 0; i < 4; i++) {
      await sleep(i == 0? 1000: 500 * 2**i);
      const url = `https://openrouter.ai/api/v1/generation?id=${generationId}`;
      const httpResponse = await fetch(url, options);
      if (!httpResponse.ok) {
        continue;
      }
      let cost = 0;
      let inputTokens = 0;
      let outputTokens = 0;
      const res = await httpResponse.json() as { data?: { total_cost?: number; native_tokens_prompt?: number; native_tokens_completion?: number } };
      if (res.data?.total_cost !== null) {
        cost = res.data?.total_cost ?? 0;
        inputTokens = res.data?.native_tokens_prompt ?? 0;
        outputTokens = res.data?.native_tokens_completion ?? 0;
        totalCost += cost;
        totalInputTokens += inputTokens;
        totalOutputTokens += outputTokens;
        break;
      }
    }
  }

  // Implementation for fetching generation cost
  
  return { cost: totalCost, inputTokens: totalInputTokens, outputTokens: totalOutputTokens };
}

function readPackageVersion(pkgPath: string): string | null {
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: string };
    return pkg.version ?? null;
  } catch (e) {
    logger.debug("Failed to read package version:", pkgPath, (e as Error).message);
    return null;
  }
}

function getMcpGitHash(mcpPath: string): string | null {
  try {
    const repoDir = path.dirname(mcpPath);
    return execSync(`git -C "${repoDir}" rev-parse HEAD`, { encoding: "utf8" }).trim();
  } catch (e) {
    logger.debug("Failed to get MCP git hash:", (e as Error).message);
    return null;
  }
}

function getVersions(mcpPath: string): { testbenchVersion: string; mcpVersion: string | null; mcpCommit: string | null } {
  const tbPkgPath = path.join(__dirname, "../../package.json");
  const mcpPkgPath = path.join(path.dirname(mcpPath), "../package.json");
  return {
    testbenchVersion: readPackageVersion(tbPkgPath) ?? "unknown",
    mcpVersion: readPackageVersion(mcpPkgPath),
    mcpCommit: getMcpGitHash(mcpPath),
  };
}

const DELAY_BETWEEN_TASKS = 3000;
const DELAY_BETWEEN_MODELS = 10000;
const MAX_RETRIES = 3;

// ─── ANSI colours ──────────────────────────────────────────────────────────────
const c = {
  reset:  "\x1b[0m",
  green:  "\x1b[32m",
  red:    "\x1b[31m",
  yellow: "\x1b[33m",
  cyan:   "\x1b[36m",
  bold:   "\x1b[1m",
  dim:    "\x1b[2m",
};

const tick  = `${c.green}✅${c.reset}`;
const cross = `${c.red}❌${c.reset}`;
const warn  = `${c.yellow}⚠${c.reset}`;

function formatError(e: unknown): string {
  const err = e as Record<string, unknown>;
  const parts: string[] = [];
  if (err?.message) parts.push(String(err.message));
  if (err?.name && err.name !== "Error") parts.push(`type=${String(err.name)}`);
  if (err?.statusCode) parts.push(`status=${String(err.statusCode)}`);

  const issues = (err?.cause as Record<string, unknown>)?.issues ?? (err?.cause as Record<string, unknown>)?.errors;
  if (Array.isArray(issues) && issues.length > 0) {
    parts.push(`issues=${JSON.stringify(issues.slice(0, 5))}`);
  } else if (typeof err?.pretty === "function") {
    const pretty = (err.pretty as () => string)();
    if (pretty && pretty !== err.message) parts.push(pretty);
  }

  if (err?.rawValue !== undefined) parts.push(`raw=${JSON.stringify(err.rawValue).slice(0, 1000)}`);
  if (err?.body) parts.push(`body=${String(err.body).slice(0, 1000)}`);

  return parts.length > 0 ? parts.join(" | ") : String(e);
}

function parseToolOutput(output: unknown): unknown {
  if (typeof output !== "string") return output;
  try { return JSON.parse(output); } catch { return output; }
}

function parseToolArguments(args: unknown): Record<string, unknown> {
  if (typeof args !== "string") return (args as Record<string, unknown>) ?? {};
  try { return JSON.parse(args) as Record<string, unknown>; } catch { return {}; }
}

function compactJson(value: unknown, maxLength = 260): string {
  if (value === undefined) return "";
  const text = JSON.stringify(value);
  if (!text) return "";
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

function summarizeToolResult(result: unknown): string {
  if (result === undefined) return "no result captured";
  if (typeof result === "string") return result.slice(0, 180);
  const r = result as Record<string, unknown>;
  if (r?.error) return `error=${String(r.error)}`;

  const summary: string[] = [];
  const results = r?.results as Array<Record<string, unknown>> | undefined;
  const entryId = r?.entryId ?? (r?.entryIds as unknown[])?.[0] ?? results?.[0]?.entryId;
  const documentId = r?.documentId ?? results?.[0]?.documentId;
  const state = r?.state ?? results?.[0]?.state;
  const summary2 = r?.summary as Record<string, unknown> | undefined;
  const succeeded = summary2?.succeeded;
  const failed = summary2?.failed;
  const total = r?.totalItems ?? r?.total;
  const listCount = Array.isArray(r?.list) ? (r.list as unknown[]).length : undefined;

  if (entryId !== undefined) summary.push(`entryId=${String(entryId)}`);
  if (documentId !== undefined) summary.push(`documentId=${String(documentId)}`);
  if (state !== undefined) summary.push(`state=${String(state)}`);
  if (succeeded !== undefined || failed !== undefined) summary.push(`ok=${String(succeeded ?? 0)} fail=${String(failed ?? 0)}`);
  if (listCount !== undefined) summary.push(`list=${listCount}${total !== undefined ? `/${String(total)}` : ""}`);
  if (r?.success !== undefined) summary.push(`success=${String(r.success)}`);

  return summary.length > 0 ? summary.join(" ") : compactJson(result, 180);
}

function formatToolTrace(toolCalls: ToolCall[]): string[] {
  if (!toolCalls.length) return [`${c.dim}no tool calls captured${c.reset}`];
  return toolCalls.map((call, index) => {
    const args = compactJson(call.arguments, 320);
    const result = summarizeToolResult(call.result);
    return `${index + 1}. ${c.cyan}${call.name}${c.reset} args=${args || "{}"} → ${result}`;
  });
}

interface RawToolRound {
  toolCalls?: Array<{ id: string; name: string; arguments: unknown }>;
  toolResults?: Array<{ callId: string; output: unknown }>;
}

async function collectExecutedToolCalls(result: unknown): Promise<ToolCall[]> {
  const calls: ToolCall[] = [];

  // allToolExecutionRounds is a private field — access via cast at runtime
  const rounds: RawToolRound[] = Array.isArray((result as Record<string, unknown>).allToolExecutionRounds)
    ? (result as Record<string, unknown>).allToolExecutionRounds as RawToolRound[]
    : [];

  for (const round of rounds) {
    const outputsByCallId = new Map<string, unknown>(
      (round.toolResults ?? []).map((tr) => [tr.callId, parseToolOutput(tr.output)])
    );
    for (const call of round.toolCalls ?? []) {
      calls.push({
        name: call.name,
        arguments: parseToolArguments(call.arguments),
        result: outputsByCallId.get(call.id),
      });
    }
  }

  if (calls.length > 0) return calls;

  try {
    const r = result as { getToolCalls?: () => Promise<Array<{ name: string; arguments: unknown; result?: unknown }>> };
    const initialCalls = await r.getToolCalls?.() ?? [];
    return initialCalls.map((call) => ({
      name: call.name,
      arguments: parseToolArguments(call.arguments),
      result: call.result,
    }));
  } catch {
    return [];
  }
}

// ─── Run a single task for one model ──────────────────────────────────────────
async function runTask(
  openrouter: OpenRouter,
  model: Model,
  task: { id: string; name: string; prompt: string | ((assets: Record<string, unknown>) => string); evaluate: (calls: ToolCall[], response: string, assets?: Record<string, unknown>) => { success: boolean; issues: string[]; hallucinated: boolean }; semanticCriteria?: string; maxSteps?: number },
  assets: Record<string, unknown>,
  tools: Tool[],
  system: string,
  logReasoning: boolean,
  openRouterKey: string,
  judgeModel: string,
  attempt = 0
): Promise<TaskResult> {
  const prompt = typeof task.prompt === "function" ? task.prompt(assets) : task.prompt;

  try {
    const start = Date.now();

    // Capture per-step usage via stopWhen closure — response.usage only covers the last step
    type StepUsage = { usage?: { inputTokens?: number; outputTokens?: number } };
    let capturedSteps: StepUsage[] = [];
    const maxSteps = task.maxSteps ?? 12;
    const generationIds = new Array<string>();

    const result = openrouter.callModel({
      model: model.id,
      input: fromChatMessages([
        { role: "system", content: system },
        { role: "user", content: prompt },
      ]),
      tools,
      stopWhen: (ctx) => {
        for (const step of ctx.steps) {
          const response = step.response 
          const genId = (response as unknown as { id?: string })?.id;
          if (genId && !generationIds.includes(genId)) {
            console.log(`Captured generation ID: ${genId}`);
            generationIds.push(genId);
          }
        }
        capturedSteps = ctx.steps as unknown as StepUsage[];
        return ctx.steps.length >= maxSteps;
      },
    });

    // Collect reasoning concurrently while the model runs
    const reasoningChunks: string[] = [];
    if (logReasoning) {
      (async () => {
        for await (const delta of result.getReasoningStream()) {
          reasoningChunks.push(delta);
        }
      })().catch((e: unknown) => { logger.error("Reasoning stream failed:", (e as Error).message); });
    }

    const [text, finalResponse] = await Promise.all([
      result.getText(),
      result.getResponse(),
    ]);

    const latency = Date.now() - start;
    console.log(`array length`, generationIds.length);
    const finalId = (finalResponse as unknown as { id?: string })?.id;
    if (finalId && !generationIds.includes(finalId)) {
      console.log(`Captured final generation ID: ${finalId}`);
      generationIds.push(finalId);
    }
    console.log(`array length`, generationIds.length);
    const resPromise = fetchGenerationCost(generationIds);

    const toolCalls = await collectExecutedToolCalls(result);
    const deterministicEvaluation = task.evaluate(toolCalls, text, assets);
    let evaluation = deterministicEvaluation;
    if (task.semanticCriteria) {
      try {
        const semanticEvaluation = await judge(
          task.name,
          prompt,
          task.semanticCriteria,
          toolCalls,
          text,
          openRouterKey,
          judgeModel,
        );
        evaluation = {
          success: deterministicEvaluation.success && semanticEvaluation.success,
          issues: [...deterministicEvaluation.issues, ...semanticEvaluation.issues],
          hallucinated:
            deterministicEvaluation.hallucinated || semanticEvaluation.hallucinated,
        };
      } catch (error) {
        evaluation = {
          success: false,
          issues: [
            ...deterministicEvaluation.issues,
            `Layer 2: LLM judge failed: ${(error as Error).message}`,
          ],
          hallucinated: deterministicEvaluation.hallucinated,
        };
      }
    }

    if (logReasoning && reasoningChunks.length > 0) {
      const reasoning = reasoningChunks.join("").trim();
      console.log(`      ${c.dim}┌ reasoning ─────────────────────────────${c.reset}`);
      for (const line of reasoning.split("\n").slice(0, 10)) {
        console.log(`      ${c.dim}│ ${line}${c.reset}`);
      }
      if (reasoning.split("\n").length > 10) {
        console.log(`      ${c.dim}│ … (${reasoning.split("\n").length - 10} more lines)${c.reset}`);
      }
      console.log(`      ${c.dim}└───────────────────────────────────────${c.reset}`);
    }

    return {
      skipped: false,
      success: evaluation.success,
      issues: evaluation.issues,
      hallucinated: evaluation.hallucinated,
      latency_ms: latency,
      cost_usd: null,
      tool_calls: toolCalls.map((t) => t.name),
      tool_call_details: toolCalls,
      response_preview: text?.slice(0, 200),
      _res_promise: resPromise,
    };
  } catch (e) {
    const err = e as Record<string, unknown>;
    const status = (err?.status ?? (err?.response as Record<string, unknown>)?.status) as number | undefined;

    if (status === 429 && attempt < MAX_RETRIES) {
      const wait = [10000, 30000, 60000][attempt];
      process.stdout.write(`\n    ${warn} Rate limited. Waiting ${wait / 1000}s...`);
      await sleep(wait);
      return runTask(
        openrouter,
        model,
        task,
        assets,
        tools,
        system,
        logReasoning,
        openRouterKey,
        judgeModel,
        attempt + 1,
      );
    }

    if (status === 402 || status === 403) {
      return { skipped: true, reason: `HTTP ${status} — model not accessible on free tier` };
    }

    return { skipped: true, reason: formatError(e) };
  }
}

// ─── Qwen3-Coder XML tool call parser ─────────────────────────────────────────
// mlx_lm 0.29.x has no built-in XML converter, so tool calls land in content
// as raw XML. This extracts them into OpenAI-compatible tool_calls format.
function extractXmlToolCalls(
  content: string
): Array<{ id: string; type: "function"; function: { name: string; arguments: string } }> {
  const results: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }> = [];
  // Match either <tool_call>...</tool_call> blocks or bare <function=...>...</function> blocks
  const blockRe = /<tool_call>([\s\S]*?)<\/tool_call>|(<function=[^>]+>[\s\S]*?<\/function>)/g;
  let block: RegExpExecArray | null;
  while ((block = blockRe.exec(content)) !== null) {
    const inner = (block[1] ?? block[2] ?? "").trim();
    const nameMatch = /<function=([^>]+)>/.exec(inner);
    if (!nameMatch) continue;
    const name = nameMatch[1].trim();
    const args: Record<string, unknown> = {};
    const paramRe = /<parameter=([^>]+)>([\s\S]*?)<\/parameter>/g;
    let pm: RegExpExecArray | null;
    while ((pm = paramRe.exec(inner)) !== null) {
      const key = pm[1].trim();
      const raw = pm[2].trim();
      try { args[key] = JSON.parse(raw); } catch { args[key] = raw; }
    }
    results.push({
      id: `call_${Date.now()}_${results.length}`,
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
    });
  }
  return results;
}

// ─── Direct runner (fetch, bypasses OpenRouter SDK) ───
// Serves local models (LOCAL_BASE_URL, /chat/completions) and OpenAI models on OpenAI's own API (/responses).
type LocalMsg =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }> }
  | { role: "tool"; tool_call_id: string; content: string };

/** Where a direct run sends its requests. */
interface ChatEndpoint {
  kind: "local" | "openai";
  baseUrl: string;
  apiKey: string;
  modelId: string;
}

function localEndpoint(localBaseUrl: string, model: Model): ChatEndpoint {
  return { kind: "local", baseUrl: localBaseUrl, apiKey: "local", modelId: process.env.LOCAL_MODEL_ID ?? model.id };
}

function openAIEndpoint(model: Model): ChatEndpoint {
  return { kind: "openai", baseUrl: openAIBaseUrl(), apiKey: openAIKey(), modelId: openAINativeId(model.id) };
}

function chatRequestBody(endpoint: ChatEndpoint, messages: LocalMsg[], tools: unknown[]): string {
  return JSON.stringify({ model: endpoint.modelId, messages, tools, tool_choice: "auto", max_tokens: 4096, transforms: ["usage"] });
}

/** Run one tool call the model made, and record it for the evaluation. */
async function callBridgeTool(
  bridge: IBridge,
  tc: { function: { name: string; arguments: string } },
  collected: ToolCall[],
): Promise<unknown> {
  let result: unknown;
  let parsedArgs: Record<string, unknown> = {};
  try { parsedArgs = JSON.parse(tc.function.arguments) as Record<string, unknown>; } catch { /* keep empty */ }
  try {
    result = await bridge.callTool(tc.function.name, parsedArgs);
  } catch (e) {
    result = { error: (e as Error).message };
  }
  collected.push({ name: tc.function.name, arguments: parsedArgs, result });
  return result;
}

async function runTaskChat(
  endpoint: ChatEndpoint,
  model: Model,
  task: Parameters<typeof runTask>[2],
  assets: Record<string, unknown>,
  rawTools: RawMcpTool[],
  bridge: IBridge,
  system: string,
  openRouterKey: string,
  judgeModel: string,
): Promise<TaskResult> {
  const prompt = typeof task.prompt === "function" ? task.prompt(assets) : task.prompt;
  const start = Date.now();
  const collectedToolCalls: ToolCall[] = [];

  const openaiTools = rawTools.map((t) => ({
    type: "function" as const,
    function: {
      name: t.name,
      description: t.description ?? t.name,
      parameters: (t.inputSchema as Record<string, unknown>) ?? { type: "object", properties: {} },
    },
  }));

  const messages: LocalMsg[] = [
    { role: "system", content: system },
    { role: "user",   content: prompt },
  ];
  // OpenAI's conversation: the prompt, then each response's own items and the tool results.
  const responsesInput: unknown[] = [{ role: "user", content: prompt }];
  const openAITools = endpoint.kind === "openai" ? responsesTools(rawTools) : [];

  let finalText = "";
  let inputTokens = 0;
  let outputTokens = 0;
  let taskCost = 0;
  const maxSteps = task.maxSteps ?? 12;

  const label = endpoint.kind === "openai" ? "OpenAI" : "Local model";

  for (let step = 0; step < maxSteps; step++) {
    const requestBody = endpoint.kind === "openai"
      ? responsesRequestBody(endpoint.modelId, system, responsesInput, openAITools)
      : chatRequestBody(endpoint, messages, openaiTools);
    let res: Response | undefined;
    let rateLimitRetries = 0;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        res = await fetch(`${endpoint.baseUrl}/${endpoint.kind === "openai" ? "responses" : "chat/completions"}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "Authorization": `Bearer ${endpoint.apiKey}` },
          body: requestBody,
        });
      } catch {
        if (attempt === 2) return { skipped: true, reason: `${label} unreachable after 3 attempts` };
        await sleep(3000);
        continue;
      }
      // Same back-off as the OpenRouter path when rate limited.
      if (res.status === 429 && rateLimitRetries < MAX_RETRIES) {
        const wait = [10000, 30000, 60000][rateLimitRetries++];
        process.stdout.write(`\n    ${warn} Rate limited. Waiting ${wait / 1000}s...`);
        await sleep(wait);
        attempt--;
        continue;
      }
      break;
    }
    if (!res) return { skipped: true, reason: `${label} unreachable` };

    if (!res.ok) {
      const body = await res.text();
      return { skipped: true, reason: `${label} ${res.status}: ${body.slice(0, 600)}` };
    }

    if (endpoint.kind === "openai") {
      const response = await res.json() as ResponsesResult;
      inputTokens  += response.usage?.input_tokens  ?? 0;
      outputTokens += response.usage?.output_tokens ?? 0;
      if (response.status && response.status !== "completed") {
        const why = response.error?.message ?? response.incomplete_details?.reason ?? "no reason given";
        return { skipped: true, reason: `${label} response ${response.status}: ${why}` };
      }
      const { text, toolCalls } = readResponse(response);
      if (toolCalls.length === 0) {
        finalText = text.trim();
        break;
      }
      responsesInput.push(...(response.output ?? []));
      for (const tc of toolCalls) {
        const result = await callBridgeTool(bridge, tc, collectedToolCalls);
        responsesInput.push({ type: "function_call_output", call_id: tc.id, output: JSON.stringify(result) });
      }
      continue;
    }

    const data = await res.json() as {
      choices: Array<{ message: { role: string; content: string | null; tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }> }; finish_reason: string }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: number };
    };

    inputTokens  += data.usage?.prompt_tokens  ?? 0;
    outputTokens += data.usage?.completion_tokens ?? 0;
    taskCost     += data.usage?.cost ?? 0;

    const msg = data.choices[0].message;

    // mlx_lm may return XML tool calls in content instead of tool_calls
    const activeCalls = (msg.tool_calls && msg.tool_calls.length > 0)
      ? msg.tool_calls
      : extractXmlToolCalls(msg.content ?? "");

    if (activeCalls.length === 0) {
      finalText = (msg.content ?? "").replace(/<\|im_end\|>/g, "").trim();
      break;
    }

    messages.push({ role: "assistant", content: msg.content ?? null, tool_calls: activeCalls });

    for (const tc of activeCalls) {
      const result = await callBridgeTool(bridge, tc, collectedToolCalls);
      messages.push({ role: "tool", tool_call_id: tc.id, content: JSON.stringify(result) });
    }
  }

  const latency = Date.now() - start;
  if (endpoint.kind === "openai") {
    // OpenAI reports tokens, not cost: price them at the model's list price (USD per million).
    // Cached input is billed lower, so this is an upper bound.
    taskCost = (inputTokens * model.price_in + outputTokens * model.price_out) / 1e6;
  }
  const deterministicEvaluation = task.evaluate(
    collectedToolCalls,
    finalText,
    assets,
  );
  let evaluation = deterministicEvaluation;
  if (task.semanticCriteria) {
    try {
      const semanticEvaluation = await judge(
        task.name,
        prompt,
        task.semanticCriteria,
        collectedToolCalls,
        finalText,
        openRouterKey,
        judgeModel,
      );
      evaluation = {
        success: deterministicEvaluation.success && semanticEvaluation.success,
        issues: [...deterministicEvaluation.issues, ...semanticEvaluation.issues],
        hallucinated:
          deterministicEvaluation.hallucinated || semanticEvaluation.hallucinated,
      };
    } catch (error) {
      evaluation = {
        success: false,
        issues: [
          ...deterministicEvaluation.issues,
          `Layer 2: LLM judge failed: ${(error as Error).message}`,
        ],
        hallucinated: deterministicEvaluation.hallucinated,
      };
    }
  }

  return {
    skipped: false,
    success: evaluation.success,
    issues: evaluation.issues,
    hallucinated: evaluation.hallucinated,
    latency_ms: latency,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cost_usd: taskCost,
    tool_calls: collectedToolCalls.map((t) => t.name),
    tool_call_details: collectedToolCalls,
    response_preview: finalText.slice(0, 200),
  };
}

// ─── Run all tasks for one scenario + model ────────────────────────────────────
async function runScenarioForModel(
  openrouter: OpenRouter,
  model: Model,
  scenario: Scenario,
  assets: Record<string, unknown>,
  tools: Tool[],
  rawTools: RawMcpTool[],
  localBaseUrl: string | undefined,
  logReasoning: boolean,
  bridge: IBridge,
  openRouterKey: string,
  judgeModel: string,
): Promise<ModelRunResult> {
  const modelResults: ModelRunResult = {
    model: model.name,
    tasks: {},
    score: 0,
    total: scenario.tasks.length,
    total_tokens: 0,
    total_input_tokens: 0,
    total_output_tokens: 0,
    total_cost: 0,
    total_tool_calls: 0,
    avg_latency_ms: 0,
    skipped: false,
  };

  for (let i = 0; i < scenario.tasks.length; i++) {
    const task = scenario.tasks[i];
    process.stdout.write(
      `    Task ${i + 1}/${scenario.tasks.length}: ${c.dim}${task.name}${c.reset} `
    );

    try {
      if (task.setup) {
        try {
          await task.setup(bridge, assets as Parameters<typeof task.setup>[1]);
        } catch (e) {
          const reason = `Task setup failed: ${(e as Error).message}`;
          console.log(`\n    ${warn} ${reason}`);
          modelResults.tasks[task.id] = { skipped: true, reason };
          if (i === 0) {
            modelResults.skipped = true;
            modelResults.skip_reason = reason;
            break;
          }
          continue;
        }
      }

      const system = typeof scenario.system === "function" ? scenario.system(assets) : scenario.system;
      const result = isOpenAIModel(model.id)
        ? await runTaskChat(openAIEndpoint(model), model, task as Parameters<typeof runTask>[2], assets, rawTools, bridge, system, openRouterKey, judgeModel)
        : (model.local && localBaseUrl)
        ? await runTaskChat(localEndpoint(localBaseUrl, model), model, task as Parameters<typeof runTask>[2], assets, rawTools, bridge, system, openRouterKey, judgeModel)
        : await runTask(openrouter, model, task as Parameters<typeof runTask>[2], assets, tools, system, logReasoning, openRouterKey, judgeModel);

      if (result.skipped) {
        console.log(`${warn} Skipped: ${result.reason}`);
        modelResults.tasks[task.id] = { skipped: true, reason: result.reason };
        if (i === 0) {
          modelResults.skipped = true;
          modelResults.skip_reason = result.reason;
          break;
        }
        continue;
      }

      if (task.verify) {
        try {
          const verifyResult = await task.verify(
            bridge,
            assets as Parameters<NonNullable<typeof task.verify>>[1],
            {
              toolCalls: result.tool_call_details ?? [],
              responsePreview: result.response_preview,
            },
          );
          if (verifyResult.success) {
            const remainingIssues = (result.issues ?? []).filter(
              (issue) => !/^Layer [12]:/i.test(issue),
            );
            result.issues = remainingIssues;
            result.success = remainingIssues.length === 0;
            result.hallucinated = false;
          } else {
            result.success = false;
            result.issues = [...(result.issues ?? []), ...verifyResult.issues];
          }
        } catch (e) {
          const verificationIssue = `Layer 3: verification failed: ${(e as Error).message}`;
          result.success = false;
          result.issues = [...(result.issues ?? []), verificationIssue];
          console.log(`\n    ${warn} ${verificationIssue}`);
        }
      }

      let inputTokens = result.input_tokens ?? 0;
      let outputTokens = result.output_tokens ?? 0;
      if (result._res_promise) {
        const resData = await result._res_promise;
        inputTokens = resData.inputTokens;
        outputTokens = resData.outputTokens;
        result.cost_usd = resData.cost;
        result.input_tokens = inputTokens;
        result.output_tokens = outputTokens;
        delete result._res_promise;
      }

      const icon = result.success ? tick : cross;
      const costStr = (result.cost_usd ?? 0) > 0 ? `$${result.cost_usd!.toFixed(6)}` : "$0.000000";
      const issueStr = (result.issues?.length ?? 0) > 0
        ? `${c.red}${result.issues!.join("; ")}${c.reset}`
        : "none";

      console.log(
        `${icon} ${result.latency_ms}ms | in=${result.input_tokens} out=${result.output_tokens} | ${costStr} | ${issueStr}`
      );
      for (const line of formatToolTrace(result.tool_call_details ?? [])) {
        console.log(`      ${line}`);
      }

      modelResults.tasks[task.id] = result;
      if (result.success) modelResults.score++;

      modelResults.total_input_tokens  += inputTokens;
      modelResults.total_output_tokens += outputTokens;
      modelResults.total_tokens += inputTokens + outputTokens;
      modelResults.total_cost   += result.cost_usd ?? 0;
      modelResults.total_tool_calls += result.tool_calls?.length ?? 0;

      if (i < scenario.tasks.length - 1) await sleep(DELAY_BETWEEN_TASKS);
    } finally {
      if (task.teardown) {
        try {
          await task.teardown(bridge, assets as Parameters<NonNullable<typeof task.teardown>>[1]);
        } catch (e) {
          const teardownIssue = `Layer 3: task teardown failed: ${(e as Error).message}`;
          const recordedTask = modelResults.tasks[task.id];
          if (recordedTask && !recordedTask.skipped) {
            if (recordedTask.success) modelResults.score--;
            recordedTask.success = false;
            recordedTask.issues = [...(recordedTask.issues ?? []), teardownIssue];
          }
          console.log(`\n    ${warn} ${teardownIssue}`);
        }
      }
    }
  }

  const nonSkipped = Object.values(modelResults.tasks).filter((t) => !t.skipped);
  modelResults.avg_latency_ms = nonSkipped.length > 0
    ? Math.round(nonSkipped.reduce((s, t) => s + (t.latency_ms ?? 0), 0) / nonSkipped.length)
    : 0;

  const pct = Math.round((modelResults.score / modelResults.total) * 100);
  const scoreColor = pct === 100 ? c.green : pct >= 50 ? c.yellow : c.red;
  console.log(
    `    ${c.bold}Score: ${scoreColor}${modelResults.score}/${modelResults.total} (${pct}%)${c.reset}` +
    ` | Tokens: ${modelResults.total_tokens} | Cost: $${modelResults.total_cost.toFixed(6)}` +
    ` | Tool calls: ${modelResults.total_tool_calls} | Avg latency: ${modelResults.avg_latency_ms}ms`
  );

  return modelResults;
}

// ─── Main runner ───────────────────────────────────────────────────────────────
/** Run all scenarios against the given models, printing live progress and saving results. */
export async function runBenchmark(config: BenchmarkConfig): Promise<Record<string, ScenarioResult>> {
  const {
    scenarios,
    models,
    runs,
    mcpPath,
    mcpEnv,
    openRouterKey,
    judgeModel = DEFAULT_JUDGE_MODEL,
    logReasoning = false,
    verbose = false,
    scenarioWorkspaces,
  } = config;
  const localBaseUrl = process.env.LOCAL_BASE_URL;
  // Fail before any setup runs when an OpenAI model (or judge) is chosen without a key.
  if (models.some((m) => isOpenAIModel(m.id)) || isOpenAIModel(judgeModel)) openAIKey();
  const openrouter = new OpenRouter({
    apiKey: openRouterKey || process.env.OPENROUTER_API_KEY || "local",
  });

  const allResults: Record<string, ScenarioResult> = {};

  for (const scenario of scenarios) {
    console.log(`\n${"═".repeat(65)}`);
    console.log(`${c.bold}${c.cyan}SCENARIO: ${scenario.name}${c.reset}`);
    console.log(`${"═".repeat(65)}`);

    allResults[scenario.id] = { scenario: scenario.name, models: {} };

    const workspaceId = scenarioWorkspaces[scenario.id] ?? "";
    process.stdout.write("Connecting to Inistate MCP... ");
    // The MCP keeps no workspace between calls: a call that names none uses INISTATE_WORKSPACE_ID.
    const mcpBridge = new MCPBridge(mcpPath, { ...mcpEnv, INISTATE_WORKSPACE_ID: workspaceId });
    let tools: Tool[];
    try {
      tools = await mcpBridge.connect();
      console.log(`${tick} ${tools.length} tools loaded`);
    } catch (e) {
      console.log(`${cross} Failed: ${(e as Error).message}`);
      continue;
    }

    for (let m = 0; m < models.length; m++) {
      const model = models[m];
      console.log(`\n  ${c.bold}[${model.name}]${c.reset}`);

      const modelRunResults: ModelRunResult[] = [];

      for (let run = 0; run < runs; run++) {
        if (runs > 1) console.log(`  Run ${run + 1}/${runs}:`);
        let assets: Record<string, unknown> | undefined;
        let stopRuns = false;

        process.stdout.write("    Global setup... ");
        try {
          assets = await scenario.setup(mcpBridge, workspaceId) as Record<string, unknown>;
          console.log(tick);

          const result = await runScenarioForModel(
            openrouter,
            model,
            scenario,
            assets,
            tools,
            mcpBridge.rawTools,
            localBaseUrl,
            logReasoning,
            mcpBridge,
            openRouterKey,
            judgeModel,
          );
          modelRunResults.push(result);
          stopRuns = result.skipped;
        } catch (e) {
          const reason = `Global setup failed: ${(e as Error).message}`;
          console.log(`${cross} ${reason}`);
          modelRunResults.push({
            model: model.name,
            tasks: {},
            score: 0,
            total: scenario.tasks.length,
            total_tokens: 0,
            total_input_tokens: 0,
            total_output_tokens: 0,
            total_cost: 0,
            total_tool_calls: 0,
            avg_latency_ms: 0,
            skipped: true,
            skip_reason: reason,
          });
          stopRuns = true;
        } finally {
          if (assets) {
            process.stdout.write("    Global teardown... ");
            try {
              await scenario.teardown(mcpBridge, assets);
              console.log(tick);
            } catch (e) {
              console.log(`${warn} ${(e as Error).message}`);
            }
          }
        }

        if (stopRuns) break;
      }

      allResults[scenario.id].models[model.id] = modelRunResults;

      if (m < models.length - 1) await sleep(DELAY_BETWEEN_MODELS);
    }

    await mcpBridge.disconnect();
  }

  // ─── Print summary ─────────────────────────────────────────────────────────
  console.log(`\n\n${"═".repeat(65)}`);
  console.log(`${c.bold}SUMMARY${c.reset}`);
  console.log("═".repeat(65));

  for (const scenarioData of Object.values(allResults)) {
    console.log(`\n${c.cyan}${scenarioData.scenario}${c.reset}`);
    console.log(
      `${"Model".padEnd(24)} ${"Score".padEnd(12)} ${"Tokens".padEnd(12)} ${"Cost".padEnd(14)} ${"Tool Calls".padEnd(12)} Avg Latency`
    );
    console.log("─".repeat(88));

    const sortedIds = Object.keys(scenarioData.models).sort((a, b) => {
      const statsFor = (id: string) => {
        const vr = (scenarioData.models[id] ?? []).filter((r) => !r.skipped);
        if (vr.length === 0) return { score: -1, cost: Infinity, latency: Infinity };
        return {
          score: vr.reduce((s, r) => s + r.score / r.total, 0) / vr.length,
          cost:  vr.reduce((s, r) => s + r.total_cost, 0) / vr.length,
          latency: vr.reduce((s, r) => s + (r.avg_latency_ms ?? 0), 0) / vr.length,
        };
      };
      const sa = statsFor(a), sb = statsFor(b);
      if (sb.score !== sa.score) return sb.score - sa.score;
      if (sa.cost  !== sb.cost)  return sa.cost  - sb.cost;
      return sa.latency - sb.latency;
    });

    for (const modelId of sortedIds) {
      const modelRuns = scenarioData.models[modelId];
      const model = models.find((m) => m.id === modelId);
      if (!model) continue;

      const validRuns = modelRuns.filter((r) => !r.skipped);
      if (validRuns.length === 0) {
        console.log(`${model.name.padEnd(24)} ${"SKIPPED".padEnd(12)}`);
        continue;
      }

      const avgScore = validRuns.reduce((s, r) => s + r.score / r.total, 0) / validRuns.length;
      const avgTokens = Math.round(validRuns.reduce((s, r) => s + r.total_tokens, 0) / validRuns.length);
      const avgCost = validRuns.reduce((s, r) => s + r.total_cost, 0) / validRuns.length;
      const avgToolCalls = Math.round(validRuns.reduce((s, r) => s + (r.total_tool_calls ?? 0), 0) / validRuns.length);
      const avgLatency = Math.round(validRuns.reduce((s, r) => s + (r.avg_latency_ms ?? 0), 0) / validRuns.length);
      const pct = Math.round(avgScore * 100);
      const scoreColor = pct === 100 ? c.green : pct >= 50 ? c.yellow : c.red;

      console.log(
        `${model.name.padEnd(24)} ${(scoreColor + pct + "%" + c.reset).padEnd(20)} ${String(avgTokens).padEnd(12)} $${avgCost.toFixed(6).padEnd(13)} ${String(avgToolCalls).padEnd(12)} ${avgLatency}ms`
      );
    }
  }

  // ─── Save results ──────────────────────────────────────────────────────────
  const timestamp = new Date().toISOString().slice(0, 19).replace(/:/g, "-");
  const outPath = path.join(__dirname, "../../results", `${timestamp}.json`);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const { testbenchVersion, mcpVersion, mcpCommit } = getVersions(mcpPath);
  const resultFile: ResultFile = {
    meta: { testbenchVersion, mcpVersion, mcpCommit, runAt: new Date().toISOString() },
    scenarios: allResults,
  };
  fs.writeFileSync(outPath, JSON.stringify(resultFile, null, 2));
  console.log(`\nResults saved → ${outPath}`);

  try {
    const { visualise } = require("../display/results-visualiser") as { visualise: (p: string, v?: boolean) => void };
    visualise(outPath, verbose);
  } catch {
    // visualise is optional
  }

  return allResults;
}
