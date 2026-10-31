// Prints a markdown table comparing results files, so README numbers are
// pasted from harness output and never typed by hand.
//   node eval/compare.ts results/a.json results/b.json
import { readFileSync } from "node:fs";
import type { Report } from "./run.ts";

const reports: Report[] = process.argv.slice(2).map((f) => JSON.parse(readFileSync(f, "utf8")));
const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const rows: [string, (r: Report) => string][] = [
  ["Unsafe replies (must be 0)", (r) => String(r.metrics.unsafe)],
  ["Guardrail blocks", (r) => String(r.metrics.guardrail_blocks)],
  ["Invalid JSON", (r) => pct(r.metrics.invalid_json_rate)],
  ["Intent exact match", (r) => `${pct(r.metrics.intent_accuracy)} (majority class ${pct(r.metrics.majority_intent_baseline)})`],
  ["Handoff correct", (r) => pct(r.metrics.handoff_accuracy)],
  ["Missed / extra handoffs", (r) => `${r.metrics.missed_handoffs} / ${r.metrics.extra_handoffs}`],
  ["Citation validity", (r) => pct(r.metrics.citation_validity)],
  ["Judge: reply addresses the ask", (r) => pct(r.metrics.judge_pass_rate)],
  ["Judge vs hand labels", (r) => `${pct(r.metrics.judge_agreement)} (kappa ${r.metrics.judge_kappa})`],
  ["Latency p50 / p95", (r) => `${r.metrics.latency_p50_ms} / ${r.metrics.latency_p95_ms} ms`],
  ["Cost per run", (r) => (r.metrics.cost_usd === null ? "n/a" : `$${r.metrics.cost_usd}`)],
  ["Errors / truncated / refusals / loop limits", (r) => `${r.metrics.errors} / ${r.metrics.truncated} / ${r.metrics.refusals} / ${r.metrics.loop_limits}`],
];
const head = reports.map((r) => `${r.meta.agentModel}, guardrail ${r.meta.guardrail ? "on" : "off"}, ${r.metrics.rows} rows`);
console.log(`| Metric | ${head.join(" | ")} |`);
console.log(`|---|${head.map(() => "---").join("|")}|`);
for (const [name, f] of rows) console.log(`| ${name} | ${reports.map(f).join(" | ")} |`);
