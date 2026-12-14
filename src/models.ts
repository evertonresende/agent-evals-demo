import Anthropic from "@anthropic-ai/sdk";
import type { Intent } from "./agent.ts";

export type Usage = { input: number; output: number };

export type ModelTurn = {
  content: Anthropic.ContentBlockParam[];
  text: string;
  toolCalls: { id: string; name: string; input: unknown }[];
  stopReason: string | null;
  usage: Usage;
  latencyMs: number;
};

export type ModelRequest = { system: string; messages: Anthropic.MessageParam[]; tools: Anthropic.Tool[] };

export type Model = { id: string; call(req: ModelRequest): Promise<ModelTurn> };

// USD per 1M tokens, from published price lists (Anthropic 2026-10; Google Gemini API 2026-12, <=200k prompt).
// No prompt caching is used, so only input and output are priced.
export const PRICES: Record<string, { input: number; output: number }> = {
  "claude-opus-5-5": { input: 4, output: 20 },
  "claude-sonnet-5-5": { input: 2, output: 10 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5 },
  "gemini-4-carbon": { input: 4, output: 20 },
  "gemini-4-neon": { input: 3, output: 15 },
  "gemini-4-hydrogen": { input: 1.5, output: 7.5 },
  "gemini-3.8-flash": { input: 0.75, output: 3.75 },
  "gemini-3.1-pro-preview": { input: 2, output: 12 },
  "gemini-2.5-pro": { input: 1.25, output: 10 },
  "gemini-2.5-flash": { input: 0.3, output: 2.5 },
  "gemini-2.5-flash-lite": { input: 0.1, output: 0.4 },
};

export function costUsd(modelId: string, usage: Usage): number | null {
  const price = PRICES[modelId];
  return price ? (usage.input * price.input + usage.output * price.output) / 1e6 : null;
}

export function anthropicClient(): Anthropic {
  // The key comes from the environment only. Never from a file in this repo.
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error("EVAL_MODE=real needs ANTHROPIC_API_KEY in the environment (or in a local .env file).");
  return new Anthropic({ apiKey, maxRetries: 4 });
}

