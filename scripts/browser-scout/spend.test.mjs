// node --experimental-strip-types --test spend.test.mjs — the Scout's spending limits (supabase/functions/scout/spend.ts).
import test from "node:test"; import assert from "node:assert/strict";
const { fitDocs, strongAllowed, readMark, plainWaits, notedUsd, coversAhead } = await import("../../supabase/functions/scout/spend.ts");
const pdf = (id, chars) => ({ id, data: "x".repeat(chars) }), TZ = "America/Toronto";
const sized = (sizes) => async (docs) => 5000 + docs.reduce((n, d) => n + sizes[d.id], 0);
test("the 549,452-token PDF of 28 Dec is left out", async () => { const r = await fitDocs([pdf("big", 900)], sized({ big: 549_452 }), 60_000); assert.equal(r.docs.length, 0); assert.match(r.dropped, /554452 tokens/); });
test("a normal timetable stays when a huge file is left out", async () => { const r = await fitDocs([pdf("big", 900), pdf("ok", 100)], sized({ big: 500_000, ok: 6_000 }), 60_000); assert.deepEqual(r.docs.map((d) => d.id), ["ok"]); });
test("normal timetables are untouched", async () => { const r = await fitDocs([pdf("a", 10), pdf("b", 20)], sized({ a: 9_000, b: 9_000 }), 60_000); assert.equal(r.docs.length, 2); assert.equal(r.dropped, ""); });
test("no PDFs: nothing is counted", async () => { await fitDocs([], () => assert.fail("counted"), 60_000); });
test("size unknown: only small files are sent", async () => { const r = await fitDocs([pdf("big", 2_000_000), pdf("ok", 1000)], async () => null, 60_000); assert.deepEqual(r.docs.map((d) => d.id), ["ok"]); });
const now = new Date("2026-12-30T15:45:00Z"), at = (iso, daily) => ({ fetched_at: iso, notes: daily == null ? "older read" : `note${readMark(daily)} [Model: x]` });
test("first read is allowed", () => assert.equal(strongAllowed([], now, TZ), null));
test("two fruitless reads: wait 7 days, then read again", () => {
  const r = [at("2026-12-30T10:50:00Z", false), at("2026-12-29T10:50:00Z", false)];
  assert.match(strongAllowed(r, now, TZ), /next one after 2027-01-06/); assert.equal(strongAllowed(r, new Date("2027-01-06T10:51:00Z"), TZ), null); });
test("one fruitless read after a good one does not make it wait", () => assert.equal(strongAllowed([at("2026-12-30T10:50:00Z", false), at("2026-12-29T10:50:00Z", true)], now, TZ, 2), null));
test("a useful mosque is still read every day, at most once by default", () => {
  assert.equal(strongAllowed([at("2026-12-29T15:50:00Z", true), at("2026-12-29T10:50:00Z", true)], now, TZ), null);
  assert.match(strongAllowed([at("2026-12-30T10:50:00Z", true)], now, TZ), /1 time\(s\) today/); assert.equal(strongAllowed([at("2026-12-30T10:50:00Z", true)], now, TZ, 2), null);
  assert.match(strongAllowed([at("2026-12-30T15:00:00Z", true), at("2026-12-30T10:50:00Z", true)], now, TZ), /2 time\(s\) today/); });
test("the day is Toronto's, not UTC's", () => assert.equal(strongAllowed([at("2026-12-30T04:30:00Z", true), at("2026-12-30T03:00:00Z", true)], now, TZ), null));
test("reads from before v30 have no mark and do not count as fruitless", () => assert.equal(strongAllowed([at("2026-12-29T10:50:00Z"), at("2026-12-28T10:50:00Z")], now, TZ), null));
const plain = (...h) => h.map((x) => at(new Date(now.getTime() - x * 36e5).toISOString(), false));
test("plain reader: three fruitless reads over more than a day wait a week, one morning's do not", () => {
  assert.equal(plainWaits(plain(7, 24, 48), now), true); assert.equal(plainWaits(plain(2, 6, 8), now), false); assert.equal(plainWaits(plain(170, 190, 220), now), false);
  assert.equal(plainWaits(plain(2, 6, 8, 26, 30, 32), now), true, "three reads a day, for two days");
  assert.equal(plainWaits([...plain(7), at("2026-12-29T10:00:00Z", true), ...plain(60)], now), false); });
test("budget adds up the recorded costs", () => assert.equal(notedUsd(["x [Model: a 1 in / 2 out tokens; ≈ $0.0394.]", null, "no cost", "≈ $0.1000.]"]).toFixed(4), "0.1394"));
test("only times for today or later count", () => {
  const rows = (d) => ({ months: [{ rows: [{ date: d }] }] });
  assert.equal(coversAhead(rows("2026-12-25"), "2026-12-30"), false); assert.equal(coversAhead(rows("2026-12-31"), "2026-12-30"), true);
  assert.equal(coversAhead({ rules: [{ valid_to: null }] }, "2026-12-30"), true); assert.equal(coversAhead({ rules: [{ valid_to: "2026-12-01" }] }, "2026-12-30"), false); });
test("both readers trim pages the same way", async () => {
  const { readFile } = await import("node:fs/promises"), { focusText, KEY_LINE } = await import("../../supabase/functions/scout/focus.ts");
  const src = await readFile(new URL("./scout.mjs", import.meta.url), "utf8"), i = src.indexOf("function focusText(");
  const own = new Function(src.match(/const KEY_LINE = .*/)[0] + "\n" + src.slice(i, src.indexOf("\n}\n", i) + 2) + "\nreturn { focusText, KEY_LINE };")();
  assert.equal(String(own.KEY_LINE), String(KEY_LINE));
  const page = "=== home ===\n" + "News\n".repeat(50) + "Fajr 6:45\nIsha 7:30\n" + "Donate\n".repeat(50) + "الفجر\n"; assert.equal(own.focusText(page), focusText(page)); assert.ok(focusText(page).length < page.length / 2); });
