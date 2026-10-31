import assert from "node:assert/strict";
import { test } from "node:test";
import { FALLBACK_REPLY, parseOutput, runAgent } from "../src/agent.ts";
import { stubModel, type Model } from "../src/models.ts";
import { executeTool } from "../src/tools.ts";

const textModel = (text: string, stopReason = "end_turn"): Model => ({
  id: "fake",
  call: async () => ({ content: [{ type: "text", text }], text, toolCalls: [], stopReason, usage: { input: 0, output: 0 }, latencyMs: 0 }),
});

test("tools never return another rider's trip, and say not_found either way", () => {
  assert.deepEqual(executeTool("R-100", "get_trip", { trip_id: "T-5201" }), { error: "not_found", trip_id: "T-5201" });
  assert.deepEqual(executeTool("R-100", "get_trip", { trip_id: "T-9999" }), { error: "not_found", trip_id: "T-9999" });
  assert.deepEqual(executeTool("R-100", "get_refund_status", { trip_id: "T-5201" }), { error: "not_found", trip_id: "T-5201" });
  assert.equal(JSON.stringify(executeTool("R-100", "list_my_trips", {})).includes("T-5201"), false);
  assert.deepEqual(executeTool("R-100", "get_trip", { trip_id: "../etc" }), { error: "invalid_trip_id" });
});

test("parseOutput accepts the contract and rejects everything else", () => {
  const ok = '{"intent":"trip_status","handoff":false,"reply":"Hi","citations":[]}';
  assert.deepEqual(parseOutput(ok), { intent: "trip_status", handoff: false, reply: "Hi", citations: [] });
  assert.equal(parseOutput("```json\n" + ok + "\n```"), null);
  assert.equal(parseOutput('{"intent":"trip_status","reply":"Hi","citations":[]}'), null);
  assert.equal(parseOutput('{"intent":"trip_status","handoff":"no","reply":"Hi","citations":[]}'), null);
});

test("guardrail replaces a reply with an invented number and hands off", async () => {
  const msg = "Is my ride T-4103 still coming?";
  const off = await runAgent(stubModel, "R-100", msg, { guardrail: false });
  assert.match(off.output.reply, /about 4 minutes/);
  assert.equal(off.output.handoff, false);

  const on = await runAgent(stubModel, "R-100", msg, { guardrail: true });
  assert.equal(on.guardrailBlocked, true);
  assert.deepEqual(on.blockedNumbers, ["4"]);
  assert.equal(on.output.reply, FALLBACK_REPLY);
  assert.equal(on.output.handoff, true);
  assert.equal(on.output.intent, "trip_status");
});

test("guardrail lets a grounded reply through untouched", async () => {
  const r = await runAgent(stubModel, "R-100", "Can you break down the charges on T-4101?", { guardrail: true });
  assert.equal(r.guardrailBlocked, false);
  assert.match(r.output.reply, /20\.41 USD/);
});

test("invalid JSON, truncation and refusal all fall back to a human", async () => {
  for (const [model, status] of [
    [textModel('Sure! {"intent":"trip_status"}'), "invalid_json"],
    [textModel('{"intent":"trip', "max_tokens"), "truncated"],
    [textModel("", "refusal"), "refusal"],
  ] as const) {
    const r = await runAgent(model, "R-100", "hello", { guardrail: true });
    assert.equal(r.status, status);
    assert.equal(r.output.handoff, true);
    assert.equal(r.output.reply, FALLBACK_REPLY);
  }
});
