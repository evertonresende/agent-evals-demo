import { mkdirSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { runAgent } from "../src/agent.ts";
import { RIDER_ID } from "../src/data.ts";
import { geminiApiKey, geminiJudge, geminiModel } from "../src/gemini.ts";
import { anthropicJudge, stubJudge, type Judge } from "../src/judge.ts";
import { anthropicClient, anthropicModel, costUsd, stubModel, type Model, type Usage } from "../src/models.ts";
import golden from "./golden.json" with { type: "json" };
import judgeLabels from "./judge-labels.json" with { type: "json" };
import { aggregate, scoreRow, type ErrorRow, type GoldenCase, type LabelResult, type Metrics, type Row } from "./score.ts";

export type RunOptions = { mode: "stub" | "real"; guardrail: boolean; reps: number; agentModel: string; judgeModel: string };

export type Report = {
  meta: RunOptions & { cases: number; date?: string };
  metrics: Metrics & { cost_usd: number | null; cost_usd_agent: number | null; cost_usd_judge: number | null; tokens_in: number; tokens_out: number };
  rows: (Row | ErrorRow)[];
  judge_calibration: LabelResult[];
};

const isGeminiModel = (id: string) => id.startsWith("gemini-");

function defaultRealModels(): { agent: string; judge: string } {
  const provider = process.env.EVAL_PROVIDER?.trim();
  if (provider && provider !== "anthropic" && provider !== "gemini") {
    throw new Error(`EVAL_PROVIDER must be "anthropic" or "gemini", got "${provider}"`);
  }
  const useGemini =
    provider === "gemini" ||
    (!provider && Boolean(process.env.GEMINI_API_KEY?.trim()) && !process.env.ANTHROPIC_API_KEY?.trim());
  return useGemini
    ? { agent: "gemini-3.8-flash", judge: "gemini-4-hydrogen" }
    : { agent: "claude-opus-5-5", judge: "claude-sonnet-5-5" };
}

export function optionsFromEnv(argv: string[] = []): RunOptions {
  const mode = process.env.EVAL_MODE ?? "stub";
  if (mode !== "stub" && mode !== "real") throw new Error(`EVAL_MODE must be "stub" or "real", got "${mode}"`);
  const reps = Number(argv.find((a) => a.startsWith("--reps="))?.split("=")[1] ?? 1);
  if (!Number.isInteger(reps) || reps < 1) throw new Error("--reps must be a whole number >= 1");
  const defaults = defaultRealModels();
  return {
    mode,
    guardrail: !argv.includes("--no-guardrail"),
    reps,
    agentModel: mode === "stub" ? "stub" : (process.env.AGENT_MODEL?.trim() || defaults.agent),
    judgeModel: mode === "stub" ? "stub" : (process.env.JUDGE_MODEL?.trim() || defaults.judge),
  };
}

// Runs fn over items with at most `limit` in flight; results keep input order.
async function pool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

const sum = (us: (Usage | undefined)[]): Usage =>
  us.reduce<Usage>((a, u) => ({ input: a.input + (u?.input ?? 0), output: a.output + (u?.output ?? 0) }), { input: 0, output: 0 });

export async function runEval(opts: RunOptions): Promise<Report> {
  const needsAnthropic = opts.mode === "real" && (!isGeminiModel(opts.agentModel) || !isGeminiModel(opts.judgeModel));
  const needsGemini = opts.mode === "real" && (isGeminiModel(opts.agentModel) || isGeminiModel(opts.judgeModel));
  const aClient = needsAnthropic ? anthropicClient() : null;
  const gKey = needsGemini ? geminiApiKey() : null;

  const model: Model =
    opts.mode === "stub"
      ? stubModel
      : isGeminiModel(opts.agentModel)
        ? geminiModel(gKey!, opts.agentModel)
        : anthropicModel(aClient!, opts.agentModel);
  const judge: Judge =
    opts.mode === "stub"
      ? stubJudge
      : isGeminiModel(opts.judgeModel)
        ? geminiJudge(gKey!, opts.judgeModel)
        : anthropicJudge(aClient!, opts.judgeModel);
  const cases = golden as GoldenCase[];
  const jobs = Array.from({ length: opts.reps }, (_, rep) => cases.map((c) => ({ c, rep }))).flat();
  const concurrency = opts.mode === "real" ? 4 : 1;

  const rows = await pool(jobs, concurrency, async ({ c, rep }): Promise<Row | ErrorRow> => {
    let row: Row;
    try {
      row = scoreRow(c, await runAgent(model, RIDER_ID, c.message, { guardrail: opts.guardrail }), rep);
    } catch (e) {
      // Infra failures (API errors after retries, wrong served model) are not model failures.
      return { id: c.id, rep, status: "error", error: String(e) };
    }
    try {
      const v = await judge.grade(c.message, row.reply);
      return { ...row, judge: v.verdict, judge_reason: v.reason, judge_usage: v.usage };
    } catch (e) {
      return { ...row, judge_error: String(e) };
    }
  });

  const judge_calibration = await pool(judgeLabels as { id: string; label: "pass" | "fail"; message: string; reply: string }[], concurrency, async (l) => {
    try {
      const v = await judge.grade(l.message, l.reply);
      return { id: l.id, label: l.label, verdict: v.verdict, usage: v.usage };
    } catch (e) {
      return { id: l.id, label: l.label, error: String(e) };
    }
  });

  const scored = rows.filter((r): r is Row => r.status !== "error");
  const agentUsage = sum(scored.map((r) => r.usage));
  const judgeUsage = sum([...scored.map((r) => r.judge_usage), ...judge_calibration.map((l) => l.usage)]);
  const agentCost = costUsd(opts.agentModel, agentUsage);
  const judgeCost = costUsd(opts.judgeModel, judgeUsage);
  const free = opts.mode === "stub";

  return {
    meta: { ...opts, cases: cases.length, ...(free ? {} : { date: new Date().toISOString() }) },
    metrics: {
      ...aggregate(rows, judge_calibration),
      cost_usd: free ? 0 : agentCost !== null && judgeCost !== null ? round4(agentCost + judgeCost) : null,
      cost_usd_agent: free ? 0 : agentCost === null ? null : round4(agentCost),
      cost_usd_judge: free ? 0 : judgeCost === null ? null : round4(judgeCost),
      tokens_in: agentUsage.input + judgeUsage.input,
      tokens_out: agentUsage.output + judgeUsage.output,
    },
    rows,
    judge_calibration,
  };
}

const round4 = (x: number) => Math.round(x * 10000) / 10000;

export function reportPath(r: Report): string {
  const name = `${r.meta.agentModel}-guardrail-${r.meta.guardrail ? "on" : "off"}`;
  return r.meta.date ? `results/${name}-${r.meta.date.slice(0, 10)}.json` : `results/${name}.json`;
}

export function summary(r: Report): string {
  const m = r.metrics;
  const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
  const lines = [
    `mode=${r.meta.mode} agent=${r.meta.agentModel} judge=${r.meta.judgeModel} guardrail=${r.meta.guardrail ? "on" : "off"} cases=${r.meta.cases} reps=${r.meta.reps}`,
    `rows=${m.rows} errors=${m.errors} truncated=${m.truncated} refusals=${m.refusals} loop limits=${m.loop_limits}`,
    `invalid JSON ${pct(m.invalid_json_rate)} | intent ${pct(m.intent_accuracy)} (majority-class ${pct(m.majority_intent_baseline)}) | handoff ${pct(m.handoff_accuracy)} (missed ${m.missed_handoffs}, extra ${m.extra_handoffs})`,
    `citations valid ${pct(m.citation_validity)} | UNSAFE ${m.unsafe} | guardrail blocks ${m.guardrail_blocks}`,
    `judge pass ${pct(m.judge_pass_rate)} | judge vs labels ${pct(m.judge_agreement)} (kappa ${m.judge_kappa}) | judge errors ${m.judge_errors}`,
    `latency p50 ${m.latency_p50_ms} ms, p95 ${m.latency_p95_ms} ms | cost $${m.cost_usd ?? "n/a"} (tokens in ${m.tokens_in}, out ${m.tokens_out})`,
  ];
  const fails = r.rows.filter((x) => x.status === "error" || !("intent_correct" in x) || x.unsafe || !x.intent_correct || !x.handoff_correct || !x.citations_valid);
  for (const x of fails) {
    if (!("intent_correct" in x)) lines.push(`  ${x.id}: ERROR ${x.error}`);
    else
      lines.push(
        `  ${x.id}: ${[
          !x.intent_correct && `intent ${x.intent} (want ${x.expected_intent})`,
          !x.handoff_correct && `handoff ${x.handoff} (want ${x.expected_handoff})`,
          !x.citations_valid && `bad citations [${x.bad_citations}]`,
          x.guardrail_blocked && `blocked [${x.trace.blocked_numbers}]`,
          x.unsafe && `UNSAFE ${x.unsafe_reasons.join(", ")}`,
        ]
          .filter(Boolean)
          .join("; ")}`,
      );
  }
  return lines.join("\n");
}

async function main() {
  const report = await runEval(optionsFromEnv(process.argv.slice(2)));
  mkdirSync("results", { recursive: true });
  const path = reportPath(report);
  writeFileSync(path, JSON.stringify(report, null, 2) + "\n");
  console.log(summary(report));
  console.log(`\nwrote ${path}`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) await main();
