// OpenAI's Responses API, used for the model under test. Chat Completions refuses function tools on
// OpenAI's reasoning models unless reasoning is switched off, which would bench a weaker model.

import type { RawMcpTool } from "../types";

export interface ResponsesToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

interface ResponsesOutputItem {
  type: string;
  call_id?: string;
  name?: string;
  arguments?: string;
  content?: Array<{ type: string; text?: string; refusal?: string }>;
}

export interface ResponsesResult {
  status?: string;
  error?: { message?: string } | null;
  incomplete_details?: { reason?: string } | null;
  output?: ResponsesOutputItem[];
  usage?: { input_tokens?: number; output_tokens?: number };
}

/** MCP tools as Responses function tools. strict is off: the MCP's schemas have optional fields. */
export function responsesTools(rawTools: RawMcpTool[]): unknown[] {
  return rawTools.map((t) => ({
    type: "function",
    name: t.name,
    description: t.description ?? t.name,
    parameters: (t.inputSchema as Record<string, unknown>) ?? { type: "object", properties: {} },
    strict: false,
  }));
}

/** One request. Nothing is stored at OpenAI, so the reasoning comes back encrypted, to be sent on. */
export function responsesRequestBody(modelId: string, instructions: string, input: unknown[], tools: unknown[]): string {
  return JSON.stringify({
    model: modelId,
    instructions,
    input,
    tools,
    tool_choice: "auto",
    store: false,
    include: ["reasoning.encrypted_content"],
  });
}

/** The text and tool calls of a response. */
export function readResponse(data: ResponsesResult): { text: string; toolCalls: ResponsesToolCall[] } {
  const output = data.output ?? [];
  return {
    text: output
      .filter((o) => o.type === "message")
      .flatMap((o) => o.content ?? [])
      .map((p) => p.text ?? p.refusal ?? "")
      .join(""),
    toolCalls: output
      .filter((o) => o.type === "function_call")
      .map((o) => ({
        id: o.call_id ?? "",
        type: "function" as const,
        function: { name: o.name ?? "", arguments: o.arguments ?? "{}" },
      })),
  };
}