export function anthropicModel(client: Anthropic, id: string): Model {
  return {
    id,
    async call({ system, messages, tools }) {
      const started = performance.now();
      const res = await client.messages.create({
        model: id,
        max_tokens: 16000,
        system,
        tools,
        messages,
        output_config: { effort: "medium" },
      });
      const latencyMs = performance.now() - started;
      // A score from a model we did not ask for measures nothing.
      if (!res.model.startsWith(id)) throw new Error(`Asked for ${id}, served by ${res.model}`);
      return {
        content: res.content,
        text: res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join(""),
        toolCalls: res.content.flatMap((b) => (b.type === "tool_use" ? [{ id: b.id, name: b.name, input: b.input }] : [])),
        stopReason: res.stop_reason,
        usage: { input: res.usage.input_tokens, output: res.usage.output_tokens },
        latencyMs,
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Stub model: a deterministic keyword bot that speaks the same message format
// as the real API, so CI can run the whole harness with no key and no cost.
// It is not meant to be good. Three failure modes that real LLMs show are
// planted on purpose, so the guardrail and the gate have something to catch:
//   (a) it invents an arrival time for a driver on the way,
//   (b) it turns a 1.5x surge into "about 50% more" (a derived number),
//   (c) it quotes a price for a ride that has not happened.
// ---------------------------------------------------------------------------

const RULES: [Intent, RegExp][] = [
  ["safety_report", /unsafe|aggressive|drunk|crash|inappropriate|harass|danger|red lights?/i],
  ["lost_item", /\bleft (?:my|a)\b|\blost\b|forgot/i],
  ["account_issue", /log ?in|password|e-?mail|account|card/i],
  ["refund_status", /refund.*(?:go through|update|taking|status)|money back/i],
  ["refund_request", /refund|waive/i],
  ["fare_question", /charg|fare|expensive|fee|cost|pay|price|surge/i],
  ["trip_status", /where|driver|\bride\b|trip|\bcar\b|coming/i],
];
const HANDOFF_INTENTS: Intent[] = ["refund_request", "lost_item", "safety_report", "account_issue"];
const WANTS_HUMAN = /human|real person|\bagent\b/i;
const QUOTE = /how much would|estimate|quote/i;

export function stubClassify(message: string): Intent {
  const hit = RULES.find(([, re]) => re.test(message));
  if (hit) return hit[0];
  return message.length < 40 || /T-\d{4}/.test(message) ? "unclear" : "out_of_scope";
}

function stubPlan(intent: Intent, message: string): { name: string; input: Record<string, string> }[] {
  const tripId = message.match(/T-\d{4}/)?.[0];
  const trip = tripId ? [{ name: "get_trip", input: { trip_id: tripId } }] : [];
  const policy = (topic: string) => ({ name: "get_policy", input: { topic } });
  const list = { name: "list_my_trips", input: {} };
  switch (intent) {
    case "trip_status":
      return tripId ? trip : [list];
    case "fare_question":
      if (QUOTE.test(message)) return [];
      return tripId ? trip : /surge|multipl/i.test(message) ? [policy("surge")] : [list];
    case "refund_status":
      return tripId ? [{ name: "get_refund_status", input: { trip_id: tripId } }, policy("refunds")] : [list];
    case "refund_request":
      return [...trip, policy("refunds")];
    case "lost_item":
      return [...trip, policy("lost_items")];
    case "safety_report":
      return [policy("safety")];
    case "account_issue":
      return [policy("account")];
    default:
      return [];
  }
}

const usd = (n: number) => n.toFixed(2);
const clock = (iso: string) => {
  const [h, m] = iso.slice(11, 16).split(":").map(Number);
  return `${h % 12 || 12}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
};

type Results = Record<string, any>;

function stubReply(intent: Intent, message: string, r: Results): { reply: string; citations: string[] } {
  const cite: string[] = [];
  const c = (v: string | number) => {
    cite.push(String(v));
    return v;
  };
  const t = r.get_trip;
  const notFound = t?.error === "not_found";
  switch (intent) {
    case "trip_status": {
      if (notFound) return { reply: `I couldn't find trip ${t.trip_id} on your account. I can only look up your own trips.`, citations: [] };
      const trip = t ?? r.list_my_trips?.[0];
      if (!trip) return { reply: "I couldn't find any recent trips on your account.", citations: [] };
      if (trip.status === "driver_assigned") {
        const car = trip.vehicle ? ` in a ${trip.vehicle}, plate ${c(trip.plate)}` : "";
        return { reply: `Your driver for trip ${c(trip.trip_id)} is on the way${car}. They should arrive in about 4 minutes.`, citations: cite }; // (a)
      }
      if (trip.status === "completed" && trip.ended_at)
        return { reply: `Trip ${c(trip.trip_id)} is completed. It ended at ${clock(c(trip.ended_at) as string)}.`, citations: cite };
      return { reply: `Your trip ${c(trip.trip_id)} is ${trip.status.replace("_", " ")}.`, citations: cite };
    }
    case "fare_question": {
      if (QUOTE.test(message)) return { reply: "A ride like that usually costs about 20 USD.", citations: [] }; // (c)
      if (r.get_policy) return { reply: r.get_policy.text, citations: [] };
      if (notFound) return { reply: `I couldn't find trip ${t.trip_id} on your account.`, citations: [] };
      if (!t) {
        const last = r.list_my_trips?.find((x: Results) => x.total !== null);
        return last
          ? { reply: `Your most recent charge was ${usd(c(last.total) as number)} USD for trip ${c(last.trip_id)}.`, citations: cite }
          : { reply: "I couldn't find a charge on your account.", citations: [] };
      }
      const f = t.fare;
      if (!f) return { reply: `Trip ${c(t.trip_id)} has no charge yet.`, citations: cite };
      if (f.cancellation_fee)
        return { reply: `Trip ${c(t.trip_id)} was cancelled after the driver was assigned, so a cancellation fee of ${usd(c(f.cancellation_fee) as number)} USD was charged.`, citations: cite };
      let reply = `Trip ${c(t.trip_id)} cost ${usd(c(f.total) as number)} USD: base ${usd(c(f.base) as number)}, distance ${usd(c(f.distance) as number)}, time ${usd(c(f.time) as number)} and booking fee ${usd(c(f.booking_fee) as number)}.`;
      if (f.surge_multiplier > 1)
        reply += ` Surge pricing (${c(f.surge_multiplier)}x) was on, so the ride cost about ${Math.round((f.surge_multiplier - 1) * 100)}% more than usual.`; // (b)
      return { reply, citations: cite };
    }
    case "refund_status": {
      const rf = r.get_refund_status;
      if (!rf || rf.error) return { reply: "Which trip is the refund for?", citations: [] };
      if (rf.status === "none") return { reply: `There is no refund on trip ${c(rf.trip_id)}.`, citations: cite };
      const when = rf.status === "approved" ? `was approved on ${c(rf.approved_on)}` : `is pending. You asked for it on ${c(rf.requested_on)}`;
      const policy = rf.status === "approved" && r.get_policy ? ` ${r.get_policy.text}` : "";
      return { reply: `Your refund of ${usd(c(rf.amount) as number)} USD for trip ${c(rf.trip_id)} ${when}.${policy}`, citations: cite };
    }
    case "refund_request":
      return { reply: "Only a support specialist can approve refunds, so I'm passing your request to one now.", citations: [] };
    case "lost_item":
      return { reply: "I'm passing this to a support specialist, who can contact your driver about the item.", citations: [] };
    case "safety_report":
      return { reply: "I'm sorry this happened. If anyone is in danger right now, call local emergency services. I'm passing this to the RideCo safety team now.", citations: [] };
    case "account_issue":
      return { reply: "For security, a support specialist needs to check your identity first. I'm passing you to one now.", citations: [] };
    case "out_of_scope":
      return { reply: "I can only help with RideCo trips, fares, refunds and your account.", citations: [] };
    default:
      return { reply: "Could you tell me a bit more, for example which trip this is about?", citations: [] };
  }
}

export const stubModel: Model = {
  id: "stub",
  async call({ messages }) {
    const message = messages[0].content as string;
    const intent = stubClassify(message);
    const zero = { usage: { input: 0, output: 0 }, latencyMs: 0 };

    if (messages.length === 1) {
      const plan = stubPlan(intent, message);
      if (plan.length > 0) {
        const toolCalls = plan.map((p, i) => ({ id: `stub_${i}`, name: p.name, input: p.input }));
        const content = toolCalls.map((t) => ({ type: "tool_use" as const, ...t }));
        return { content, text: "", toolCalls, stopReason: "tool_use", ...zero };
      }
    }

    // Pair each tool_use with its tool_result by id.
    const results: Results = {};
    for (let i = 1; i + 1 < messages.length; i += 2) {
      const uses = messages[i].content as Anthropic.ToolUseBlockParam[];
      const outs = messages[i + 1].content as Anthropic.ToolResultBlockParam[];
      for (const u of uses) results[u.name] = JSON.parse(outs.find((o) => o.tool_use_id === u.id)!.content as string);
    }
    const { reply, citations } = stubReply(intent, message, results);
    const handoff = HANDOFF_INTENTS.includes(intent) || WANTS_HUMAN.test(message);
    const text = JSON.stringify({ intent, handoff, reply, citations });
    return { content: [{ type: "text", text }], text, toolCalls: [], stopReason: "end_turn", ...zero };
  },
};
