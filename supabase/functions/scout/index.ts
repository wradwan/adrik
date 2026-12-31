// Adrik Scout — reads one mosque's published schedule and writes its iqama times.
//
// Modes (POST JSON):
//   { mosque_id, force? }                      fetch the website here (collect.ts) and extract
//   { mode: "targets" }                        list mosques that still need a browser read (trusted callers)
//   { mode: "candidates", candidates: [...] }  load Google Maps sweep results into mosque_candidates (trusted)
//   { mode: "ingest", mosque_id, url, text, images: [{ media_type, data }] }
//                                              the Browser Scout (real browser, GitHub Actions) sends the
//                                              rendered page text + screenshots; Claude reads both (trusted)
// Trusted callers: GitHub Actions of wradwan/adrik on main (OIDC token in x-github-oidc, audience
// "adrik-scout"), or x-adrik-admin matching app_secrets.scout_admin_token.
// Secrets: ANTHROPIC_API_KEY and/or OPENROUTER_API_KEY; SCOUT_MODEL, SCOUT_MODEL_STRONG, SCOUT_ESCALATE_BELOW optional.
// Version: v14 (2026-11-03): browser ingest with screenshots (vision); adhan-vs-iqama decided by calculation;
//   a new standing rule ends the previous one for that prayer.
// v15: target list computed here (partial coverage + 3-day browser refresh), no database function needed.
// v16: adhan check also uses "an iqama never comes before the adhan"; unclear cases follow Claude's reading.
// v17: timetable PDFs (linked from the site, or sent by the Browser Scout) go to Claude as documents.
// v18: "Tomorrow" lines; screenshot inbox (ingest with source: "screenshot", stored as kind image).
// v19: reading rules come from rules.ts (the rulebook); ingest dry-run for test fixtures; mode "blocked" records
//   a bot check and the target list skips such sites for 7 days. Claude is told the mosque's address (location rules).
// v20: computer reader — sites that refuse automated readers are read in a person's own Chrome (source "pc-chrome",
//   stored as kind browser with notes "PC CHROME: …"); targets also lists them ("computer"); a site that refuses a
//   normal browser too is recorded as SITE CLOSED.
// v21: Maghrib check — a fixed Maghrib time before sunset or more than 45 min after it is dropped (rule maghrib-near-sunset).
// v22: the plain reader also finds day-by-day timetables compiled into the site's own script bundle (rule bundle-timetables).
// v23: Jumu'ah-only places count as covered for the daily prayers: browser and computer readers re-read them every 3 days.
// v24: Jumu'ah check (one start time shared by several slots is not a khutbah); a re-read replaces the month's Jumu'ah slots.
// v25: a screenshot is read as of the day it was taken (body.taken), so dated blocks in old fixtures keep their meaning.
// v26: model tiers (rule model-tiers) — every read goes to SCOUT_MODEL (default Claude Haiku 5.5); a read it is unsure of
//   goes again to SCOUT_MODEL_STRONG (default Claude Sonnet 5.5). Each read records its model, tokens and estimated cost.
// v27: prompt caching of the rulebook and schema (rule prompt-cache); the Browser Scout sends only the text near prayer
//   times (rule focus-text); the plain Scout's catch-up runs no longer force a re-read of an unchanged page.
// v28: each tier picks its provider by model id (rule model-providers: "vendor/model" via OpenRouter, "claude-…" direct);
//   the second read starts below SCOUT_ESCALATE_BELOW (default 0.6, was 0.8) and its reason is returned.
// v25: mode "candidates" — the GTA Google Maps sweep loads what it found into mosque_candidates (migration 009), which
//   classifies them and adds accepted ones as mosques that the rollout switches on a few at a time.
// v29: Direct Reader — mode "direct" stores times read exactly from a mosque's own feed or a proven page, with no AI model
//   (scripts/direct-reader). Mosques fed this way are skipped here, and read by Claude once a week for Jumu'ah and as an audit.
//   A page with no prayer times on it no longer goes to Claude, and an empty read is not repeated by the stronger model.
// v30: spending limits (spend.ts) — an oversized PDF is never sent to a model (rule prompt-limit); the stronger model reads a
//   mosque at most once a day, and once a week when it keeps finding no daily times (rule strong-read-limit); a page already
//   read today and unchanged is not read again (rule unchanged-but-today); the Browser Scout can have its own API key.
//   The plain reader sends only the text near prayer times and leaves unsure pages to the Browser Scout (rule plain-first-model);
//   the stronger model has a daily budget (rule daily-budget); "force" needs a trusted caller.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient, type SupabaseClient } from "jsr:@supabase/supabase-js@2";
import { createRemoteJWKSet, jwtVerify } from "npm:jose@5.9.6";
import adhan from "npm:adhan@4.4.3";
import { collect, type Doc } from "./collect.ts";
import { READ_RULES } from "./rules.ts";
import { coversAhead, fitDocs, notedUsd, plainWaits, readMark, strongAllowed, type StrongRead } from "./spend.ts";
import { focusText } from "./focus.ts";

const OR_KEY = Deno.env.get("OPENROUTER_API_KEY");
const AN_KEY = Deno.env.get("ANTHROPIC_API_KEY");
// Optional second key, so the bill shows the Browser Scout apart from the plain Scout. Without it both use AN_KEY.
const AN_KEY_BROWSER = Deno.env.get("ANTHROPIC_API_KEY_BROWSER") ?? AN_KEY;
// Rule prompt-limit: the largest prompt sent with PDFs attached (Haiku 5.5 costs five times more above 100,000 tokens).
const MAX_PROMPT = Number(Deno.env.get("SCOUT_MAX_PROMPT_TOKENS") ?? 60_000);
const STRONG_PER_DAY = Number(Deno.env.get("SCOUT_STRONG_PER_DAY") ?? 1);
// Rule daily-budget: the stronger model stops for the day at this many (estimated) dollars; the plain reader at this many reads.
const STRONG_DAILY_USD = Number(Deno.env.get("SCOUT_STRONG_DAILY_USD") ?? 0.35);
const PLAIN_READS_PER_DAY = Number(Deno.env.get("SCOUT_PLAIN_READS_PER_DAY") ?? 300);
const dayStart = (tz: string) => { const f = new Intl.DateTimeFormat("en-CA", { timeZone: tz, hour12: false, hour: "2-digit", minute: "2-digit" }).format(new Date()).split(":").map(Number);
  return new Date(Date.now() - ((f[0] % 24) * 60 + f[1] + 1) * 60_000).toISOString(); };
