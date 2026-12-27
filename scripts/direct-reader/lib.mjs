// Adrik Direct Reader — reads iqama times WITHOUT an AI model.
//   Tier 1  feeds   the mosque's own prayer-time platform publishes the times as data: read them exactly as published
//   Tier 2  page    the page lists the five prayers with times: a parser reads them, sun arithmetic proves which is iqama
// Rule prove-or-pass: nothing is guessed. A set of times that fails any check is returned as a reason, never as times,
// and the mosque stays with the Scout (AI) or the computer reader.
import * as adhanNS from "adhan";
const adhan = adhanNS.default ?? adhanNS;
export const UA = "AdrikScout/0.1 (+iqama schedule reader)";
export const PRAYERS = ["fajr", "dhuhr", "asr", "maghrib", "isha"];

// ── time helpers ────────────────────────────────────────────────────────────────────────────────────────────────
export const hm = (t) => { const [h, m] = t.split(":").map(Number); return h * 60 + m; };
const pad = (n) => String(n).padStart(2, "0");
const str = (min) => `${pad(Math.floor(min / 60))}:${pad(min % 60)}`;
export const addDays = (d, n) => new Date(Date.parse(d + "T12:00:00Z") + n * 864e5).toISOString().slice(0, 10);
/** "4:15 pm" | "16:15:00" | "4:15" → "HH:MM". Without am/pm the prayer decides (rule formats). null if not a time. */
export function to24(raw, prayer) {
  const m = String(raw ?? "").trim().match(/^(\d{1,2})[:.](\d{2})(?::\d{2})?\s*([ap])?\.?\s*m?\.?$/i);
  if (!m) return null;
  let h = +m[1]; const mi = +m[2], ap = m[3]?.toLowerCase();
  if (h > 23 || mi > 59 || (h === 0 && mi === 0)) return null;      // 00:00 is a placeholder (rule feed-placeholders)
  if (ap) { if (h > 12) return null; h = (h % 12) + (ap === "p" ? 12 : 0); }
  else if (h <= 12 && prayer !== "fajr") { if (prayer === "dhuhr" ? h < 11 : h < 12) h += 12; }
  return `${pad(h)}:${pad(mi)}`;
}
/** Longitude/latitude from the EWKB hex PostGIS returns. */
export function lngLat(m) {
  const b = Buffer.from(String(m.geom ?? ""), "hex");
  return b.length >= 25 ? [b.readDoubleLE(9), b.readDoubleLE(17)] : [-79.7, 43.65];
}
const cache = new Map();
/** Sun times (minutes after midnight) for a mosque and date. */
export function sun(m, date) {
  const [lng, lat] = lngLat(m), key = `${lng.toFixed(2)},${lat.toFixed(2)},${date}`;
  if (cache.has(key)) return cache.get(key);
  const p = adhan.CalculationMethod.NorthAmerica(), h = adhan.CalculationMethod.NorthAmerica();
  p.madhab = adhan.Madhab.Shafi; h.madhab = adhan.Madhab.Hanafi;
  const c = new adhan.Coordinates(lat, lng), d = new Date(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8));
  const a = new adhan.PrayerTimes(c, d, p), b = new adhan.PrayerTimes(c, d, h);
  const f = new Intl.DateTimeFormat("en-CA", { timeZone: m.tz ?? "America/Toronto", hour12: false, hour: "2-digit", minute: "2-digit" });
  const mins = (x) => { const [hh, mm] = f.format(x).split(":").map(Number); return (hh % 24) * 60 + mm; };
  const r = { fajr: mins(a.fajr), sunrise: mins(a.sunrise), dhuhr: mins(a.dhuhr), asr: mins(a.asr), asrHanafi: mins(b.asr), maghrib: mins(a.maghrib), isha: mins(a.isha) };
  cache.set(key, r); return r;
}

