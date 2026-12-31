// Rule focus-text for the plain reader: the same trimming the Browser Scout does (scripts/browser-scout/scout.mjs), kept
// identical by spend.test.mjs. Only lines near prayer names, clock times and schedule words go to a model.
export const KEY_LINE = /\b(fa?jr|subh|dh?uh?r|zuhr|zohr|asr|magh?rib|isha|jumu?'?ah?|jumm?ah?|khutb|iqam|iqaam|adhan|athan|azan|jama'?a?h?|jamaat|salah|salat|namaz|prayers?|sunrise|shuruq|taraweeh|ramadan|eid|timetable|schedule)|\d{1,2}\s?[:.]\s?\d{2}|الصلاة|اوقات|الفجر|الظهر|العصر|المغرب|العشاء|الجمعة/i;
export function focusText(text: string, around = 6, max = 40_000): string {
  const lines = text.split("\n"), keep = new Uint8Array(lines.length);
  lines.forEach((l, i) => {
    if (/^(===|---) /.test(l) || /^\(\d+ screenshot/.test(l)) keep[i] = 1;
    else if (KEY_LINE.test(l)) for (let k = Math.max(0, i - around); k <= Math.min(lines.length - 1, i + around); k++) keep[k] = 1;
  });
  const out: string[] = [];
  lines.forEach((l, i) => { if (keep[i]) out.push(l); else if (out.at(-1) !== "…") out.push("…"); });
  return out.join("\n").slice(0, max);
}