// Rule model-tiers: the fast, low-cost model reads first; only a read it is unsure of goes to the stronger model.
// Rule model-providers: a model id with a slash ("google/gemini-…", "anthropic/claude-…") is read through OpenRouter
// (OPENROUTER_API_KEY); a plain Claude id ("claude-haiku-5-5") goes straight to the Claude API (ANTHROPIC_API_KEY).
// So each tier can use either provider, e.g. SCOUT_MODEL=claude-haiku-5-5 and SCOUT_MODEL_STRONG=google/gemini-4-hydrogen.
const MODEL = Deno.env.get("SCOUT_MODEL") ?? (AN_KEY ? "claude-haiku-5-5" : "anthropic/claude-haiku-5.5");
const MODEL_STRONG = Deno.env.get("SCOUT_MODEL_STRONG") ?? (AN_KEY ? "claude-sonnet-5-5" : "anthropic/claude-sonnet-5.5");
// Rule model-tiers: a first read whose own confidence is below this goes to the stronger model.
const ESCALATE_BELOW = Number(Deno.env.get("SCOUT_ESCALATE_BELOW") ?? 0.6);
const viaOpenRouter = (model: string) => model.includes("/");
// USD per million tokens (input, output), Claude API list prices; Haiku 5.5 costs more above 100,000 prompt tokens.
const PRICE: Record<string, (inp: number) => [number, number]> = {
  "claude-haiku-5-5": (inp) => inp > 100_000 ? [0.5, 2.5] : [0.1, 0.5],
  "claude-sonnet-5-5": () => [2, 10], "claude-sonnet-5": () => [2, 10],
  "claude-sonnet-4-6": () => [3, 15], "claude-sonnet-4-5": () => [3, 15], "claude-opus-5-5": () => [4, 20],
};
type Usage = { model: string; input: number; output: number; usd: number | null };
// Rule prompt-cache: cached prompt tokens cost 1.25× to write and 0.1× to read (Claude API prompt caching).
function usageOf(model: string, inp: number, out: number, cacheWrite = 0, cacheRead = 0): Usage {
  const total = inp + cacheWrite + cacheRead;
  const p = PRICE[model.replace(/^anthropic\//, "").replace(/\./g, "-")]?.(total);
  return { model, input: total, output: out, usd: p ? +(((inp + 1.25 * cacheWrite + 0.1 * cacheRead) * p[0] + out * p[1]) / 1e6).toFixed(5) : null };
}
const GH_JWKS = createRemoteJWKSet(new URL("https://token.actions.githubusercontent.com/.well-known/jwks"));

const SYSTEM = `You are the Scout for Adrik, an app that tells Muslims which congregation (jama'ah) they can still reach.
Your only job: read a mosque's published prayer schedule and return the IQAMA (congregation start) times by calling the emit_timetable tool exactly once. Always call the tool; never answer in prose.

Rules (general: they apply to every mosque):
${READ_RULES}`;

const SCHEMA = {
  type: "object",
  required: ["has_iqama", "times_are", "months", "rules", "jumuah", "confidence"],
  properties: {
    mosque_name_ar: { type: ["string", "null"] },
    source_url: { type: ["string", "null"] },
    has_iqama: { type: "boolean" },
    times_are: { type: "string", enum: ["iqama", "adhan"] },
    months: { type: "array", items: { type: "object", required: ["month", "rows"], properties: {
      month: { type: "string" },
      rows: { type: "array", items: { type: "object", required: ["date"], properties: {
        date: { type: "string" }, fajr: { type: ["string", "null"] }, dhuhr: { type: ["string", "null"] },
        asr: { type: ["string", "null"] }, maghrib: { type: ["string", "null"] }, isha: { type: ["string", "null"] } } } } } } },
    rules: { type: "array", items: { type: "object", required: ["prayer", "kind", "valid_from"], properties: {
      prayer: { type: "string", enum: ["fajr", "dhuhr", "asr", "maghrib", "isha"] },
      kind: { type: "string", enum: ["fixed", "offset_from_adhan", "sunset", "sunset_offset"] },
      minutes: { type: ["integer", "null"] }, fixed_time: { type: ["string", "null"] },
      valid_from: { type: "string" }, valid_to: { type: ["string", "null"] } } } },
    second_jamaah: { type: "array", items: { type: "object", required: ["date", "prayer", "seq", "time"], properties: {
      date: { type: "string" }, prayer: { type: "string" }, seq: { type: "integer" }, time: { type: "string" }, label: { type: ["string", "null"] } } } },
    jumuah: { type: "array", items: { type: "object", required: ["slot", "khutbah_time"], properties: {
      slot: { type: "integer" }, khutbah_time: { type: "string" }, salah_time: { type: ["string", "null"] },
      salah_offset_min: { type: ["integer", "null"] }, language: { type: ["string", "null"] } } } },
    special: { type: "array", items: { type: "object", required: ["date", "name", "start_time"], properties: {
      date: { type: "string" }, name: { type: "string" }, start_time: { type: "string" } } } },
    facilities: { type: "object", properties: { womens_section: { type: ["boolean", "null"] }, parking: { type: ["boolean", "null"] }, accessible: { type: ["boolean", "null"] } } },
    confidence: { type: "number" },
    notes: { type: ["string", "null"] },
  },
};

type Img = { media_type: string; data: string };
// deno-lint-ignore no-explicit-any
type Out = Record<string, any>;
type Att = { images: Img[]; docs: Pick<Doc, "media_type" | "data">[]; key?: string };

const userMsg = (text: string, mosqueName: string, today: string, browser: boolean) =>
  `Mosque: ${mosqueName}. Today is ${today}. Extract this month and next month if published. Call emit_timetable with the result.` +
  (browser ? `\nThis was read in a real browser after the page's scripts ran. Below is the rendered text (including embedded widgets). Screenshots of the prayer-times areas and any timetable images follow the text.` : "") +
  `\n\n${text}`;

function parseLooseJson(s: string) {
  const a = s.indexOf("{"), b = s.lastIndexOf("}");
  if (a < 0 || b < 0) throw new Error("no JSON in text reply: " + s.slice(0, 300));
  return JSON.parse(s.slice(a, b + 1));
}

async function extractOpenRouter(model: string, text: string, mosqueName: string, today: string, att: Att, browser: boolean) {
  const content = [{ type: "text", text: userMsg(text, mosqueName, today, browser) },
    ...att.images.map((i) => ({ type: "image_url", image_url: { url: `data:${i.media_type};base64,${i.data}` } })),
    ...att.docs.map((d, n) => ({ type: "file", file: { filename: `timetable-${n + 1}.pdf`, file_data: `data:${d.media_type};base64,${d.data}` } }))];
  const r = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: { "Authorization": `Bearer ${OR_KEY}`, "Content-Type": "application/json", "HTTP-Referer": "https://adrik.app", "X-Title": "Adrik Scout" },
    body: JSON.stringify({
      model, max_tokens: 8000, temperature: 0, usage: { include: true },   // OpenRouter returns the real cost
      messages: [{ role: "system", content: SYSTEM }, { role: "user", content }],
      tools: [{ type: "function", function: { name: "emit_timetable", description: "Return the extracted iqama schedule.", parameters: SCHEMA } }],
      tool_choice: "auto",
    }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error(JSON.stringify(j));
  const msg = j.choices?.[0]?.message;
  const call = msg?.tool_calls?.[0];
  const out = call ? JSON.parse(call.function.arguments) : parseLooseJson(msg?.content ?? "");
  const u = usageOf(model, j.usage?.prompt_tokens ?? 0, j.usage?.completion_tokens ?? 0);
  if (typeof j.usage?.cost === "number") u.usd = +j.usage.cost.toFixed(5);
  out._usage = [u];
  return out;
}

// Rule prompt-cache: the rulebook and the schema are the same on every read, so they are cached (tools and system
// come first in the prompt; the breakpoint on the system block covers both).
const anthropicPrompt = (model: string, text: string, mosqueName: string, today: string, att: Att, browser: boolean) => ({
  model, system: [{ type: "text", text: SYSTEM, cache_control: { type: "ephemeral" } }],
  tools: [{ name: "emit_timetable", description: "Return the extracted iqama schedule.", input_schema: SCHEMA }],
  messages: [{ role: "user", content: [{ type: "text", text: userMsg(text, mosqueName, today, browser) },
    ...att.images.map((i) => ({ type: "image", source: { type: "base64", media_type: i.media_type, data: i.data } })),
    ...att.docs.map((d) => ({ type: "document", source: { type: "base64", media_type: "application/pdf", data: d.data } }))] }],
});
const anthropicHeaders = (att: Att) => ({ "x-api-key": (att.key ?? AN_KEY)!, "anthropic-version": "2023-06-01", "content-type": "application/json" });
// Rule prompt-limit: how large this prompt would be, from the token counting endpoint (no charge). null = could not be counted.
async function countTokens(text: string, mosqueName: string, today: string, att: Att, browser: boolean): Promise<number | null> {
  if (!(att.key ?? AN_KEY)) return null;
  try {
    const model = viaOpenRouter(MODEL) ? "claude-haiku-5-5" : MODEL;
    const r = await fetch("https://api.anthropic.com/v1/messages/count_tokens", { method: "POST", headers: anthropicHeaders(att),
      body: JSON.stringify(anthropicPrompt(model, text, mosqueName, today, att, browser)), signal: AbortSignal.timeout(30_000) });
    const n = r.ok ? (await r.json()).input_tokens : null;
    return typeof n === "number" ? n : null;
  } catch { return null; }
}

async function extractAnthropic(model: string, text: string, mosqueName: string, today: string, att: Att, browser: boolean) {
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST", headers: anthropicHeaders(att),
    body: JSON.stringify({ ...anthropicPrompt(model, text, mosqueName, today, att, browser), max_tokens: 8000 }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error(JSON.stringify(j));
  const tool = j.content?.find((c: { type: string }) => c.type === "tool_use");
  const out = tool ? tool.input : parseLooseJson(j.content?.filter((c: { type: string }) => c.type === "text").map((c: { text: string }) => c.text).join("\n") ?? "");
  const u = j.usage ?? {};
  out._usage = [usageOf(model, u.input_tokens ?? 0, u.output_tokens ?? 0, u.cache_creation_input_tokens ?? 0, u.cache_read_input_tokens ?? 0)];
  return out;
}

// Rule no-empty-reads: does this text hold a schedule at all? At least three prayer names (or Jumu'ah) and a clock time.
function hasTimes(text: string): boolean {
  if (!/\d{1,2}\s*[:.]\s*\d{2}/.test(text)) return false;
  const names = [/fa?jj?a?r|subh|\u0641\u062c\u0631/i, /(?:dh?|zh?|th)[ou]h?[ua]?h?[ua]?r|\u0638\u0647\u0631/i, /\b'?as[ae]?r\b|\u0639\u0635\u0631/i, /m[au]gh?[ie]?r[ie]b|\u0645\u063a\u0631\u0628/i, /\b[ie]shaa?|\u0639\u0634\u0627/i];
  return names.filter((r) => r.test(text)).length >= 3 || /ju+mm?u?'?a|friday prayer|khutba|\u062c\u0645\u0639\u0629/i.test(text);
}
// Rule direct-feeds: a mosque whose own feed was read in the last 36 hours keeps the feed's times.
async function fedDirect(db: SupabaseClient, id: string): Promise<boolean> {
  const { count } = await db.from("sources").select("id", { count: "exact", head: true }).eq("mosque_id", id).eq("kind", "platform_api")
    .gte("fetched_at", new Date(Date.now() - 36 * 36e5).toISOString());
  return (count ?? 0) > 0;
}
// The weekly Claude read of such a mosque updates only Jumu'ah; its daily times are compared with the feed and the result is noted.
async function auditFeed(db: SupabaseClient, m: Out, out: Out, today: string) {
  const { data } = await db.from("iqama_rows").select("prayer,iqama_time").eq("mosque_id", m.id).eq("date", today).eq("seq", 1);
  const got = resolvedFor(out, today) as Record<string, unknown>;
  const diff = (data ?? []).filter((r) => r.prayer !== "maghrib" && /^\d/.test(String(got[r.prayer] ?? "")) && String(got[r.prayer]).padStart(5, "0") !== r.iqama_time.slice(0, 5))
    .map((r) => `${r.prayer} feed ${r.iqama_time.slice(0, 5)}, page read ${got[r.prayer]}`);
  out.months = []; out.rules = []; out.second_jamaah = []; out._audit = true;
  out.notes = `[Audit of the direct feed: ${diff.length ? "DIFFERENT — " + diff.join("; ") : "same"}. Daily times stay the feed's.] ${out.notes ?? ""}`.trim();
}
function extractWith(model: string, text: string, mosqueName: string, today: string, att: Att, browser: boolean) {
  if (viaOpenRouter(model)) { if (!OR_KEY) throw new Error(`${model} needs OPENROUTER_API_KEY`); return extractOpenRouter(model, text, mosqueName, today, att, browser); }
  if (!(att.key ?? AN_KEY)) throw new Error(`${model} needs ANTHROPIC_API_KEY`);
  return extractAnthropic(model, text, mosqueName, today, att, browser);
}
// Rule model-tiers: read with MODEL; when that read is unsure (its confidence under ESCALATE_BELOW, or the adhan check
// cannot tell adhan from iqama), read again with MODEL_STRONG and keep the stronger read. Both reads' tokens are counted,
// and the reason for the second read is returned so each run shows why reads were sent on.
// Rule strong-read-limit: `mayUseStrong` says whether this mosque may have a second read now. When it may not, the unsure
// first read is returned marked `_unsure`, and the caller stores none of its times.
async function extract(m: Out, text: string, mosqueName: string, today: string, att: Att, browser: boolean, mayUseStrong: () => Promise<string | null>) {
  const first = await extractWith(MODEL, text, mosqueName, today, att, browser);
  const low = (first.confidence ?? 0) < ESCALATE_BELOW, unclear = adhanVerdict(m, first).verdict === "unclear";
  first._first = { confidence: first.confidence ?? null };
  // Rule no-empty-reads: nothing found on a page that shows no prayer times is a correct answer, not an unsure one.
  const empty = !(first.months ?? []).some((x: Out) => x.rows?.length) && !(first.rules ?? []).length && !(first.jumuah ?? []).length;
  if (empty && !hasTimes(text) && !att.docs.length && att.images.length <= 1) return first;
  if (!(low || unclear) || !MODEL_STRONG || MODEL_STRONG === MODEL) return first;
  const why = [low ? `confidence ${first.confidence ?? "?"} < ${ESCALATE_BELOW}` : "", unclear ? "adhan check unclear" : ""].filter(Boolean).join(" and ");
  const wait = await mayUseStrong();
  if (wait) { first._unsure = `${why}; ${wait}`; return first; }
  const second = await extractWith(MODEL_STRONG, text, mosqueName, today, att, browser);
  second._usage = [...first._usage, ...second._usage];
  second._first = { confidence: first.confidence ?? null, escalated: why };
  second.notes = `${second.notes ?? ""} [Read again with ${MODEL_STRONG}: ${MODEL} was unsure (${why}).]`.trim();
  return second;
}
// Rule strong-read-limit: null = the stronger model may read this mosque now, otherwise why not.
// Counted apart for each reader: the plain reader sees only text, the Browser Scout also sees screenshots.
async function strongGate(db: SupabaseClient, m: Out, kind: "website" | "browser"): Promise<string | null> {
  const { data } = await db.from("sources").select("fetched_at,notes").eq("mosque_id", m.id).eq("kind", kind).eq("model", MODEL_STRONG).order("fetched_at", { ascending: false }).limit(10);
  const wait = strongAllowed((data ?? []) as StrongRead[], new Date(), m.tz ?? "America/Toronto", STRONG_PER_DAY);
  if (wait) return wait;
  const { data: spent } = await db.from("sources").select("notes").eq("model", MODEL_STRONG).gte("fetched_at", dayStart("America/Toronto")).limit(1000);
  const usd = notedUsd((spent ?? []).map((x) => x.notes));
  return usd >= STRONG_DAILY_USD ? `the stronger model's budget for today ($${STRONG_DAILY_USD}) is used` : null;
}
// An unsure read is recorded (with its cost) but none of its times are stored: what the app shows stays as it was.
async function storeUnsure(db: SupabaseClient, m: Out, out: Out, hash: string, url: string, kind: string, today: string, notePrefix = "") {
  const { data: src } = await db.from("sources").insert({ mosque_id: m.id, kind, url, raw_hash: hash, confidence: out.confidence, model: MODEL, needs_review: true,
    notes: `${notePrefix}UNSURE, not stored: ${out._unsure}. ${out.notes ?? ""}${readMark(false)}${usageNote(out)}` }).select("id").single();
  return { status: "unsure", model: MODEL, usage: usageSum(out), source_id: src?.id, rows: 0, rules: 0, jumuah: 0, confidence: out.confidence, needs_review: true, notes: out.notes,
    stored_as: `not stored (unsure: ${out._unsure})`, resolved_today: { date: today, jumuah: [] } };
}
const usageNote = (out: Out) => { const u: Usage[] = out._usage ?? []; const usd = u.reduce((a, x) => a + (x.usd ?? 0), 0);
  return u.length ? ` [Model: ${u.map((x) => `${x.model} ${x.input} in / ${x.output} out tokens`).join(" + ")}; ≈ $${usd.toFixed(4)}.]` : ""; };
const usageSum = (out: Out) => { const u: Usage[] = out._usage ?? [];
  return { models: u.map((x) => x.model), first_confidence: out._first?.confidence ?? null, escalated: out._first?.escalated ?? null, input_tokens: u.reduce((a, x) => a + x.input, 0), output_tokens: u.reduce((a, x) => a + x.output, 0), usd: +u.reduce((a, x) => a + (x.usd ?? 0), 0).toFixed(5) }; };
// Name plus address, so Claude can tell this mosque's location from another branch (rule location-picker).
const label = (m: Out) => (m.address ? `${m.name} (${m.address})` : m.name) as string;

async function sha256(s: string) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

async function trusted(req: Request, db: SupabaseClient): Promise<boolean> {
  const oidc = req.headers.get("x-github-oidc");
  if (oidc) {
    try {
      const { payload } = await jwtVerify(oidc, GH_JWKS, { issuer: "https://token.actions.githubusercontent.com", audience: "adrik-scout" });
      return payload.repository === "wradwan/adrik" && payload.ref === "refs/heads/main";
    } catch { return false; }
  }
  const admin = req.headers.get("x-adrik-admin");
  if (!admin) return false;
  const { data } = await db.from("app_secrets").select("value").eq("name", "scout_admin_token").maybeSingle();
  return !!data?.value && data.value === admin;
}


// What the extraction says for one date — returned to the Browser Scout so it can check answer keys.
function resolvedFor(out: Out, date: string, heldBack = false) {
  const p: Record<string, string | null> = {};
  for (const k of ["fajr", "dhuhr", "asr", "maghrib", "isha"]) {
    // Held-back (adhan) rows are not used by the app, so they are not part of what it will show.
    const row = heldBack ? undefined : (out.months ?? []).flatMap((m: Out) => m.rows ?? []).find((r: Out) => r.date === date);
    const rule = (out.rules ?? []).find((r: Out) => r.prayer === k && r.valid_from <= date && (!r.valid_to || r.valid_to >= date));
    p[k] = row?.[k] ?? (rule ? (rule.kind === "fixed" ? rule.fixed_time : rule.kind === "sunset" ? "sunset" : `${rule.kind === "sunset_offset" ? "sunset" : "adhan"}+${rule.minutes}`) : null);
  }
  return { date, ...p, jumuah: (out.jumuah ?? []).map((j: Out) => ({ khutbah: j.khutbah_time, salah: j.salah_time ?? null })) };
}

// Are these times the adhan (prayer start) rather than iqama? Compare with the calculated adhan for the
// mosque's location and date: if most Fajr/Dhuhr/Asr/Isha times sit within 3 minutes of the adhan, they
// are adhan times and are held back. Decided by arithmetic, not by how the page labels its table.
function lngLat(m: Out): [number, number] {
  // geom comes back as EWKB hex for a POINT: 01 01000020 E6100000 <x:8 bytes LE> <y:8 bytes LE>
  try {
    const h = String(m.geom ?? "");
    const off = h.length >= 50 ? 18 : 10;
    const dbl = (i: number) => new DataView(new Uint8Array(h.slice(off + i, off + i + 16).match(/../g)!.map((b) => parseInt(b, 16))).buffer).getFloat64(0, true);
    const x = dbl(0), y = dbl(16);
    if (isFinite(x) && isFinite(y) && Math.abs(y) <= 90) return [x, y];
  } catch { /* fall through */ }
  return [-79.70, 43.65]; // Peel Region
}
function adhanVerdict(m: Out, out: Out): { verdict: "adhan" | "iqama" | "unclear" | "unknown"; close: number; early: number; total: number } {
  const [lng, lat] = lngLat(m);
  const at = (madhab: unknown) => { const p = adhan.CalculationMethod.NorthAmerica(); p.madhab = madhab as typeof p.madhab; return p; };
  const own = at(m.asr_madhhab === "hanafi" ? adhan.Madhab.Hanafi : adhan.Madhab.Shafi), shafi = at(adhan.Madhab.Shafi);
  const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: m.tz ?? "America/Toronto", hour12: false, hour: "2-digit", minute: "2-digit" });
  const mins = (d: Date) => { const [h, mi] = fmt.format(d).split(":").map(Number); return (h % 24) * 60 + mi; };
  const hm = (t: string) => { const [h, mi] = t.split(":").map(Number); return h * 60 + mi; };
  let close = 0, early = 0, total = 0;
  const rows = (out.months ?? []).flatMap((mo: Out) => mo.rows ?? []).slice(0, 10);
  for (const r of rows) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(r.date)) continue;
    const c = new adhan.Coordinates(lat, lng), d = new Date(r.date + "T12:00:00Z");
    const t = new adhan.PrayerTimes(c, d, own), ts = new adhan.PrayerTimes(c, d, shafi);
    for (const k of ["fajr", "dhuhr", "asr", "isha"]) {
      if (!r[k] || !/^\d{1,2}:\d{2}/.test(r[k])) continue;
      total++;
      const v = hm(r[k]);
      if (Math.abs(v - mins(t[k as "fajr"])) <= 3) close++;
      // An iqama can never come before the adhan. Earliest possible adhan: Shafi Asr.
      if (v < mins(ts[k as "fajr"]) - 5) early++;
    }
  }
  const verdict: "adhan" | "iqama" | "unclear" | "unknown" = total < 3 ? "unknown" : early > 0 || close / total >= 0.6 ? "adhan" : close / total <= 0.25 ? "iqama" : "unclear";
  return { verdict, close, early, total };
}

// Rule maghrib-near-sunset: a Maghrib jama'ah starts shortly after sunset. A fixed Maghrib time before sunset or more
// than 45 minutes after it is wrong for that date (typically a time not updated after a clock change): it is dropped
// before storing, and the read is noted. Sunset/offset rules are unaffected.
function sunsetMin(m: Out, date: string): number {
  const [lng, lat] = lngLat(m);
  const t = new adhan.PrayerTimes(new adhan.Coordinates(lat, lng), new Date(date + "T12:00:00Z"), adhan.CalculationMethod.NorthAmerica());
  const [h, mi] = new Intl.DateTimeFormat("en-CA", { timeZone: m.tz ?? "America/Toronto", hour12: false, hour: "2-digit", minute: "2-digit" }).format(t.maghrib).split(":").map(Number);
  return (h % 24) * 60 + mi;
}
function checkMaghrib(m: Out, out: Out): void {
  const bad: string[] = [];
  const off = (date: string, t: string) => { const [h, mi] = String(t).split(":").map(Number); return h * 60 + mi - sunsetMin(m, date); };
  for (const mo of out.months ?? []) for (const r of mo.rows ?? []) {
    if (!r.maghrib || !/^\d{4}-\d{2}-\d{2}$/.test(r.date) || !/^\d{1,2}:\d{2}/.test(r.maghrib)) continue;
    const d = off(r.date, r.maghrib);
    if (d < -2 || d > 45) { bad.push(`${r.date} ${r.maghrib}`); r.maghrib = null; }
  }
  out.rules = (out.rules ?? []).filter((u: Out) => {
    if (u.prayer !== "maghrib" || u.kind !== "fixed" || !u.fixed_time || !/^\d{4}-\d{2}-\d{2}$/.test(String(u.valid_from))) return true;
    const d = off(u.valid_from, u.fixed_time);
    if (d < -2 || d > 45) { bad.push(`rule from ${u.valid_from} ${u.fixed_time}`); return false; }
    return true;
  });
  if (bad.length) out.notes = `${out.notes ?? ""} [Maghrib check: dropped ${bad.length} Maghrib time(s) not within sunset..sunset+45 min (${bad.slice(0, 3).join("; ")}${bad.length > 3 ? "; …" : ""}).]`.trim();
}

// Rule jumuah-shared-start: two Jumu'ah slots cannot share one khutbah time. A khutbah time repeated across slots whose
// salah times differ is the day's prayer-start (Begins / adhan) time, not a khutbah: each slot keeps its salah time as
// its only time (khutbah = salah, as in rule jumuah-start-iqamah).
function checkJumuah(out: Out): void {
  const js: Out[] = out.jumuah ?? [], fixed: string[] = [];
  for (const j of js) {
    const same = js.filter((x) => x.khutbah_time === j.khutbah_time);
    if (same.length > 1 && new Set(same.map((x) => x.salah_time)).size > 1 && j.salah_time && j.salah_time !== j.khutbah_time) {
      fixed.push(`${j.khutbah_time}→${j.salah_time}`); j.shared = true;
    }
  }
  for (const j of js) if (j.shared) { j.khutbah_time = j.salah_time; j.salah_offset_min = 0; delete j.shared; }
  if (fixed.length) out.notes = `${out.notes ?? ""} [Jumu'ah check: one start time shared by several slots is not a khutbah; each slot keeps its salah time (${fixed.join(", ")}).]`.trim();
}

// Arithmetic decides when it is clear; when it is not, Claude's reading of the page decides.
function classify(m: Out, out: Out) {
  const av = adhanVerdict(m, out);
  return { av, isAdhan: av.verdict === "adhan" || (av.verdict !== "iqama" && !out.has_iqama) };
}

async function store(db: SupabaseClient, m: Out, out: Out, hash: string, url: string, kind: string, notePrefix = "") {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: m.tz }).format(new Date());
  const { av, isAdhan } = classify(m, out);
  const needsReview = isAdhan || (out.confidence ?? 0) < 0.8 || (av.verdict === "iqama" && !out.has_iqama);
  const check = av.total ? ` [Adhan check: ${av.close}/${av.total} within 3 min of the calculated adhan, ${av.early} before it → ${isAdhan ? "held back as adhan" : "stored as iqama"}.]` : "";
  // Rules strong-read-limit, read-economy: each read records whether it found daily times, so fruitless ones are not repeated.
  const daily = !isAdhan && coversAhead(out, today), mark = readMark(daily || !!out._audit);
  const { data: src } = await db.from("sources").insert({
    mosque_id: m.id, kind, url: out.source_url ?? url, raw_hash: hash,
    confidence: out.confidence, model: (out._usage ?? []).at(-1)?.model ?? MODEL, notes: notePrefix + (out.notes ?? "") + check + mark + usageNote(out), needs_review: needsReview,
  }).select("id").single();
  const sid = src!.id;

  const rows: Record<string, unknown>[] = [];
  for (const mo of out.months ?? []) for (const r of mo.rows ?? []) {
    for (const p of ["fajr", "dhuhr", "asr", "maghrib", "isha"]) {
      if (r[p] && !/^0?0:00/.test(r[p])) rows.push({ mosque_id: m.id, date: r.date, prayer: p, seq: 1, iqama_time: r[p], source_id: sid, quarantined: isAdhan });
    }
  }
  for (const s of out.second_jamaah ?? []) rows.push({ mosque_id: m.id, date: s.date, prayer: s.prayer, seq: s.seq, iqama_time: s.time, label: s.label, source_id: sid });
  if (rows.length) await db.from("iqama_rows").upsert(rows, { onConflict: "mosque_id,date,prayer,seq" });

  const rules = (out.rules ?? []).map((r: Out) => ({ mosque_id: m.id, prayer: r.prayer, kind: r.kind, minutes: r.minutes, fixed_time: r.fixed_time, valid_from: r.valid_from, valid_to: r.valid_to, source_id: sid }));
  if (rules.length) {
    // A new rule replaces the older one for that prayer: end the older rule the day before.
    for (const r of rules) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(r.valid_from))) continue;
      const dayBefore = new Date(Date.parse(`${r.valid_from}T12:00:00Z`) - 864e5).toISOString().slice(0, 10);
      await db.from("iqama_rules").update({ valid_to: dayBefore }).eq("mosque_id", m.id).eq("prayer", r.prayer)
        .lt("valid_from", r.valid_from).or(`valid_to.is.null,valid_to.gte.${r.valid_from}`);
    }
    await db.from("iqama_rules").upsert(rules, { onConflict: "mosque_id,prayer,valid_from" });
  }

  const jum = (out.jumuah ?? []).map((j: Out) => ({ mosque_id: m.id, slot: j.slot, khutbah_time: j.khutbah_time, salah_time: j.salah_time, salah_offset_min: j.salah_offset_min ?? 30, language: j.language, valid_from: today.slice(0, 8) + "01", source_id: sid }));
  if (jum.length) {
    await db.from("jumuah_slots").upsert(jum, { onConflict: "mosque_id,slot,valid_from" });
    // Rule rule-replacement: a re-read replaces the month's Jumu'ah slots — slots the page no longer lists are removed.
    await db.from("jumuah_slots").delete().eq("mosque_id", m.id).eq("valid_from", jum[0].valid_from).gt("slot", Math.max(...jum.map((j: Out) => Number(j.slot) || 0)));
  }

  const spec = (out.special ?? []).map((s: Out) => ({ mosque_id: m.id, date: s.date, name: s.name, start_time: s.start_time, source_id: sid }));
  if (spec.length) await db.from("special_jamaah").insert(spec);

  const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
  if (out.mosque_name_ar && !m.name_ar) patch.name_ar = out.mosque_name_ar;
  for (const k of ["womens_section", "parking", "accessible"]) if (out.facilities?.[k] != null) patch[k] = out.facilities[k];
  await db.from("mosques").update(patch).eq("id", m.id);

  return { status: "ok", provider: (out._usage ?? []).map((x: Usage) => viaOpenRouter(x.model) ? "openrouter" : "anthropic").join("+"), model: (out._usage ?? []).at(-1)?.model ?? MODEL, usage: usageSum(out), source_id: sid, rows: rows.length, rules: rules.length, jumuah: jum.length,
    confidence: out.confidence, needs_review: needsReview, notes: out.notes, stored_as: isAdhan ? "held back (times match the adhan)" : "iqama",
    adhan_check: av, covers_ahead: daily, resolved_today: resolvedFor(out, today, isAdhan) };
}

