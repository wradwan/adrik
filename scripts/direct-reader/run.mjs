// Adrik Direct Reader — the free daily run: every feed in feeds.json is read exactly as published, proven, and stored.
//   node run.mjs              read every feed and send the times to the Scout (mode "direct"; no AI model is called)
//   node run.mjs --dry        read and prove only, store nothing
//   node run.mjs discover     look through every mosque's site for feeds and rewrite feeds.json (weekly, or after new mosques)
// Auth: GitHub OIDC in Actions, elsewhere ADRIK_SCOUT_ADMIN_TOKEN (same as the Browser Scout).
import { readFile, writeFile } from "node:fs/promises";
import { READERS, findFeeds, prove, fixMaghrib, get, lngLat, PRAYERS } from "./lib.mjs";

const HOST = "https://fbowvnwytutltsdnjcxb.supabase.co";
const src = await readFile(new URL("../browser-scout/scout.mjs", import.meta.url), "utf8").catch(() => "");
const ANON = process.env.ADRIK_ANON_KEY ?? src.match(/"(eyJ[\w-]+\.[\w-]+\.[\w-]+)"/)?.[1];   // the public key the web app ships
const dry = process.argv.includes("--dry"), FILE = new URL("./feeds.json", import.meta.url);
const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto" }).format(new Date());

const mosques = async () => (await fetch(`${HOST}/rest/v1/mosques?select=id,name,address,website,geom,tz,community,jumuah_only&active=eq.true&website=not.is.null&limit=1000`, { headers: { apikey: ANON } })).json();
async function pool(items, n, fn) { let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) await fn(items[i++]); })); }
const km = ([a, b], [c, d]) => { const r = Math.PI / 180, x = (d - b) * r * Math.cos(((a + c) / 2) * r), y = (c - a) * r; return Math.hypot(x, y) * 6371; };
const reads = new Map();
const readFeed = (f) => { const k = f.type + ":" + f.id; if (!reads.has(k)) reads.set(k, READERS[f.type](f.id, today)); return reads.get(k); };
/** Days that pass every check, and whether today is among them. */
const proven = (m, r) => { const seen = new Set(), rows = [], bad = []; for (const x of r.rows) { if (seen.has(x.date)) continue; seen.add(x.date); const y = fixMaghrib(m, x), p = prove(m, y); p.ok ? rows.push(y) : bad.push(`${x.date}: ${p.reasons.join("; ")}`); } return { rows, bad, today: rows.some((x) => x.date === today) }; };

