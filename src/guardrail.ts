// Post-model guardrail: every number in the reply must appear in a tool result
// from this conversation or in the customer's own message. Prices, dates, times,
// ids and durations are all "numbers" here.

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

// "$18.40" -> 18.4, "08:15" -> 8:15, "6:18 PM" -> 18:18, "T-4103" -> 4103, "5-7" -> 5 and 7.
// Dates count as one token ("2026-10-29", "October 29", "Oct 29, 2026" -> date:10/29),
// so the "20" in 2026-10-20 can't make an invented "20 USD" look grounded.
// ponytail: digit tokens only. Number words ("five") and derived numbers
// ("50% more" from a 1.5x multiplier) are out of reach; see README limits.
export function extractNumbers(text: string): Set<string> {
  const found = new Set<string>();
  const date = (month: number, day: string) => (found.add(`date:${month}/${Number(day)}`), " ");
  const rest = text
    .replace(/\b\d{4}-(\d{2})-(\d{2})(?:T(\d{2}:\d{2}))?/g, (_, m: string, d: string, time?: string) => date(Number(m), d) + (time ?? ""))
    .replace(
      /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b(?:,?\s+\d{4}\b)?/gi,
      (_, mon: string, d: string) => date(MONTHS.indexOf(mon.slice(0, 3).toLowerCase()) + 1, d),
    )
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
