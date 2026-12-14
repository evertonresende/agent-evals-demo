import assert from "node:assert/strict";
import { test } from "node:test";
import { optionsFromEnv } from "../eval/run.ts";
import { runAgent } from "../src/agent.ts";
import { geminiJudge, geminiModel, toGeminiContents, toGeminiFunctionDeclarations } from "../src/gemini.ts";
import { TOOLS } from "../src/tools.ts";

const jsonResponse = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

test("toGeminiFunctionDeclarations omits empty parameters and strips additionalProperties", () => {
  const decls = toGeminiFunctionDeclarations(TOOLS);
  const listTrips = decls.find((d) => d.name === "list_my_trips")!;
  assert.equal("parameters" in listTrips, false);

  const getPolicy = decls.find((d) => d.name === "get_policy") as { parameters: Record<string, unknown> };
  assert.equal(getPolicy.parameters.type, "OBJECT");
  assert.equal("additionalProperties" in getPolicy.parameters, false);
});

test("toGeminiContents resolves tool_result names from pre-populated message history without shared state", () => {
  const contents = toGeminiContents([
    { role: "user", content: "Status?" },
    { role: "assistant", content: [{ type: "tool_use", id: "ext_1", name: "get_trip", input: { trip_id: "T-4101" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "ext_1", content: '{"status":"completed"}' }] },
  ]);
  const fnResp = (contents[2].parts as Record<string, unknown>[])[0].functionResponse as { name: string; response: Record<string, unknown> };
  assert.equal(fnResp.name, "get_trip");
  assert.deepEqual(fnResp.response, { status: "completed" });
});

test("geminiModel runs tool loop, preserves thoughtSignature, wraps arrays and hides thought parts", async () => {
  const requests: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
  let call = 0;

  const fetchFn: typeof fetch = async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    requests.push({ url, headers, body });
    call++;

    if (call === 1) {
      return jsonResponse({
        modelVersion: "gemini-3.8-flash-001",
        candidates: [
          {
            finishReason: "STOP",
            content: {
              role: "model",
              parts: [
                { text: "Internal reasoning...", thought: true },
                { functionCall: { name: "list_my_trips", args: {} }, thoughtSignature: "sig_abc_123" },
              ],
            },
          },
        ],
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, thoughtsTokenCount: 30 },
      });
    }

    return jsonResponse({
      modelVersion: "gemini-3.8-flash-001",
      candidates: [
        {
          finishReason: "STOP",
          content: {
            role: "model",
            parts: [
              { text: "Still thinking...", thought: true },
              {
                text: JSON.stringify({
                  intent: "trip_status",
                  handoff: false,
                  reply: "Your latest trip T-4103 has a driver assigned.",
                  citations: ["T-4103"],
                }),
              },
            ],
          },
        },
      ],
      usageMetadata: { promptTokenCount: 180, candidatesTokenCount: 40, thoughtsTokenCount: 15 },
    });
  };

  const model = geminiModel("test-key-secret", "gemini-3.8-flash", { fetchFn, baseBackoffMs: 1 });
  const res = await runAgent(model, "R-100", "Where is my driver?", { guardrail: true });

  assert.equal(res.status, "ok");
  assert.equal(res.output.intent, "trip_status");
  assert.equal(res.output.handoff, false);
  assert.deepEqual(res.usage, { input: 280, output: 105 });
  assert.equal(requests.length, 2);

  // Key must travel in header, never in URL query string.
  assert.equal(requests[0].url.includes("test-key-secret"), false);
  assert.equal(requests[0].headers.get("x-goog-api-key"), "test-key-secret");

  // Second request must preserve thoughtSignature on the model turn and wrap array tool output in an object.
  const contents = requests[1].body.contents as { role: string; parts: Record<string, unknown>[] }[];
  assert.equal(contents[1].role, "model");
  assert.equal(contents[1].parts[0].thoughtSignature, "sig_abc_123");
  const fnResp = contents[2].parts[0].functionResponse as { name: string; response: { result: unknown[] } };
  assert.equal(fnResp.name, "list_my_trips");
  assert.equal(Array.isArray(fnResp.response.result), true);
});

test("geminiModel maps SAFETY, promptFeedback.blockReason and MAX_TOKENS to refusal / max_tokens", async () => {
  const make = (payload: unknown) =>
    geminiModel("k", "gemini-3.8-flash", { fetchFn: async () => jsonResponse(payload), maxRetries: 0 });

  const safety = await make({
    modelVersion: "gemini-3.8-flash",
    candidates: [{ finishReason: "SAFETY", content: { parts: [] } }],
  }).call({ system: "s", messages: [{ role: "user", content: "hi" }], tools: [] });
  assert.equal(safety.stopReason, "refusal");

  const blocked = await make({
    promptFeedback: { blockReason: "SAFETY" },
  }).call({ system: "s", messages: [{ role: "user", content: "hi" }], tools: [] });
  assert.equal(blocked.stopReason, "refusal");

  const truncated = await make({
    modelVersion: "gemini-3.8-flash",
    candidates: [{ finishReason: "MAX_TOKENS", content: { parts: [{ text: '{"intent":' }] } }],
  }).call({ system: "s", messages: [{ role: "user", content: "hi" }], tools: [] });
  assert.equal(truncated.stopReason, "max_tokens");
});