// ── the proof ───────────────────────────────────────────────────────────────────────────────────────────────────
/** Every check a day's iqama times must pass. Returns { ok, reasons[] }. */
export function prove(m, row) {
  const s = sun(m, row.date), bad = [], t = {};
  for (const p of PRAYERS) if (row[p]) t[p] = hm(row[p]);
  const inside = (p, lo, hi) => { if (t[p] != null && (t[p] < lo || t[p] > hi)) bad.push(`${p} ${row[p]} outside ${str(lo)}–${str(Math.min(hi, 1439))}`); };
  inside("fajr", s.fajr - 5, s.sunrise - 5);
  inside("dhuhr", s.dhuhr - 5, s.asrHanafi);
  inside("asr", s.asr - 5, s.maghrib - 5);
  inside("maghrib", s.maghrib - 2, s.maghrib + 45);
  inside("isha", s.isha - 20, 1439);                       // some mosques use an earlier Isha angle; before that it is wrong
  const four = ["fajr", "dhuhr", "asr", "isha"].filter((p) => t[p] != null);
  if (four.length < 4) bad.push(`only ${four.length} of Fajr/Dhuhr/Asr/Isha`);
  const near = four.filter((p) => Math.abs(t[p] - s[p]) <= 3 || (p === "asr" && Math.abs(t[p] - s.asrHanafi) <= 3)).length;
  if (near >= 3) bad.push(`${near} of ${four.length} equal the calculated adhan: prayer-start times, not iqama`);
  return { ok: !bad.length, reasons: bad };
}
/** Drop a Maghrib that is not near sunset (rule maghrib-near-sunset): the app then uses sunset. */
export function fixMaghrib(m, row) {
  if (!row.maghrib) return row;
  const d = hm(row.maghrib) - sun(m, row.date).maghrib;
  return d < -2 || d > 45 ? { ...row, maghrib: null } : row;
}

// ── fetching ────────────────────────────────────────────────────────────────────────────────────────────────────
export async function get(url, { timeout = 25_000, tries = 3 } = {}) {
  for (let i = 1; ; i++) {
    try {
      const r = await fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(timeout) });
      if ([401, 403, 406, 429].includes(r.status)) throw Object.assign(new Error(`refused (HTTP ${r.status})`), { refused: true });   // rule bot-check: never forced
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const t = await r.text();
      if (t.length < 20_000 && /request is being verified|<title>just a moment|verify you are human/i.test(t)) throw Object.assign(new Error("bot check"), { refused: true });   // rule bot-check
      return t;
    } catch (e) { if (e.refused || i >= tries) throw e; await new Promise((s) => setTimeout(s, 1500 * i)); }
  }
}

