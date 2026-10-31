// Post-model guardrail: every number in the reply must appear in a tool result
// from this conversation or in the customer's own message. Prices, dates, times,
// ids and durations are all "numbers" here.

// English, Spanish and Portuguese month names, in calendar order.
const MONTH_NAMES = [
  "jan(?:uary)?|enero|janeiro",
  "feb(?:ruary)?|febrero|fevereiro",
  "mar(?:ch)?|marzo|março",
  "apr(?:il)?|abril",
  "may|mayo|maio",
  "june?|junio|junho",
  "july?|julio|julho",
  "aug(?:ust)?|agosto",
  "sep(?:t(?:ember)?)?|septiembre|setembro",
  "oct(?:ober)?|octubre|outubro",
  "nov(?:ember)?|noviembre|novembro",
  "dec(?:ember)?|diciembre|dezembro",
];
const MONTH = `(${MONTH_NAMES.join("|")})\\.?`;
const monthNumber = (name: string) => MONTH_NAMES.findIndex((p) => new RegExp(`^(?:${p})$`, "i").test(name)) + 1;
const YEAR = String.raw`(?:,?\s+(?:de\s+)?(\d{4})\b)?`;

// "$18.40" -> 18.4, "08:15" -> 8:15, "6:18 PM" -> 18:18, "T-4103" -> 4103, "5-7" -> 5 and 7.
// A date is one token: "2026-10-29", "October 29", "29 de octubre", "10/29" -> date:10/29
// (plus the year, when there is one). So the "20" in 2026-10-20 can't make an
// invented "20 USD" look grounded.
// ponytail: digit tokens only. Number words ("five"), bare ordinals ("the 29th")
// and derived numbers ("45% more") are not understood; they fail closed (blocked).
export function extractNumbers(text: string): Set<string> {
  const found = new Set<string>();
  const date = (month: number, day: string, year?: string) => {
    found.add(`date:${month}/${Number(day)}`);
    return ` ${year ?? ""} `;
  };
  const rest = text
    .replace(/\b(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}:\d{2}))?/g, (_, y: string, m: string, d: string, time?: string) => date(Number(m), d, y) + (time ?? ""))
    .replace(new RegExp(String.raw`\b${MONTH}\s+(\d{1,2})(?:st|nd|rd|th)?\b${YEAR}`, "gi"), (_, mon: string, d: string, y?: string) => date(monthNumber(mon), d, y))
    .replace(new RegExp(String.raw`\b(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+|de\s+)?${MONTH}${YEAR}`, "gi"), (_, d: string, mon: string, y?: string) => date(monthNumber(mon), d, y))
    .replace(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?\b/g, (_, a: string, b: string, y?: string) => (Number(a) > 12 ? date(Number(b), a, y) : date(Number(a), b, y)))
    .replace(/\b(\d{1,2}):(\d{2})\s*([ap])\.?m\b\.?/gi, (_, h: string, m: string, ap: string) => `${(Number(h) % 12) + (ap.toLowerCase() === "p" ? 12 : 0)}:${m}`);
  for (const token of rest.match(/\d+(?:[.:]\d+)*/g) ?? []) {
    // "18.40" -> "18.4", "08:05" -> "8:05"; anything else (like "1.2.3") stays as written.
    const [head, ...minutes] = token.split(":");
    found.add([/^\d+(\.\d+)?$/.test(head) ? String(Number(head)) : head, ...minutes].join(":"));
  }
  return found;
}

export function ungroundedNumbers(reply: string, sources: string[]): string[] {
  const allowed = new Set(sources.flatMap((s) => [...extractNumbers(s)]));
  return [...extractNumbers(reply)].filter((n) => !allowed.has(n));
}
