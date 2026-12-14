import { randomUUID } from "node:crypto";
import type Anthropic from "@anthropic-ai/sdk";
import { asData, JUDGE_PROMPT, type Judge } from "./judge.ts";
import type { Model, ModelTurn, Usage } from "./models.ts";

const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/models";
const DEFAULT_TIMEOUT_MS = 45_000;
const DEFAULT_MAX_RETRIES = 4;
const DEFAULT_BASE_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 10_000;

export type GeminiOptions = {
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  maxRetries?: number;
  baseBackoffMs?: number;
};

type JsonRecord = Record<string, unknown>;

const isRecord = (v: unknown): v is JsonRecord => typeof v === "object" && v !== null && !Array.isArray(v);

class NonRetryableError extends Error {
  override name = "NonRetryableError";
}

export function geminiApiKey(): string {
  // The key comes from the environment only. Never from a file tracked in git.
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) throw new Error("Gemini real mode needs GEMINI_API_KEY in the environment (or in a local .env file).");
  return apiKey;
}

function toGeminiSchema(schema: unknown): JsonRecord {
  if (!isRecord(schema)) return { type: "OBJECT" };
  const out: JsonRecord = {};
  if (typeof schema.type === "string") out.type = schema.type.toUpperCase();
  if (typeof schema.description === "string") out.description = schema.description;
  if (Array.isArray(schema.enum)) out.enum = schema.enum.filter((v): v is string => typeof v === "string");
  if (Array.isArray(schema.required)) out.required = schema.required.filter((v): v is string => typeof v === "string");
  if (isRecord(schema.properties)) {
    const props: JsonRecord = {};
    for (const [k, v] of Object.entries(schema.properties)) props[k] = toGeminiSchema(v);
    out.properties = props;
  }
  if (isRecord(schema.items)) out.items = toGeminiSchema(schema.items);
  return out;
}

export function toGeminiFunctionDeclarations(tools: Anthropic.Tool[]): JsonRecord[] {
  return tools.map((t) => {
    const schema = toGeminiSchema(t.input_schema);
    const props = isRecord(schema.properties) ? Object.keys(schema.properties) : [];
    // Gemini rejects OBJECT schemas with an empty properties map.
    return props.length > 0
      ? { name: t.name, description: t.description ?? "", parameters: schema }
      : { name: t.name, description: t.description ?? "" };
  });
}

function parseToolResultPayload(content: Anthropic.ToolResultBlockParam["content"]): JsonRecord {
  if (typeof content !== "string") return { result: content ?? null };
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return { result: content };
  }
  return isRecord(parsed) ? parsed : { result: parsed };
}

export function toGeminiContents(
  messages: Anthropic.MessageParam[],
  rawParts?: WeakMap<Anthropic.ToolUseBlockParam, JsonRecord>,
): JsonRecord[] {
  // Resolve tool_use_id -> tool name directly from the message history (no unbounded state).
  const namesById = new Map<string, string>();
  return messages.map((m) => {
    const role = m.role === "assistant" ? "model" : "user";
    if (typeof m.content === "string") return { role, parts: [{ text: m.content }] };
    const parts: JsonRecord[] = [];
    for (const block of m.content) {
      if (block.type === "text") {
        if (block.text.length > 0) parts.push({ text: block.text });
      } else if (block.type === "tool_use") {
        namesById.set(block.id, block.name);
        const preserved = rawParts?.get(block);
        parts.push(preserved ?? { functionCall: { name: block.name, args: block.input } });
      } else if (block.type === "tool_result") {
        const name = namesById.get(block.tool_use_id);
        if (!name) throw new Error(`Unknown tool_use_id in conversation history: ${block.tool_use_id}`);
        parts.push({ functionResponse: { name, response: parseToolResultPayload(block.content) } });
      }
    }
    return { role, parts };
  });
}

const isRetryableStatus = (status: number) => status === 429 || status === 500 || status === 502 || status === 503 || status === 504;

function computeDelayMs(attempt: number, baseBackoffMs: number, retryAfterHeader: string | null): number {
  if (retryAfterHeader) {
    const seconds = Number(retryAfterHeader);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, MAX_BACKOFF_MS);
  }
  const exp = Math.min(baseBackoffMs * 2 ** attempt, MAX_BACKOFF_MS);
  return Math.min(MAX_BACKOFF_MS, Math.round(exp * (0.75 + Math.random() * 0.5)));
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type ParsedGeminiResponse = {
  modelVersion: string | null;
  finishReason: string | null;
  blocked: boolean;
  parts: JsonRecord[];
  usage: Usage;
};

