// Adrik Scout — spending limits. Pure functions (no network, no database), tested by scripts/browser-scout/spend.test.mjs.

type PdfDoc = { data: string };

// Rule prompt-limit: keep only the PDFs that fit under `max` prompt tokens. `count` returns the size of the whole prompt with
// the given PDFs attached (null when it cannot be counted; then only small files, under about 1 MB, are kept).
// The largest file is left out first. `dropped` says what was left out and why ("" when nothing was).
export async function fitDocs<T extends PdfDoc>(docs: T[], count: (docs: T[]) => Promise<number | null>, max: number): Promise<{ docs: T[]; dropped: string }> {
  let keep = [...docs];
  const out: string[] = [];
  while (keep.length) {
    const n = await count(keep);
    if (n !== null && n <= max) break;
    const largest = keep.reduce((a, b) => (b.data.length > a.data.length ? b : a));
    if (n === null && largest.data.length <= 1_400_000) break;
    keep = keep.filter((d) => d !== largest);
    out.push(n === null ? `a file of ${Math.round(largest.data.length * 0.75 / 1024)} KB whose size in tokens could not be checked` : `a prompt of ${n} tokens, over the limit of ${max}`);
  }
  return { docs: keep, dropped: out.join("; ") };
}

// Rules strong-read-limit and read-economy. Every read stored since v30 carries one of these marks in its source notes.
export type StrongRead = { fetched_at: string; notes: string | null };
const MARK = "[Read result: ", FOUND = "daily times found.]", NONE = "no daily times.]";
export const readMark = (daily: boolean) => ` ${MARK}${daily ? FOUND : NONE}`;

// `reads` are this mosque's stronger reads, newest first. null = it may be read now; otherwise the reason it waits.
export function strongAllowed(reads: StrongRead[], now: Date, tz: string, perDay = 1, waitDays = 7): string | null {
  const day = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(d);
  const barren = reads.slice(0, 2);
  if (barren.length === 2 && barren.every((r) => (r.notes ?? "").includes(MARK + NONE)) && now.getTime() - Date.parse(barren[0].fetched_at) < waitDays * 864e5) {
    return `the stronger model found no daily times in its last 2 reads; next one after ${day(new Date(Date.parse(barren[0].fetched_at) + waitDays * 864e5))}`;
  }
  const today = reads.filter((r) => day(new Date(r.fetched_at)) === day(now)).length;
  return today >= perDay ? `already read ${today} time(s) today by the stronger model` : null;
}

// Rule read-economy (plain reader): `reads` are its latest reads of one mosque, newest first. When three or more in a row, spread
// over more than a day, gave no daily times, the plain page does not hold them: it is read once a week and the Browser Scout does the rest.
export function plainWaits(reads: StrongRead[], now: Date, waitDays = 7): boolean {
  const n = reads.findIndex((r) => !(r.notes ?? "").includes(MARK + NONE)), row = (n < 0 ? reads : reads.slice(0, n)).map((r) => Date.parse(r.fetched_at));
  return row.length >= 3 && row[0] - row[row.length - 1] > 24 * 36e5 && now.getTime() - row[0] < waitDays * 864e5;
}

// Rule daily-budget: the estimated dollars recorded in source notes ("[Model: … ≈ $0.0123.]").
export const notedUsd = (notes: (string | null)[]) => notes.reduce((n, x) => n + Number((x ?? "").match(/≈ \$(\d+\.\d+)\.\]/)?.[1] ?? 0), 0);

// Does a read cover today or a later day? (Rows dated only in the past, such as last Friday's page, do not count.)
type Read = { months?: { rows?: { date: string }[] }[]; rules?: { valid_to?: string | null }[] };
export const coversAhead = (out: Read, today: string) =>
  (out.months ?? []).some((m) => (m.rows ?? []).some((r) => r.date >= today)) || (out.rules ?? []).some((r) => !r.valid_to || r.valid_to >= today);