// Rule daily-targets: mosques the Browser Scout should read today — every active mosque with a website (new ones
// included) with fewer than all five prayers covered today (rows or standing rules), or last read by the browser
// more than 3 days ago. Rule bot-check: sites that refused the reader in the last 7 days are listed as blocked.
// Rule computer-reader: those are listed in "computer" for a person's own browser to read, unless that browser was
// refused too (SITE CLOSED) in the last 7 days. Reads made in a person's browser do not count as automated reads.
async function browserTargets(db: SupabaseClient) {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto" }).format(new Date());
  const [{ data: ms }, { data: rows }, { data: rules }, { data: srcs }, { data: feeds }, { data: unsure }] = await Promise.all([
    db.from("mosques").select("id,name,website,community,jumuah_only,geom,tz").eq("active", true).not("website", "is", null),
    db.from("iqama_rows").select("mosque_id,prayer").eq("date", today).eq("quarantined", false).limit(5000),
    db.from("iqama_rules").select("mosque_id,prayer").lte("valid_from", today).or(`valid_to.is.null,valid_to.gte.${today}`).limit(5000),
    db.from("sources").select("mosque_id,fetched_at,notes").eq("kind", "browser").order("fetched_at", { ascending: false }).limit(5000),
    db.from("sources").select("mosque_id").eq("kind", "platform_api").gte("fetched_at", new Date(Date.now() - 36 * 36e5).toISOString()),
    db.from("sources").select("mosque_id,fetched_at").eq("kind", "website").like("notes", "UNSURE%").gte("fetched_at", new Date(Date.now() - 7 * 864e5).toISOString()).order("fetched_at", { ascending: false }).limit(1000),
  ]);
  // Rule plain-first-model: a page the plain reader was unsure of is read in the browser next, even if older times still cover today.
  const handed = new Map<string, string>(); for (const x of unsure ?? []) if (!handed.has(x.mosque_id)) handed.set(x.mosque_id, x.fetched_at);
  const fed = new Set((feeds ?? []).map((x) => x.mosque_id));   // rule direct-feeds: read from their own feed today
  const cov = new Map<string, Set<string>>();
  for (const x of [...(rows ?? []), ...(rules ?? [])]) { const s = cov.get(x.mosque_id) ?? new Set(); s.add(x.prayer); cov.set(x.mosque_id, s); }
  const lastBrowser = new Map<string, { at: string; bot: boolean }>(), lastPc = new Map<string, { at: string; closed: boolean }>();
  for (const x of srcs ?? []) {
    if (/^(PC CHROME|SITE CLOSED)/.test(x.notes ?? "")) { if (!lastPc.has(x.mosque_id)) lastPc.set(x.mosque_id, { at: x.fetched_at, closed: /^SITE CLOSED/.test(x.notes ?? "") }); }
    else if (!lastBrowser.has(x.mosque_id)) lastBrowser.set(x.mosque_id, { at: x.fetched_at, bot: /^BOT CHECK/.test(x.notes ?? "") });
  }
  const stale = Date.now() - 3 * 864e5, botWait = Date.now() - 7 * 864e5;
  // Rule bot-check: a site that showed a bot check is not visited again for 7 days.
  // Rule jumuah-only-places: a Jumu'ah-only place never misses a daily prayer, so only the 3-day refresh applies.
  const all = (ms ?? []).map((m) => ({ ...m, covered: m.jumuah_only ? 5 : cov.get(m.id)?.size ?? 0, last_browser: lastBrowser.get(m.id)?.at ?? null, bot: !!lastBrowser.get(m.id)?.bot }));
  const blocked = all.filter((m) => m.bot && m.last_browser && Date.parse(m.last_browser) > botWait && m.covered < 5);
  const week = Date.now() - 7 * 864e5;
  const waitsForBrowser = (m: { id: string; last_browser: string | null }) => handed.has(m.id) && (!m.last_browser || Date.parse(m.last_browser) < Date.parse(handed.get(m.id)!));
  const targets = all.filter((m) => !blocked.includes(m) && !(fed.has(m.id) && (!m.last_browser || Date.parse(m.last_browser) > week)))
    .filter((m) => m.covered < 5 || (m.last_browser && Date.parse(m.last_browser) < stale) || waitsForBrowser(m))
    .map((m) => ({ ...m, reason: m.covered < 5 ? `missing ${5 - m.covered} prayer(s) today` : waitsForBrowser(m) ? "the plain reader was unsure" : "browser refresh (every 3 days)" }))
    .sort((a, b) => Number(a.community !== "sunni") - Number(b.community !== "sunni") || a.name.localeCompare(b.name));
  const computer = all.filter((m) => m.bot && m.last_browser && Date.parse(m.last_browser) > Date.now() - 8 * 864e5)
    .filter((m) => { const pc = lastPc.get(m.id); return !(pc?.closed && Date.parse(pc.at) > botWait) && !(m.jumuah_only && pc && Date.parse(pc.at) > stale); });
  return { targets, blocked: blocked.map((m) => ({ id: m.id, name: m.name, website: m.website, since: m.last_browser, reason: "bot check: read in a person's browser (computer reader) or from a screenshot" })),
    computer: computer.map((m) => ({ id: m.id, name: m.name, website: m.website, covered_today: m.covered, last_computer_read: lastPc.get(m.id)?.at ?? null })) };
}

