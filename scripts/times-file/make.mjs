// Writes times.json: today's iqama times of every mosque in one small file, for the online widget (docs/widget.html).
// It asks the public `today` function around each mosque, so the file always says exactly what the app says. No AI, no secrets.
import { writeFileSync } from "node:fs";
const BASE = "https://fbowvnwytutltsdnjcxb.supabase.co", OUT = process.argv[2] || "times.json", KEYS = ["fajr", "dhuhr", "asr", "maghrib", "isha"];
const ANON = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImZib3d2bnd5dHV0bHRzZG5qY3hiIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTI5MzIzNDEsImV4cCI6MjEwODUwODM0MX0.nLpuv5rDvdka8tfuZ3Ic_T1SdceNtPDTzfhkg6NEYVc"; // the public key of the web page
const PUBLISHED = "https://raw.githubusercontent.com/wradwan/adrik/times/times.json";
const get = async (url, headers) => { for (let k = 0; ; k++) try { const r = await fetch(url, { headers, signal: AbortSignal.timeout(20000) }); if (!r.ok) throw new Error(`HTTP ${r.status}`); return await r.json(); } catch (e) { if (k === 2) throw e; await new Promise((r) => setTimeout(r, 1500 * (k + 1))); } };
const point = (hex) => { const b = Buffer.from(hex, "hex"); return { lng: b.readDoubleLE(9), lat: b.readDoubleLE(17) }; };

const all = (await get(`${BASE}/rest/v1/mosques?select=id,geom,community&active=eq.true&limit=2000`, { apikey: ANON, Authorization: `Bearer ${ANON}` }))
  .filter((m) => m.community === "sunni").map((m) => ({ id: m.id, ...point(m.geom) }));
const where = new Map(all.map((m) => [m.id, m])), found = new Map(), dates = new Set(), todo = [...all];
let calls = 0, day0 = null, tz = null, friday = false;
await Promise.all(Array.from({ length: 6 }, async () => {
  for (let m; (m = todo.shift());) {
    if (found.has(m.id)) continue;                      // a neighbour's answer already held it
    const j = await get(`${BASE}/functions/v1/today?lat=${m.lat.toFixed(4)}&lng=${m.lng.toFixed(4)}&n=5`); calls++;
    dates.add(j.date); tz = j.tz; friday = !!j.friday;
    for (const x of j.mosques ?? []) found.set(x.id, x);
  }
}));
if (dates.size !== 1) throw new Error(`The day changed during the run: ${[...dates]}`);
const mins = (t) => +t.split(":")[0] * 60 + +t.split(":")[1];
for (const x of found.values()) for (const p of x.prayers) if (day0 == null && p.at && p.time) day0 = p.at / 60000 - mins(p.time);
const rel = (at) => (at ? at / 60000 - day0 : null);
const mosques = [...found.values()].filter((x) => where.has(x.id)).map((x) => {
  const q = new URL(x.maps_url).searchParams, w = where.get(x.id), of = (k) => x.prayers.find((p) => p.prayer === k);
  return { id: x.id, n: x.name, p: [+w.lat.toFixed(5), +w.lng.toFixed(5)], a: q.get("query") || x.address || x.name, g: q.get("query_place_id") || "",
    t: KEYS.map((k) => rel(of(k)?.at)), f: rel(x.tomorrow_fajr?.at), j: friday ? (x.jumuah ?? []).filter((s) => s.time).map((s) => (s.at ? rel(s.at) : mins(s.time))) : [] };
}).sort((a, b) => (a.id < b.id ? -1 : 1));
const before = await get(PUBLISHED).catch(() => null);
if (mosques.length < 50 || (before && mosques.length < before.mosques.length * 0.8)) throw new Error(`Only ${mosques.length} mosques (last time ${before?.mosques.length}). Keeping the old file.`);
writeFileSync(OUT, JSON.stringify({ date: [...dates][0], tz, friday, day0, made: Date.now(), mosques }));
console.log(`${mosques.length} mosques with times for ${[...dates][0]}, ${calls} calls`);