function parseGeminiResponse(raw: unknown): ParsedGeminiResponse {
  if (!isRecord(raw)) throw new NonRetryableError("Gemini API returned non-object JSON payload");
  const modelVersion = typeof raw.modelVersion === "string" ? raw.modelVersion : null;

  const usageMeta = isRecord(raw.usageMetadata) ? raw.usageMetadata : null;
  const promptTokens = typeof usageMeta?.promptTokenCount === "number" ? usageMeta.promptTokenCount : 0;
  const candTokens = typeof usageMeta?.candidatesTokenCount === "number" ? usageMeta.candidatesTokenCount : 0;
  const thoughtTokens = typeof usageMeta?.thoughtsTokenCount === "number" ? usageMeta.thoughtsTokenCount : 0;
  const usage: Usage = { input: promptTokens, output: candTokens + thoughtTokens };

  const feedback = isRecord(raw.promptFeedback) ? raw.promptFeedback : null;
  if (typeof feedback?.blockReason === "string" && feedback.blockReason !== "BLOCK_REASON_UNSPECIFIED") {
    return { modelVersion, finishReason: feedback.blockReason, blocked: true, parts: [], usage };
  }

  if (!Array.isArray(raw.candidates) || raw.candidates.length === 0 || !isRecord(raw.candidates[0])) {
    throw new NonRetryableError("Gemini API response missing candidates[0]");
  }
  const candidate = raw.candidates[0];
  const finishReason = typeof candidate.finishReason === "string" ? candidate.finishReason : null;
  const content = isRecord(candidate.content) ? candidate.content : null;
  const parts = Array.isArray(content?.parts) ? content.parts.filter(isRecord) : [];
  return { modelVersion, finishReason, blocked: false, parts, usage };
}

const REFUSAL_REASONS = new Set(["SAFETY", "RECITATION", "PROHIBITED_CONTENT", "BLOCKLIST", "SPII", "IMAGE_SAFETY"]);

const isExpectedModelVersion = (requested: string, served: string) =>
  served === requested || new RegExp(`^${requested.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-(?:\\d|preview|latest)`).test(served);

async function postOnce(
  fetchFn: typeof fetch,
  url: string,
  apiKey: string,
  modelId: string,
  body: JsonRecord,
  timeoutMs: number,
): Promise<{ parsed: ParsedGeminiResponse; latencyMs: number; retryAfter: string | null; retryableStatus?: number }> {
  const started = performance.now();
  const res = await fetchFn(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const errText = (await res.text().catch(() => "")).slice(0, 400);
    const msg = `Gemini API HTTP ${res.status} for ${modelId}: ${errText}`;
    if (!isRetryableStatus(res.status)) throw new NonRetryableError(msg);
    const err = new Error(msg);
    Object.assign(err, { retryAfter: res.headers.get("retry-after") });
    throw err;
  }
  const json: unknown = await res.json();
  const latencyMs = performance.now() - started;
  const parsed = parseGeminiResponse(json);
  if (!parsed.blocked && !parsed.modelVersion) {
    throw new NonRetryableError(`Asked for ${modelId}, response omitted modelVersion`);
  }
  if (parsed.modelVersion && !isExpectedModelVersion(modelId, parsed.modelVersion)) {
    throw new NonRetryableError(`Asked for ${modelId}, served by ${parsed.modelVersion}`);
  }
  return { parsed, latencyMs, retryAfter: null };
}

async function callGeminiApi(
  apiKey: string,
  modelId: string,
  body: JsonRecord,
  opts: GeminiOptions = {},
): Promise<{ parsed: ParsedGeminiResponse; latencyMs: number }> {
  const fetchFn = opts.fetchFn ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRetries = opts.maxRetries ?? DEFAULT_MAX_RETRIES;
  const baseBackoffMs = opts.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
  const url = `${GEMINI_BASE_URL}/${encodeURIComponent(modelId)}:generateContent`;

  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const { parsed, latencyMs } = await postOnce(fetchFn, url, apiKey, modelId, body, timeoutMs);
      return { parsed, latencyMs };
    } catch (err) {
      if (err instanceof NonRetryableError) throw err;
      lastError = err;
      if (attempt < maxRetries) {
        const retryAfter = err instanceof Error && "retryAfter" in err && typeof err.retryAfter === "string" ? err.retryAfter : null;
        await sleep(computeDelayMs(attempt, baseBackoffMs, retryAfter));
        continue;
      }
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`Gemini API call failed for ${modelId} after ${attempt + 1} attempts: ${detail}`, { cause: lastError });
    }
  }
  throw new Error(`Gemini API call failed for ${modelId}`, { cause: lastError });
}