// ── Tier 1: finding a feed in a site's pages ────────────────────────────────────────────────────────────────────
/** docs: [{ url, body }] — the site's home page, prayer pages, frames and own scripts. */
export function findFeeds(docs) {
  const out = [], add = (type, id) => { if (!out.some((f) => f.type === type && f.id === id)) out.push({ type, id }); };
  for (const { url, body } of docs) {
    const all = url + "\n" + body;
    for (const x of all.matchAll(/(https?:\/\/[^"'\s<>()]*?)\/wp-content\/plugins\/daily-prayer-time/g)) add("dpt", x[1].replace(/^http:/, "https:"));
    for (const x of all.matchAll(/(?:athanplus|masjidal)\.com\/[^"'\s<>]*?masjid_id=([A-Za-z0-9]{8})\b/g)) add("masjidal", x[1]);
    for (const x of all.matchAll(/themasjidapp\.(?:org|net)\/(\d+|[a-z0-9-]{3,40})\/(?:prayers|slides|posts|events)/g)) add("themasjidapp", x[1]);
  }
  return out;
}

// ── Tier 1: reading a feed. Each returns { rows: [{date, fajr…isha}], jumuah: ["HH:MM"], source, holder? } ───────
const cut = (t) => { const x = String(t ?? "").slice(0, 5); return /^\d\d:\d\d$/.test(x) && x !== "00:00" ? x : null; };
const jt = (s) => to24(s, "dhuhr");
export const READERS = {
  // WordPress plugin "Daily Prayer Time": the plugin's own REST route, up to a year of rows.
  async dpt(base, today) {
    const u = (f) => `${base}/wp-json/dpt/v1/prayertime?filter=${f}`;
    let err = null;
    const load = async (f) => {
      for (let i = 0; i < 2; i++) try { const j = JSON.parse(await get(u(f))); return Array.isArray(j) ? j.flat(2).filter((r) => r?.d_date) : []; }   // these sites sometimes answer with an error page
        catch (e) { if (e.refused) throw e; err = e; await new Promise((s) => setTimeout(s, 2000)); }
      return [];
    };
    const row = (r, date) => ({ date, fajr: cut(r.fajr_jamah), dhuhr: cut(r.zuhr_jamah), asr: cut(r.asr_jamah), maghrib: cut(r.maghrib_jamah), isha: cut(r.isha_jamah) });
    const [t, y] = [await load("today"), await load("year")];
    const src = y.length ? y : await load("month");
    // Rows count for the year they are dated. A calendar left on an older year is used only for the day the site itself shows today.
    const rows = src.filter((r) => r.d_date >= today).map((r) => row(r, r.d_date));
    const now = t.find((r) => r.d_date.slice(5) === today.slice(5));
    if (now) { const i = rows.findIndex((r) => r.date === today); const x = row(now, today); if (i >= 0) rows[i] = x; else rows.unshift(x); }
    if (!rows.length && err) throw err;
    return { rows, jumuah: (Array.isArray(now?.jumuah) ? now.jumuah : []).map(jt).filter(Boolean), source: u("year") };
  },
  // Masjidal / Athan+: public range endpoint.
  async masjidal(id, today) {
    const source = `https://masjidal.com/api/v1/time/range?masjid_id=${id}&from_date=${today}&to_date=${addDays(today, 60)}`;
    const j = JSON.parse(await get(source)), iq = j.data?.iqamah ?? [];
    const rows = iq.map((r) => { const d = new Date(r.date + " 12:00 UTC"); return { date: isNaN(d) ? "" : d.toISOString().slice(0, 10), fajr: to24(r.fajr, "fajr"), dhuhr: to24(r.zuhr, "dhuhr"), asr: to24(r.asr, "asr"), maghrib: to24(r.maghrib, "maghrib"), isha: to24(r.isha, "isha") }; }).filter((r) => r.date);
    return { rows, jumuah: [iq[0]?.jummah1, iq[0]?.jummah2, iq[0]?.jummah3].map(jt).filter(Boolean), source };
  },
  // The Masjid App: the page carries the whole year, keyed by day of the year (29 Feb shares day 59). A prayer missing on a
  // day keeps its last listed time — the app's own page does the same.
  async themasjidapp(id, today) {
    const source = `https://themasjidapp.org/${id}/prayers`, html = await get(source);
    const j = JSON.parse(html.match(/__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/)?.[1] ?? "{}"), m = j.props?.pageProps?.masjid;
    if (!m?.iqamas) throw new Error("no iqama calendar on the page");
    const doy = (d) => { const y = +d.slice(0, 4), n = Math.round((Date.parse(d + "T00:00Z") - Date.UTC(y, 0, 1)) / 864e5) + 1, leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0); return leap && n > 59 ? n - 1 : n; };
    const at = (n, p) => { for (let e = 0; e < 365; e++) { const v = m.iqamas[((n - e - 1 + 730) % 365) + 1]; const x = v?.[p] ?? (p === "dhuhr" ? v?.zuhr : null); if (x) return to24(x, p); } return null; };
    const rows = []; for (let k = 0; k <= 60; k++) { const date = addDays(today, k), n = doy(date); rows.push({ date, ...Object.fromEntries(PRAYERS.map((p) => [p, at(n, p)])) }); }
    return { rows, jumuah: (m.events ?? []).filter((e) => e.isJuma && !e.lat).sort((a, b) => a.order - b.order).map((e) => jt(e.timeDesc)).filter(Boolean), source, holder: `${m.name} — ${m.address}`, at: m.lat && m.lng ? [m.lat, m.lng] : null, updated: m.iqamasLastUpdatedAt ? new Date(m.iqamasLastUpdatedAt).toISOString().slice(0, 10) : null };
  },
};

// ── Tier 2: reading the page ────────────────────────────────────────────────────────────────────────────────────
export function toText(html) {
  return html.replace(/<!--[\s\S]*?-->/g, " ").replace(/<(script|style|noscript|svg)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<\/(tr|p|div|li|h\d|section|ul|table)>|<br\s*\/?>/gi, "\n").replace(/<\/(t[dh]|span)>/gi, " | ").replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;|&#160;|&#xa0;/gi, " ").replace(/&amp;/g, "&").replace(/&#0?39;|&rsquo;|&#8217;/g, "'").replace(/&#0?58;/g, ":")
    .replace(/[ \t\u00a0]+/g, " ").replace(/ ?\n[\s|]*\n+/g, "\n").trim();
}
const NAME = { fajr: "fa?jj?a?r|subh", dhuhr: "(?:dh?|zh?|th)[ou]h?[ua]?h?[ua]?r", asr: "'?as[ae]?r", maghrib: "m[au]gh?[ie]?r[ie]b", isha: "[ie]shaa?'?a?'?" };
const TOK = new RegExp(`(?<![a-z])(?:${PRAYERS.map((p) => `(?<${p}>${NAME[p]})`).join("|")}|(?<stop>ju+mm?u?'?a{0,2}[th]{0,2}|friday|sunrise|shu?rooq|shuruq|ishraa?q|zawal|sunset|imsak|tomorrow|taraweeh|tahajjud|khutbah?|next))(?![a-z])|(?<time>(?<!\\d)(?<!\\d:)\\d{1,2}[:.]\\d{2}(?::\\d{2})?(?:\\s*[ap]\\.?m(?![a-z])\\.?)?)(?!\\d)`, "gi");
const IQ = /iqa+ma|jama?'?a+t|jama'?ah|congregation/i;
/** "Fajr6:45 AM1:00 PM" → "Fajr 6:45 AM 1:00 PM" */
const unglue = (t) => t.replace(/([a-z])([A-Z\d])/g, "$1 $2").replace(/(\d ?[AP]M)(?=[\dA-Z])/g, "$1 ").replace(/([A-Z]{4,})(\d)/g, "$1 $2").replace(/[\u2018\u2019\u00b4`]/g, "'")
  .replace(/time until next prayer:[^\n]*/gi, " ")                       // ad-din widget: a countdown inside the Isha row
  .replace(/(?<![\d:])(\d{1,2})\s*:\s*(\d{2})(?![\d:])/g, "$1:$2");      // MasjidBox: "6 : 45 AM" in separate boxes
const WEEKDAYS = /week-?(?:end|day)|wk-?nd|\b(?:mon|tues?|wed(?:nes)?|thu(?:rs)?|fri|sat(?:ur)?|sun)(?:day)?s?\b\s*(?:[-–—&:]|to\b)/i;

/** All prayer blocks in a text: five prayers in order, each followed by its times. */
export function blocks(raw) {
  const text = unglue(raw);
  const tk = [...text.matchAll(TOK)].map((x) => ({ i: x.index, end: x.index + x[0].length, k: Object.keys(x.groups).find((g) => x.groups[g] != null), v: x[0] }));
  const out = [];
  for (let a = 0; a < tk.length; a++) {
    if (tk[a].k !== "fajr") continue;
    const cells = {}; let p = 0, cur = null, last = a, other = false;
    for (let b = a; b < tk.length; b++) {
      const t = tk[b];
      if (t.i - tk[last].end > 220) break;
      if (t.k === "time") { if (cur) cells[cur].push(t.v); last = b; continue; }
      if (t.k === "stop") { if (p === 5) break; if (/tomorrow/i.test(t.v)) { other = true; } cur = null; last = b; continue; }
      if (t.k === PRAYERS[p]) { cur = t.k; cells[cur] = []; p++; last = b; continue; }
      if (cur && t.k === cur && !cells[cur].length) { last = b; continue; }      // the name repeated (Arabic / English label)
      if (p === 5) break;
      p = -1; break;                                                            // prayers out of order: not a timetable block
    }
    // One stray time after the last prayer that belongs to Jumu'ah ("7:30 PM · 1:00 PM · Jumu'ah").
    const k0 = cells.fajr.length, extra = cells.isha?.length === k0 + 1 ? to24(cells.isha[k0], "dhuhr") : null;
    if (extra && k0 && tk[last + 1]?.k === "stop" && /^ju/i.test(tk[last + 1].v) && hm(extra) >= 690 && hm(extra) <= 930) cells.isha.pop();
    if (p === 5 && PRAYERS.every((q) => cells[q])) out.push({ later: /(?:next|upcoming|from tomorrow|time change|effective from)[^.]{0,60}$/i.test(text.slice(Math.max(0, tk[a].i - 90), tk[a].i)) && !/next (?:prayer|iqama|salah)/i.test(text.slice(Math.max(0, tk[a].i - 90), tk[a].i)), // "Isha 8:00 · Isha weekends 7:00": right today, wrong on Saturday. Look a little past the block too, and refuse a second Isha.
      split: WEEKDAYS.test(text.slice(tk[a].i, tk[last].end + 45)) || tk[last + 1]?.k === "isha" && tk[last + 1].i - tk[last].end < 45 && /^[^\n]{0,20}\d/.test(text.slice(tk[last + 1].end)), cells, ctx: text.slice(Math.max(0, tk[a].i - 200), tk[last].end), end: tk[last].end, tomorrow: other });
  }
  return out;
}
/** Sideways tables: a row of prayer names, then a row that starts with "Iqamah" and holds one time under each name. */
export function sideways(raw) {
  const text = unglue(raw), out = [], names = Object.values(NAME);
  const head = new RegExp(`(?<![a-z])(?:${names[0]})(?![a-z])([^\\d]{0,30}?(?:sunrise|shu?rooq|shuruq)[^\\d]{0,12}?|[^\\d]{0,12}?)(?:${names[1]})[^\\d]{0,12}?(?:${names[2]})[^\\d]{0,12}?(?:${names[3]})[^\\d]{0,12}?(?:${names[4]})(?![a-z])`, "gi");
  for (const h of text.matchAll(head)) {
    const n = /sunrise|sh/i.test(h[1]) ? 6 : 5, after = text.slice(h.index + h[0].length, h.index + h[0].length + 420);
    const r = after.match(/(?:iqa+mah?|jama?'?a+t|jama'?ah)[^\d]{0,12}((?:\d{1,2}:\d{2}(?:\s*[ap]\.?m\.?)?[\s|]*){5,6})/i);
    const t = r?.[1].match(/\d{1,2}:\d{2}(?:\s*[ap]\.?m)?/gi) ?? [];
    if (t.length === n) { if (n === 6) t.splice(1, 1); out.push(Object.fromEntries(PRAYERS.map((p, i) => [p, to24(t[i], p)]))); }
  }
  return out;
}
/** Read one day's iqama times from page text, or say why not. */
export function readPage(m, text, today) {
  const s = sun(m, today), why = [], found = new Map(), F = ["fajr", "dhuhr", "asr", "isha"];
  const isAdhan = (c) => F.filter((p) => c[p] && (Math.abs(hm(c[p]) - s[p]) <= 20 || (p === "asr" && Math.abs(hm(c[p]) - s.asrHanafi) <= 12))).length >= 3;
  const notBefore = (u, v, ps = F) => ps.every((p) => u[p] && v[p] && hm(v[p]) >= hm(u[p]));
  const accept = (row) => { row = fixMaghrib(m, { date: today, ...row }); const ok = prove(m, row); if (ok.ok) found.set(F.map((p) => row[p]).join(), row); else why.push(ok.reasons.join("; ")); };
  for (const r of sideways(text)) accept(r);
  for (const b of blocks(text)) {
    if (b.later) continue;                                                  // "Next time change – January 11": not today's times
    if (b.split) { why.push("different times on weekdays and weekends"); continue; }
    if (b.tomorrow) { why.push("a 'tomorrow' value sits inside the block"); continue; }
    const n = F.map((p) => b.cells[p].length), k = n[0];
    if (!n.every((x) => x === k) || k < 1 || k > 3) { why.push(`uneven times per prayer (${n.join("/")})`); continue; }
    const col = (i) => Object.fromEntries(PRAYERS.map((p) => [p, b.cells[p].length === k ? to24(b.cells[p][i], p) : null]));
    const c = Array.from({ length: k }, (_, i) => col(i)), key = (x) => F.map((p) => x[p]).join();
    if (k === 1 || (k === 2 && key(c[0]) === key(c[1]))) {
      // One time per prayer: labelled iqama, or proven by arithmetic (every time a round 5 minutes, at least 5 after the adhan).
      const round = F.every((p) => c[0][p] && hm(c[0][p]) % 5 === 0 && hm(c[0][p]) >= s[p] + 5);
      if (!IQ.test(b.ctx) && !round) { why.push("one time per prayer, no iqama label"); continue; }
      accept(c[0]);
    } else if (k === 2) {
      // One column must be the calculated adhan, the other the iqama, the same way round for every prayer.
      const later = (u, v) => notBefore(u, v) && F.some((p) => hm(v[p]) > hm(u[p]) + 4);
      // Columns labelled Adhan and Iqamah: an iqama never comes before its adhan, so the later one is the iqama.
      const labelled = IQ.test(b.ctx) && /a[dt]h?aa?n|azaa?n|begin|start/i.test(b.ctx);
      if ((isAdhan(c[0]) || (labelled && !isAdhan(c[1]))) && later(c[0], c[1])) accept(c[1]); else if (isAdhan(c[1]) && later(c[1], c[0])) accept(c[0]);
      else why.push("two times per prayer, but neither column is clearly the adhan");
    } else {
      // Begins | Adhan | Iqamah: the first column must be the calculated start, the last the iqama.
      if (/begin|start/i.test(b.ctx) && IQ.test(b.ctx) && isAdhan(c[0]) && notBefore(c[1], c[2])) accept(c[2]);
      else why.push("three times per prayer, not Begins | Adhan | Iqamah");
    }
  }
  if (found.size === 1) return { row: [...found.values()][0] };
  return { reason: found.size > 1 ? "the page shows two different sets of iqama times" : [...new Set(why)].slice(0, 3).join(" / ") || "no block with all five prayers" };
}
/** Fingerprint of only the prayer block(s): banners, clocks and news on the page no longer trigger a paid read. */
export function prayerFingerprint(text) {
  return blocks(text).map((b) => PRAYERS.map((p) => b.cells[p].join(",")).join("|")).join("\n");
}