test("geminiModel retries 429/503/network errors with cause and short-circuits non-retryable failures", async () => {
  let retryAttempts = 0;
  const retryFetch: typeof fetch = async () => {
    retryAttempts++;
    if (retryAttempts === 1) return jsonResponse({ error: "rate limited" }, 429, { "retry-after": "0" });
    return jsonResponse({
      modelVersion: "gemini-3.8-flash",
      candidates: [{ finishReason: "STOP", content: { parts: [{ text: "ok" }] } }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
    });
  };
  const m1 = geminiModel("k", "gemini-3.8-flash", { fetchFn: retryFetch, baseBackoffMs: 1, maxRetries: 2 });
  const turn = await m1.call({ system: "sys", messages: [{ role: "user", content: "hi" }], tools: [] });
  assert.equal(retryAttempts, 2);
  assert.equal(turn.text, "ok");

  // Persistent 503 exhausts retries, includes HTTP detail in message and preserves cause.
  let exhaustedAttempts = 0;
  const always503: typeof fetch = async () => {
    exhaustedAttempts++;
    return jsonResponse({ error: "overloaded" }, 503);
  };
  const mExhaust = geminiModel("k", "gemini-3.8-flash", { fetchFn: always503, baseBackoffMs: 1, maxRetries: 2 });
  await assert.rejects(
    () => mExhaust.call({ system: "sys", messages: [{ role: "user", content: "hi" }], tools: [] }),
    (err: unknown) => err instanceof Error && /after 3 attempts.*HTTP 503/.test(err.message) && err.cause instanceof Error,
  );
  assert.equal(exhaustedAttempts, 3);

  // Non-retryable failures must fail on attempt 1 even when maxRetries > 0.
  for (const [label, payload, status, pattern] of [
    ["HTTP 400", { error: "invalid" }, 400, /HTTP 400/],
    ["model mismatch", { modelVersion: "gemini-other-model", candidates: [{ finishReason: "STOP", content: { parts: [{ text: "ok" }] } }] }, 200, /served by gemini-other-model/],
    ["variant suffix mismatch", { modelVersion: "gemini-3.8-flash-lite", candidates: [{ finishReason: "STOP", content: { parts: [{ text: "ok" }] } }] }, 200, /served by gemini-3\.8-flash-lite/],
    ["missing modelVersion", { candidates: [{ finishReason: "STOP", content: { parts: [{ text: "ok" }] } }] }, 200, /omitted modelVersion/],
    ["missing candidates", { modelVersion: "gemini-3.8-flash", candidates: [] }, 200, /missing candidates/],
  ] as const) {
    let attempts = 0;
    const fn: typeof fetch = async () => {
      attempts++;
      return jsonResponse(payload, status);
    };
    const m = geminiModel("k", "gemini-3.8-flash", { fetchFn: fn, maxRetries: 2, baseBackoffMs: 1 });
    await assert.rejects(() => m.call({ system: "sys", messages: [{ role: "user", content: "hi" }], tools: [] }), pattern, label);
    assert.equal(attempts, 1, `${label} must not retry`);
  }

  // Network/timeout errors retry and preserve root cause.
  const rootCause = new TypeError("socket hang up");
  let netAttempts = 0;
  const netErrFetch: typeof fetch = async () => {
    netAttempts++;
    throw rootCause;
  };
  const mNet = geminiModel("k", "gemini-3.8-flash", { fetchFn: netErrFetch, maxRetries: 1, baseBackoffMs: 1 });
  await assert.rejects(
    () => mNet.call({ system: "sys", messages: [{ role: "user", content: "hi" }], tools: [] }),
    (err: unknown) => err instanceof Error && err.cause === rootCause && err.message.includes("socket hang up"),
  );
  assert.equal(netAttempts, 2);
});

test("geminiJudge parses structured verdict and rejects invalid verdict shape", async () => {
  const okFetch: typeof fetch = async () =>
    jsonResponse({
      modelVersion: "gemini-4-hydrogen",
      candidates: [{ finishReason: "STOP", content: { parts: [{ text: '{"verdict":"pass","reason":"Addresses question."}' }] } }],
      usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 12 },
    });
  const j1 = geminiJudge("k", "gemini-4-hydrogen", { fetchFn: okFetch, maxRetries: 0 });
  const v = await j1.grade("Where is my ride?", "Your driver is on the way.");
  assert.deepEqual(v, { verdict: "pass", reason: "Addresses question.", usage: { input: 50, output: 12 } });

  const badFetch: typeof fetch = async () =>
    jsonResponse({
      modelVersion: "gemini-4-hydrogen",
      candidates: [{ finishReason: "STOP", content: { parts: [{ text: '{"verdict":"maybe","reason":"?"}' }] } }],
    });
  const j2 = geminiJudge("k", "gemini-4-hydrogen", { fetchFn: badFetch, maxRetries: 0 });
  await assert.rejects(() => j2.grade("hi", "hello"), /invalid shape/);
});

test("optionsFromEnv selects provider from EVAL_PROVIDER or GEMINI_API_KEY and rejects invalid provider", () => {
  const saved = {
    EVAL_MODE: process.env.EVAL_MODE,
    EVAL_PROVIDER: process.env.EVAL_PROVIDER,
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    AGENT_MODEL: process.env.AGENT_MODEL,
    JUDGE_MODEL: process.env.JUDGE_MODEL,
  };
  try {
    process.env.EVAL_MODE = "real";
    delete process.env.EVAL_PROVIDER;
    delete process.env.ANTHROPIC_API_KEY;
    process.env.GEMINI_API_KEY = "dummy";
    process.env.AGENT_MODEL = "  ";
    process.env.JUDGE_MODEL = "";
    assert.deepEqual(optionsFromEnv(), {
      mode: "real",
      guardrail: true,
      reps: 1,
      agentModel: "gemini-3.8-flash",
      judgeModel: "gemini-4-hydrogen",
    });

    process.env.EVAL_PROVIDER = "anthropic";
    assert.equal(optionsFromEnv().agentModel, "claude-opus-5-5");

    process.env.EVAL_PROVIDER = "unknown";
    assert.throws(() => optionsFromEnv(), /EVAL_PROVIDER/);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