Deno.serve(async (req) => {
  try {
    if (!OR_KEY && !AN_KEY) return Response.json({ error: "set OPENROUTER_API_KEY or ANTHROPIC_API_KEY" }, { status: 500 });
    const body = await req.json();
    const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

    if (body.mode === "targets") {
      if (!await trusted(req, db)) return Response.json({ error: "not allowed" }, { status: 403 });
      return Response.json(await browserTargets(db));
    }

    if (body.mode === "candidates") {   // docs/mosque_registry.md: the Google Maps sweep (scripts/gta_sweep.py) sends what it found
      if (!await trusted(req, db)) return Response.json({ error: "not allowed" }, { status: 403 });
      const items = Array.isArray(body.candidates) ? body.candidates : [];
      if (!items.length || items.length > 500) return Response.json({ error: "send 1-500 candidates per call" }, { status: 400 });
      const { data, error } = await db.rpc("upsert_candidates", { items });
      if (error) return Response.json({ error: error.message }, { status: 500 });
      return Response.json({ status: "ok", ...data });
    }

    const { data: m, error } = await db.from("mosques").select("*").eq("id", body.mosque_id).single();
    if (error || !m) return Response.json({ error: "mosque not found" }, { status: 404 });
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: m.tz }).format(new Date());

    // Rule direct-feeds / certified-pages: times read without a model. Checked again here before anything is stored.
    if (body.mode === "direct") {
      if (!await trusted(req, db)) return Response.json({ error: "not allowed" }, { status: 403 });
      const ok = (t: unknown) => t == null || /^([01]\d|2[0-3]):[0-5]\d$/.test(String(t));
      const rows: Out[] = (Array.isArray(body.rows) ? body.rows : []).slice(0, 400);
      if (!rows.length || !rows.every((r) => /^\d{4}-\d{2}-\d{2}$/.test(r?.date) && ["fajr", "dhuhr", "asr", "maghrib", "isha"].every((p) => ok(r[p])))) return Response.json({ error: "rows must be dated HH:MM times" }, { status: 400 });
      const page = body.feed === "page";
      const out: Out = { has_iqama: true, times_are: "iqama", months: [{ month: "direct", rows }], rules: [], jumuah: [], confidence: 1,
        notes: page ? "DIRECT PAGE: read by the proven page parser, no AI model." : `DIRECT FEED: ${String(body.feed).slice(0, 30)}, read exactly as published, no AI model.`,
        _usage: [{ model: "direct-reader", input: 0, output: 0, usd: 0 }] };
      checkMaghrib(m, out);
      const { av, isAdhan } = classify(m, out);
      if (isAdhan) return Response.json({ error: `refused: these look like prayer-start times (${av.close}/${av.total} match the adhan, ${av.early} before it)` }, { status: 422 });
      return Response.json(await store(db, m, out, await sha256(JSON.stringify(rows)), body.url ?? m.website, page ? "browser" : "platform_api"));
    }

    if (body.mode === "blocked") {   // rule bot-check: record it, never force past it
      if (!await trusted(req, db)) return Response.json({ error: "not allowed" }, { status: 403 });
      const reason = String(body.reason ?? "the site showed a bot check to the browser reader").slice(0, 300);
      const notes = body.source === "pc-chrome"   // a person's own browser was refused too: the site is closed to everyone
        ? `SITE CLOSED: ${reason}. A normal browser is refused too; needs the mosque's other channel.`
        : `BOT CHECK: ${reason}. Not read automatically; read in a person's browser (computer reader) or from a screenshot.`;
      const { data: src } = await db.from("sources").insert({ mosque_id: m.id, kind: "browser", url: body.url ?? m.website, needs_review: true, notes }).select("id").single();
      return Response.json({ status: "blocked", source_id: src?.id });
    }

    if (body.mode === "ingest") {
      if (!await trusted(req, db)) return Response.json({ error: "not allowed" }, { status: 403 });
      const text = String(body.text ?? "").slice(0, 120_000);
      const images: Img[] = (Array.isArray(body.images) ? body.images : []).slice(0, 4)
        .filter((i: Img) => /^image\/(png|jpeg|webp|gif)$/.test(i?.media_type) && typeof i?.data === "string" && i.data.length < 5_000_000);
      const docs = (Array.isArray(body.docs) ? body.docs : []).slice(0, 2)
        .filter((d: Img) => d?.media_type === "application/pdf" && typeof d?.data === "string" && d.data.length < 6_500_000);
      const hash = await sha256(text + [...images, ...docs].map((i) => i.data.slice(0, 2000)).join("|"));
      const shot = body.source === "screenshot";   // a community member's screenshot of the mosque's own site
      const pc = body.source === "pc-chrome";      // read in a person's own Chrome (rule computer-reader)
      const intro = shot ? `A community member sent this screenshot of ${m.name}'s own website (${body.url ?? m.website ?? "site"}), taken ${body.taken ?? today}. ${text}`
        : pc ? `This site refuses automated readers, so it was read in a person's own Chrome on their computer. Below is the rendered text of the prayer-time block(s) the page showed (after clicking any "prayer times" opener), then any Jumu'ah lines on the page.\n\n${text}`
        : text;
      // Rule shown-date: a screenshot shows the day it was taken, so it is read as of that day (a "Friday Prayers,
      // November 6" block in a 4 Nov screenshot is still ahead, even when the fixture is re-read weeks later).
      const asOf = shot && /^\d{4}-\d{2}-\d{2}$/.test(String(body.taken ?? "")) ? String(body.taken) : today;
      const att: Att = { images, docs, key: AN_KEY_BROWSER };
      const fit = await fitDocs<Att["docs"][number]>(docs, (d) => countTokens(intro, label(m), asOf, { ...att, docs: d }, !shot && !pc), MAX_PROMPT);
      att.docs = fit.docs;
      if (docs.length && !fit.docs.length && !images.length && !hasTimes(text)) return Response.json({ error: `the PDF is too large to read (rule prompt-limit: ${fit.dropped})` }, { status: 413 });
      // The answer-key check, test fixtures and a person's own screenshot or browser read always get the full reading.
      const free = !!body.dry || !!body.check || shot || pc;
      const out = await extract(m, intro, label(m), asOf, att, !shot && !pc, () => free ? Promise.resolve(null) : strongGate(db, m, "browser"));
      if (fit.dropped) out.notes = `${out.notes ?? ""} [PDF not sent: ${fit.dropped}.]`.trim();
      if (out._unsure) return Response.json(await storeUnsure(db, m, out, hash, body.url ?? m.website, "browser", today));
      checkMaghrib(m, out);
      checkJumuah(out);
      if (body.dry) {   // test fixture: read with every rule, write nothing
        const { av, isAdhan } = classify(m, out);
        return Response.json({ status: "dry", model: (out._usage ?? []).at(-1)?.model ?? MODEL, usage: usageSum(out), confidence: out.confidence, notes: out.notes, stored_as: isAdhan ? "held back (times match the adhan)" : "iqama",
          adhan_check: av, rows: (out.months ?? []).reduce((n: number, mo: Out) => n + (mo.rows?.length ?? 0), 0), rules: out.rules?.length ?? 0, jumuah: out.jumuah?.length ?? 0,
          resolved_today: resolvedFor(out, String(body.taken ?? today), isAdhan) });
      }
      if (await fedDirect(db, m.id)) await auditFeed(db, m, out, today);
      return Response.json({ ...(await store(db, m, out, hash, body.url ?? m.website, shot ? "image" : "browser", pc ? "PC CHROME: " : "")), images: images.length, docs: docs.length });
    }

    if (!m.website) return Response.json({ error: "mosque has no website" }, { status: 400 });
    // This mode is open to the public key the app ships, so it can never be made to spend: "force" needs a trusted caller, and
    // the day's plain reads are capped (rule daily-budget).
    if (body.force && !await trusted(req, db)) return Response.json({ error: "force is not allowed" }, { status: 403 });
    if (!body.force) {
      const { count: readsToday } = await db.from("sources").select("id", { count: "exact", head: true }).eq("kind", "website").gte("fetched_at", dayStart("America/Toronto"));
      if ((readsToday ?? 0) >= PLAIN_READS_PER_DAY) return Response.json({ status: "today's plain reads are used up (rule daily-budget)" });
      const { data: recent } = await db.from("sources").select("fetched_at,notes").eq("mosque_id", m.id).eq("kind", "website").order("fetched_at", { ascending: false }).limit(10);
      if (plainWaits((recent ?? []) as StrongRead[], new Date())) return Response.json({ status: "no daily times in its last plain reads; the Browser Scout reads it, and this reader once a week" });
    }
    const fed = !body.force && await fedDirect(db, m.id);
    if (fed) {   // rule direct-feeds: Claude reads it once a week only
      const { data: lastRead } = await db.from("sources").select("fetched_at").eq("mosque_id", m.id).in("kind", ["website", "browser"]).order("fetched_at", { ascending: false }).limit(1).maybeSingle();
      if (lastRead && Date.parse(lastRead.fetched_at) > Date.now() - 7 * 864e5) return Response.json({ status: "read from the mosque's own feed" });
    }
    if (!body.force) {   // rule certified-pages: the Browser Scout read this page today or yesterday without a model, and re-checks it weekly
      const { count: paged } = await db.from("sources").select("id", { count: "exact", head: true }).eq("mosque_id", m.id).eq("kind", "browser")
        .like("notes", "DIRECT PAGE%").gte("fetched_at", new Date(Date.now() - 36 * 36e5).toISOString());
      if ((paged ?? 0) > 0) return Response.json({ status: "read directly by the Browser Scout" });
    }
    const page = await collect(m.website), { urls, docs } = page;
    const text = focusText(page.text);   // rule focus-text: news, menus and donation appeals are neither sent nor count as a change
    if (!body.force && !docs.length && !hasTimes(text)) return Response.json({ status: "no prayer times in the plain page; the Browser Scout reads it" });
    const hash = await sha256(text + docs.map((d) => d.data.slice(0, 4000)).join("|"));
    const { data: last } = await db.from("sources").select("raw_hash,fetched_at").eq("mosque_id", m.id).eq("kind", "website").order("fetched_at", { ascending: false }).limit(1).maybeSingle();
    // Rule unchanged-but-today: an unchanged page is skipped only when the mosque already has times for today (dated
    // rows, or a standing rule that covers today). Sites that show only "today's" times (Masjid Al-Farooq) often keep
    // the same text day after day, and skipping them left today with no times at all.
    // Read once already today (Toronto), an unchanged page would only give the same answer again: the 4:30 and 9:00 am
    // catch-up runs skip it.
    if (!body.force && last?.raw_hash === hash) {
      if (new Intl.DateTimeFormat("en-CA", { timeZone: m.tz }).format(new Date(last.fetched_at)) === today) return Response.json({ status: "unchanged since it was read earlier today" });
      const { count: rowsToday } = await db.from("iqama_rows").select("mosque_id", { count: "exact", head: true }).eq("mosque_id", m.id).eq("date", today);
      const { count: rulesToday } = await db.from("iqama_rules").select("mosque_id", { count: "exact", head: true }).eq("mosque_id", m.id)
        .lte("valid_from", today).or(`valid_to.is.null,valid_to.gte.${today}`);
      if ((rowsToday ?? 0) > 0 || (rulesToday ?? 0) > 0) return Response.json({ status: "unchanged" });
    }
    const fit = await fitDocs(docs, (d) => countTokens(text, label(m), today, { images: [], docs: d }, false), MAX_PROMPT);
    if (docs.length && !fit.docs.length && !hasTimes(text)) return Response.json({ status: `the site's only timetable is a PDF too large to read (rule prompt-limit: ${fit.dropped})` });
    const out = await extract(m, text, label(m), today, { images: [], docs: fit.docs }, false, () => body.force ? Promise.resolve(null)
      : fit.docs.length ? strongGate(db, m, "website") : Promise.resolve("the Browser Scout reads it next, with screenshots (rule plain-first-model)"));
    if (fit.dropped) out.notes = `${out.notes ?? ""} [PDF not sent: ${fit.dropped}.]`.trim();
    if (out._unsure) return Response.json(await storeUnsure(db, m, out, hash, urls[0], "website", today));
    checkMaghrib(m, out);
    checkJumuah(out);
    if (fed) await auditFeed(db, m, out, today);
    return Response.json(await store(db, m, out, hash, urls[0], "website"));
  } catch (e) {
    return Response.json({ error: String(e) }, { status: 500 });
  }
});