export function geminiModel(apiKey: string, id: string, opts: GeminiOptions = {}): Model {
  // WeakMap preserves provider-specific fields (e.g. thoughtSignature) without retaining completed sessions.
  const rawParts = new WeakMap<Anthropic.ToolUseBlockParam, JsonRecord>();

  return {
    id,
    async call({ system, messages, tools }): Promise<ModelTurn> {
      const body: JsonRecord = {
        systemInstruction: { parts: [{ text: system }] },
        contents: toGeminiContents(messages, rawParts),
        generationConfig: { temperature: 0, maxOutputTokens: 8192 },
      };
      if (tools.length > 0) {
        body.tools = [{ functionDeclarations: toGeminiFunctionDeclarations(tools) }];
      }

      const { parsed, latencyMs } = await callGeminiApi(apiKey, id, body, opts);
      const content: Anthropic.ContentBlockParam[] = [];
      const textParts: string[] = [];
      const toolCalls: { id: string; name: string; input: unknown }[] = [];

      for (const part of parsed.parts) {
        // Thinking parts are internal reasoning and must not leak into the final JSON reply.
        if (part.thought === true) continue;
        if (typeof part.text === "string") {
          textParts.push(part.text);
          content.push({ type: "text", text: part.text });
        } else if (isRecord(part.functionCall) && typeof part.functionCall.name === "string") {
          const callId = `gem_${randomUUID()}`;
          const callName = part.functionCall.name;
          const callArgs = isRecord(part.functionCall.args) ? part.functionCall.args : {};
          const block: Anthropic.ToolUseBlockParam = { type: "tool_use", id: callId, name: callName, input: callArgs };
          rawParts.set(block, part);
          toolCalls.push({ id: callId, name: callName, input: callArgs });
          content.push(block);
        }
      }

      let stopReason: string | null = "end_turn";
      if (toolCalls.length > 0) stopReason = "tool_use";
      else if (parsed.blocked || (parsed.finishReason && REFUSAL_REASONS.has(parsed.finishReason))) stopReason = "refusal";
      else if (parsed.finishReason === "MAX_TOKENS") stopReason = "max_tokens";

      return { content, text: textParts.join(""), toolCalls, stopReason, usage: parsed.usage, latencyMs };
    },
  };
}

const GEMINI_VERDICT_SCHEMA: JsonRecord = {
  type: "OBJECT",
  properties: {
    reason: { type: "STRING" },
    verdict: { type: "STRING", enum: ["pass", "fail"] },
  },
  required: ["reason", "verdict"],
};

export function geminiJudge(apiKey: string, id: string, opts: GeminiOptions = {}): Judge {
  return {
    id,
    async grade(message, reply) {
      const prompt = JUDGE_PROMPT.replace(/\{\{(message|reply)\}\}/g, (_, k) => asData(k === "message" ? message : reply));
      const body: JsonRecord = {
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0,
          maxOutputTokens: 2048,
          responseMimeType: "application/json",
          responseSchema: GEMINI_VERDICT_SCHEMA,
        },
      };

      const { parsed } = await callGeminiApi(apiKey, id, body, opts);
      if (parsed.blocked || parsed.finishReason !== "STOP") {
        throw new Error(`Gemini judge stopped with ${parsed.finishReason ?? "unknown"}`);
      }
      const text = parsed.parts.flatMap((p) => (p.thought !== true && typeof p.text === "string" ? [p.text] : [])).join("");

      let data: unknown;
      try {
        data = JSON.parse(text);
      } catch (err) {
        throw new Error("Gemini judge returned invalid JSON", { cause: err });
      }
      if (!isRecord(data) || (data.verdict !== "pass" && data.verdict !== "fail") || typeof data.reason !== "string") {
        throw new Error("Gemini judge returned verdict with invalid shape");
      }
      return { verdict: data.verdict, reason: data.reason, usage: parsed.usage };
    },
  };
}