async function discover() {
  const ms = await mosques(), found = [], notes = [];
  await pool(ms.filter((m) => m.community === "sunni" && !m.jumuah_only), 24, async (m) => {
    const docs = [], load = async (u) => { try { const body = await get(u, { timeout: 15_000, tries: 1 }); docs.push({ url: u, body }); return body; } catch { return ""; } };
    const home = await load(m.website); if (!home) return;
    const host = (u) => new URL(u).host.replace(/^www\./, ""), abs = (u) => { try { return new URL(u.replace(/&amp;/g, "&"), m.website).href.split("#")[0]; } catch { return null; } };
    const links = [...home.matchAll(/<a\b[^>]*?href=["']([^"']+)["'][^>]*>([\s\S]{0,120})/gi)].filter((x) => /salah|salat|prayer|namaz|iqama|timetable|times/i.test(x[1] + x[2].replace(/<[^>]*>/g, " ").split("\n")[0])).map((x) => abs(x[1])).filter((u) => u?.startsWith("http") && host(u) === host(m.website));
    for (const u of [...new Set(links)].slice(0, 4)) await load(u);
    const scripts = docs.flatMap((d) => [...d.body.matchAll(/<script[^>]+?src=["']([^"']+)/gi)].map((x) => abs(x[1]))).filter((u) => u?.startsWith("http") && host(u) === host(m.website) && !/wp-includes|jquery|elementor|bootstrap/i.test(u));
    await Promise.all([...new Set(scripts)].slice(0, 12).map(load));
    for (const f of findFeeds(docs)) {
      try {
        const r = await readFeed(f), p = proven(m, r), at = r.at && km(r.at, [...lngLat(m)].reverse());
        if (r.at && at > 1.5) { notes.push(`${m.name}: ${f.type} belongs to ${r.holder}, ${at.toFixed(1)} km away`); continue; }
        if (!p.today) { notes.push(`${m.name}: ${f.type} ${f.id} — ${p.bad[0] ?? "no times for today"}`); continue; }
        found.push({ mosque_id: m.id, name: m.name, ...f }); return;      // first feed that proves itself
      } catch (e) { notes.push(`${m.name}: ${f.type} ${f.id} — ${String(e.message ?? e).slice(0, 80)}`); }
    }
  });
  // One feed for two listings: nobody has said which place the times are for, so neither is read this way.
  const n = {}; for (const f of found) (n[f.type + f.id] ??= []).push(f.name);
  const keep = found.filter((f) => n[f.type + f.id].length === 1).sort((a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name));
  for (const v of Object.values(n)) if (v.length > 1) notes.push(`shared feed, left to the Scout: ${v.join(" + ")}`);
  await writeFile(FILE, "[\n" + keep.map((f) => "  " + JSON.stringify(f)).join(",\n") + "\n]\n");
  console.log(`${keep.length} feeds written to feeds.json\n` + notes.sort().map((x) => "  · " + x).join("\n"));
}

async function send(body) {
  const h = { "Content-Type": "application/json", Authorization: `Bearer ${ANON}` };
  if (process.env.ACTIONS_ID_TOKEN_REQUEST_URL) h["x-github-oidc"] = (await (await fetch(`${process.env.ACTIONS_ID_TOKEN_REQUEST_URL}&audience=adrik-scout`, { headers: { Authorization: `bearer ${process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` } })).json()).value;
  else if (process.env.ADRIK_SCOUT_ADMIN_TOKEN) h["x-adrik-admin"] = process.env.ADRIK_SCOUT_ADMIN_TOKEN; else throw new Error("No credentials: run in GitHub Actions or set ADRIK_SCOUT_ADMIN_TOKEN");
  const r = await fetch(`${HOST}/functions/v1/scout`, { method: "POST", headers: h, body: JSON.stringify(body), signal: AbortSignal.timeout(60_000) }), j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`); return j;
}

if (process.argv[2] === "discover") await discover();
else {
  const t0 = Date.now(), ms = new Map((await mosques()).map((m) => [m.id, m])), feeds = JSON.parse(await readFile(FILE, "utf8"));
  let ok = 0, days = 0; const failed = [];
  await pool(feeds, 12, async (f) => {
    const m = ms.get(f.mosque_id); if (!m) return;
    try {
      const r = await readFeed(f), p = proven(m, r);
      if (!p.today) throw new Error(p.bad[0] ?? "no times for today");
      if (!dry) await send({ mode: "direct", mosque_id: m.id, url: r.source, feed: f.type, rows: p.rows });
      ok++; days += p.rows.length; const x = p.rows.find((x) => x.date === today);
      console.log(`✓ ${f.name}: ${PRAYERS.map((q) => x[q] ?? "sunset").join(" ")} · ${p.rows.length} day(s) [${f.type}]${p.bad.length ? ` · ${p.bad.length} day(s) refused, e.g. ${p.bad[0]}` : ""}`);
    } catch (e) { failed.push(f.name); console.log(`✗ ${f.name}: ${String(e.message ?? e).slice(0, 160)} — left to the Scout`); }
  });
  console.log(`\nDirect Reader${dry ? " (dry run)" : ""}: ${ok} of ${feeds.length} mosques, ${days} mosque-days, ${((Date.now() - t0) / 1000).toFixed(1)} s, $0 of AI`);
  if (feeds.length && ok < feeds.length / 2) process.exitCode = 1;      // most feeds down at once: fail red so GitHub emails the owner
}
