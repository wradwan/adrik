// Adrik Browser Scout — reads mosque sites in a real browser, the way a person does.
//
// For each target mosque it opens the site in Chromium, lets the page's scripts run, follows
// "prayer times" links, and collects:
//   - the rendered text of every frame (embedded widgets included)
//   - screenshots of the blocks that hold prayer times (found by prayer names on screen), including
//     pop-ups and tabs opened by buttons like "See prayer times"
//   - schedule data a page keeps in its own code (inline scripts)
//   - timetable images the site posts (monthly calendars, Ramadan charts, ...)
// It sends that to the scout edge function (mode "ingest"), where Claude reads the text and the
// screenshots and stores the iqama times with the same rules as the regular Scout.
//
// Usage:
//   node scout.mjs                      read every mosque the database says needs a browser read
//   node scout.mjs --id <uuid> --url <site> [--id … --url …]   read specific mosques
//   node scout.mjs --check [--id …]     read the mosques in answer-keys.json and compare with their keys
//   node scout.mjs --dry --url <url>    capture only (no Claude, no database); writes ./out/
//   node scout.mjs --image <file> --id <uuid> [--taken YYYY-MM-DD] [--url <site>] [--dry]
//                                       screenshot inbox: a community member's screenshot of the mosque's own site,
//                                       read with the same rules (--dry: read only, store nothing)
// Every lesson is a general rule in supabase/functions/scout/rules.ts; --check reports each rule as passing,
// failing or untested, from the rule ids listed in answer-keys.json.
// Auth: in GitHub Actions a GitHub OIDC token is used automatically; elsewhere set ADRIK_SCOUT_ADMIN_TOKEN.
import { chromium } from "playwright";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
// The page parser (rule certified-pages) needs scripts/direct-reader installed; without it every page simply goes to Claude as before.
const { readPage: readDirect, prayerFingerprint } = await import("../direct-reader/lib.mjs").catch(() => { console.log("Direct page parser not installed (npm install in scripts/direct-reader): every page goes to Claude"); return { readPage: () => ({}), prayerFingerprint: () => "" }; });

const API = process.env.ADRIK_SCOUT_URL ?? "https://fbowvnwytutltsdnjcxb.supabase.co/functions/v1/scout";
// Public anon key (same one the web app ships); the function also requires a trusted caller.
const ANON = process.env.ADRIK_ANON_KEY ?? "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImZib3d2bnd5dHV0bHRzZG5qY3hiIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTI5MzIzNDEsImV4cCI6MjEwODUwODM0MX0.nLpuv5rDvdka8tfuZ3Ic_T1SdceNtPDTzfhkg6NEYVc";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36 AdrikScout/0.2";
const LINK_RE = /prayer|salah|salat|namaz|iqama|iqamah|jamaat|timing|timetable|اوقات|الصلاة/i;
// Rule bot-check: challenge pages are recognised and left alone (never solved or forced).
const BOT_TITLE = /just a moment|attention required|verify you are human|checking your browser|security check|are you a robot|access denied/i;
const BOT_TEXT = /verify you are human|checking (if )?the site connection( is)? secur|checking your browser|enable javascript and cookies to continue|requires cookies to be enabled|performing security verification|needs to review the security of your connection|you have been blocked|access denied|forbidden|don't have permission to access/i;
const BOT_URL = /\/\.well-known\/sgcaptcha|\/cdn-cgi\/challenge-platform|[?&]__cf_chl|captcha/i;
// Prayer-time providers hosting a mosque's times on their own site (same list as collect.ts WIDGET_HOSTS).
const WIDGET_HOSTS = /(^|\.)(prayertimedisplay\.com|mawaqit\.net|masjidal\.com|athanplus\.com|themasjidapp\.(org|net|com)|masjidbox\.com|mazjid\.com|madinaapps\.com|masjidiapp\.com|masjidplus\.com)$/i;
const IMG_RE = /prayer|salah|salat|namaz|timetable|time-?table|iqama|jamaat|schedule|calendar|ramadan|timing|monthly/i;

const args = process.argv.slice(2);
const flag = (f) => args.includes(f);
const values = (f) => args.flatMap((a, i) => (a === f ? [args[i + 1]] : []));

async function authHeaders() {
  if (process.env.ACTIONS_ID_TOKEN_REQUEST_URL) {
    const r = await fetch(`${process.env.ACTIONS_ID_TOKEN_REQUEST_URL}&audience=adrik-scout`, { headers: { Authorization: `bearer ${process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` } });
    return { "x-github-oidc": (await r.json()).value };
  }
  if (process.env.ADRIK_SCOUT_ADMIN_TOKEN) return { "x-adrik-admin": process.env.ADRIK_SCOUT_ADMIN_TOKEN };
  throw new Error("No credentials: run in GitHub Actions or set ADRIK_SCOUT_ADMIN_TOKEN");
}

async function call(body) {
  // Rule time-limits: a Scout call that does not answer within 200 s is abandoned (the function itself stops at ~150 s).
  const r = await fetch(API, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${ANON}`, ...(await authHeaders()) }, body: JSON.stringify(body), signal: AbortSignal.timeout(200_000) });
  const j = await r.json().catch(() => ({ error: `HTTP ${r.status}` }));
  if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
  return j;
}

const bare = (h) => h.replace(/^www\./i, "").toLowerCase();

// Rendered text of a frame, including text a plain innerText misses:
//   rule shadow-widgets: web components (Masjidal's <masjidal-widget>, ...) keep their text in a shadow root;
//   rule flutter-apps: a Flutter web app draws on a canvas, so its accessibility tree is switched on first.
const PAGE_TEXT = async () => {
  const ph = document.querySelector("flt-semantics-placeholder");
  if (ph && !document.querySelector("flt-semantics")) { ph.click(); await new Promise((r) => setTimeout(r, 2500)); }
  const parts = [document.body?.innerText ?? ""];
  const walk = (root) => {
    for (const el of root.querySelectorAll("*")) {
      if (!el.shadowRoot) continue;
      const t = [...el.shadowRoot.children].filter((c) => !/^(STYLE|SCRIPT|LINK|TEMPLATE)$/.test(c.tagName)).map((c) => c.innerText || "").join("\n").trim();
      if (t) parts.push(`--- <${el.tagName.toLowerCase()}> widget ---\n` + t);
      walk(el.shadowRoot);
    }
  };
  walk(document);
  const sem = [...document.querySelectorAll("flt-semantics")];
  if (sem.length) {
    const own = (e) => {
      const l = e.getAttribute("aria-label");
      if (l) return l.trim();
      let t = e.textContent || "";
      for (const c of e.querySelectorAll("flt-semantics")) if (c.parentElement?.closest("flt-semantics") === e) t = t.replace(c.textContent || "", "");
      return t.trim();
    };
    const lines = sem.map(own).filter(Boolean).map((s) => s.replace(/\s*\n\s*/g, " "));
    if (lines.length) parts[0] = lines.join("\n");   // the app's whole text (its plain innerText drops some labels)
  }
  return parts.filter((p) => p.trim()).join("\n\n");
};

// Marks the smallest on-screen elements that list at least three prayer names (and are not marked yet).
const MARK_BLOCKS = (tag) => {
  const names = [/\bfaj[a]?r\b|\bsubh\b/i, /\bdh?uh?r\b|\bzuhr\b|\bzohr\b|\bduhr\b/i, /\basr\b/i, /\bmagh?rib\b/i, /\bisha\b/i];
  const hits = (t) => names.filter((r) => r.test(t)).length;
  const shadowText = (el) => el.shadowRoot
    ? [...el.shadowRoot.children].filter((c) => !/^(STYLE|SCRIPT|LINK|TEMPLATE)$/.test(c.tagName)).map((c) => c.innerText || "").join("\n") : "";
  const ok = [];
  for (const el of document.querySelectorAll("body *")) {
    const t = (el.innerText || "") || shadowText(el);   // a web component's host is photographed whole (rule shadow-widgets)
    if (t.length > 2500 || hits(t) < 3 || !/\d{1,2}:\d{2}/.test(t)) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 120 || r.height < 80) continue;
    ok.push(el);
  }
  // Smallest blocks, widened to keep column headers (Adhan / Iqamah) in the picture.
  const widen = (el) => {
    let e = el.closest("table") ?? el;
    for (let k = 0; k < 3 && e.parentElement; k++) {
      const p = e.parentElement, pt = p.innerText || "", et = e.innerText || "";
      if (pt.length > et.length + 300 || !/iqam|adhan|athan|azan|jama|begins|start/i.test(pt.replace(et, ""))) break;
      e = p;
    }
    return e;
  };
  const minimal = [...new Set(ok.filter((el) => !ok.some((o) => o !== el && el.contains(o))).map(widen))].filter((el) => !el.closest("[data-adrik-block]"));
  minimal.slice(0, 3).forEach((el, i) => el.setAttribute("data-adrik-block", `${tag}-${i}`));
  return Math.min(minimal.length, 3);
};

// Marks buttons and tabs that open a prayer-times pop-up or panel ("See prayer times", "Salah timings").
const MARK_OPENERS = () => {
  const re = /prayer|salah|salat|namaz|iqama|iqamah|jamaat|timings?/i;
  const sel = 'button, [role=button], [role=tab], summary, a[href="#"], a[href^="#"], a[href^="javascript"], [data-toggle], [data-bs-toggle], .elementor-tab-title';
  const out = [];
  for (const el of document.querySelectorAll(sel)) {
    const t = (el.innerText || el.getAttribute("aria-label") || "").trim();
    const r = el.getBoundingClientRect();
    if (t.length < 3 || t.length > 40 || !re.test(t) || r.width === 0 || r.height === 0) continue;
    el.setAttribute("data-adrik-open", String(out.length));
    out.push(t);
    if (out.length >= 3) break;
  }
  return out;
};

let pass = 0;
// Rendered text of every frame plus screenshots of the prayer-time blocks now on screen.
async function grab(page, out, label) {
  const texts = [];
  for (const f of page.frames()) {
    try { const t = await f.evaluate(PAGE_TEXT); if (t.trim()) texts.push((f === page.mainFrame() ? "" : `--- widget ${f.url()} ---\n`) + t.slice(0, 30_000)); } catch { /* detached */ }
  }
  out.text.push(`=== ${label} ===\n` + texts.join("\n\n"));
  for (const f of page.frames()) {
    if (out.images.length >= 3) break;
    const tag = `p${++pass}`;
    let n = 0;
    try { n = await f.evaluate(MARK_BLOCKS, tag); } catch { continue; }
    let failed = false;
    for (let i = 0; i < n && out.images.length < 3; i++) {
      try {
        const buf = await f.locator(`[data-adrik-block="${tag}-${i}"]`).first().screenshot({ type: "jpeg", quality: 85, timeout: 8_000 });
        out.images.push({ media_type: "image/jpeg", data: buf.toString("base64"), why: `prayer block (${label}) on ${f.url()}` });
      } catch { failed = true; }
    }
    // Some widgets cannot be cropped from inside (they block scrolling): photograph the whole widget instead.
    if (failed && f !== page.mainFrame() && out.images.length < 3) {
      try {
        const buf = await (await f.frameElement()).screenshot({ type: "jpeg", quality: 85, timeout: 10_000 });
        out.images.push({ media_type: "image/jpeg", data: buf.toString("base64"), why: `whole widget ${f.url()}` });
      } catch { /* skip */ }
    }
  }
}

// Rule certified-pages: the page parser (no AI) reads the text a visitor sees; every part of the page must agree.
function directRead(m, text, date) {
  const seen = new Map();
  for (const part of text.split(/\n(?==== |--- )/)) {
    if (/^=== schedule data in the page code/.test(part.trim())) continue;   // what the page displays wins
    const r = readDirect(m, part, date).row;
    if (r) seen.set([r.fajr, r.dhuhr, r.asr, r.isha].join(), r);
  }
  return seen.size === 1 ? [...seen.values()][0] : null;
}
const sameDaily = (row, got) => ["fajr", "dhuhr", "asr", "isha"].every((p) => String(got?.[p] ?? "").padStart(5, "0") === row[p]);
// Trusted without AI only after agreeing with Claude's own read on a weekday and on a weekend day (weekend Isha often
// differs), and only for 7 days at a time: then Claude checks the page again.
function certified(h, now = Date.now()) {
  const c = h?.cert ?? [], day = (x) => new Date(x.at + "T12:00:00Z").getUTCDay(), we = (x) => day(x) === 0 || day(x) === 6;
  return c.some(we) && c.some((x) => !we(x)) && now - Date.parse(c.at(-1).at + "T12:00:00Z") < 7 * 864e5;
}

class BotCheck extends Error {}
const SCHEDULED = !!process.env.ACTIONS_ID_TOKEN_REQUEST_URL;   // running as the scheduled GitHub reader
// A challenge page (Cloudflare, SiteGround, captcha) or a short refusal (HTTP 401/403/406/429): the site
// does not let automated readers in. Long pages that merely mention "captcha" (contact forms) are not refusals.
async function botCheck(page, status) {
  const title = await page.title().catch(() => "");
  const text = await page.evaluate(() => (document.body?.innerText ?? "").slice(0, 4000)).catch(() => "");
  const challenge = page.frames().some((f) => /challenges\.cloudflare\.com|hcaptcha\.com\/captcha|turnstile/i.test(f.url()));
  const short = text.length < 2500;
  const why = BOT_TITLE.test(title) ? title.trim()
    : short && BOT_URL.test(page.url()) ? "captcha page"
    : short && challenge ? "challenge widget"
    : short && BOT_TEXT.test(text) ? (text.match(BOT_TEXT)?.[0] ?? "refusal")
    : short && [401, 403, 406, 429].includes(status) ? `HTTP ${status}` : null;
  return why ? `${why}${status && status !== 200 ? ` (HTTP ${status})` : ""} at ${page.url()}` : null;
}

async function readPage(page, url, out) {
  const resp = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 35_000 });
  await page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {});
  await page.waitForTimeout(3_000);
  const bot = await botCheck(page, resp?.status());
  if (bot) throw new BotCheck(bot);
  await grab(page, out, page.url());
  // Schedules some sites keep in their page code (e.g. a WordPress prayer plugin's settings).
  const data = await page.$$eval("script:not([src])", (els) => els.map((e) => e.textContent || "")
    .filter((t) => t.length < 60_000 && /fajr/i.test(t) && /isha/i.test(t) && /\d{1,2}:\d{2}/.test(t)).map((t) => t.slice(0, 15_000))).catch(() => []);
  if (data.length) out.text.push(`=== schedule data in the page code of ${page.url()} (use only where its structure is explicit; what the page displays wins) ===\n` + data.slice(0, 2).join("\n\n"));
  // Open prayer-times pop-ups, tabs and accordions, then read what appears.
  const openers = await page.evaluate(MARK_OPENERS).catch(() => []);
  for (const [i, label] of openers.entries()) {
    try {
      const before = page.url();
      await page.locator(`[data-adrik-open="${i}"]`).first().click({ timeout: 5_000 });
      await page.waitForTimeout(2_500);
      if (page.url().split("#")[0] !== before.split("#")[0]) { await page.goBack({ timeout: 15_000 }).catch(() => {}); continue; }
      await grab(page, out, `${page.url()} after clicking "${label}"`);
      await page.keyboard.press("Escape").catch(() => {});
    } catch { /* not clickable */ }
  }
  // Timetable images posted on the page.
  // Rule heading-images: an image under a prayer-times heading counts even if its name and alt text say nothing.
  const imgs = await page.$$eval("img", (els) => {
    const heads = [...document.querySelectorAll("h1,h2,h3,h4,h5,h6")];
    const headBefore = (e) => { let last = ""; for (const h of heads) { if (h.compareDocumentPosition(e) & Node.DOCUMENT_POSITION_FOLLOWING) last = h.innerText || ""; else break; } return last.trim().slice(0, 80); };
    return els.map((e) => ({ src: e.currentSrc || e.src, alt: e.alt || "", title: e.title || "", w: e.naturalWidth, h: e.naturalHeight, heading: headBefore(e) }));
  });
  for (const im of imgs) {
    if (out.images.length >= 4) break;
    if (im.w < 400 || im.h < 300 || !(IMG_RE.test(`${im.src} ${im.alt} ${im.title}`) || /prayer|salah|salat|namaz|iqama|jamaat|timing|timetable|schedule/i.test(im.heading))) continue;
    try {
      const r = await page.request.get(im.src, { timeout: 15_000 });
      const type = (r.headers()["content-type"] ?? "").split(";")[0];
      const body = await r.body();
      if (/^image\/(png|jpeg|webp|gif)$/.test(type) && body.length < 3_500_000) out.images.push({ media_type: type, data: body.toString("base64"), why: `timetable image ${im.src}${im.heading ? ` under heading "${im.heading}"` : ""}` });
    } catch { /* skip */ }
  }
  return page.$$eval("a[href]", (as) => as.map((a) => ({ href: a.href, text: (a.innerText || a.title || "").trim().slice(0, 80) })));
}

// Rule time-limits: one site may take at most SITE_LIMIT_S seconds in the browser; a site that stalls (it hung the
// whole daily run for 43 minutes from GitHub's network) is closed and left for the next run.
const SITE_LIMIT_MS = Number(process.env.SCOUT_SITE_LIMIT_S ?? 150) * 1000;
async function captureLimited(browser, site) {
  const box = {};
  let timer;
  const stop = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`stalled: no result after ${SITE_LIMIT_MS / 1000}s — left for the next run`)), SITE_LIMIT_MS); });
  try { return await Promise.race([capture(browser, site, box), stop]); }
  finally { clearTimeout(timer); await box.ctx?.close().catch(() => {}); }
}
// Images Claude refuses (wider or taller than 8000 px) are dropped before sending; JPEG/PNG sizes read from the header.
function imageSize(buf) {
  if (buf[0] === 0x89 && buf[1] === 0x50) return [buf.readUInt32BE(16), buf.readUInt32BE(20)];
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    for (let i = 2; i < buf.length - 9;) {
      if (buf[i] !== 0xff) { i++; continue; }
      const m = buf[i + 1], len = buf.readUInt16BE(i + 2);
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return [buf.readUInt16BE(i + 7), buf.readUInt16BE(i + 5)];
      i += 2 + len;
    }
  }
  return null;
}
const fits = (im) => { const d = imageSize(Buffer.from(im.data, "base64")); return !d || (d[0] <= 7900 && d[1] <= 7900); };

// Rule focus-text: Claude is billed per token, and most of a page's text (menus, news, donation appeals, footers) has
// nothing to do with prayer times. Only the lines near a prayer word, a clock time or a schedule word are sent, with a
// few lines of context each side; section headers are always kept and skipped stretches become "…".
// Same text as supabase/functions/scout/focus.ts (spend.test.mjs checks it).
const KEY_LINE = /\b(fa?jr|subh|dh?uh?r|zuhr|zohr|asr|magh?rib|isha|jumu?'?ah?|jumm?ah?|khutb|iqam|iqaam|adhan|athan|azan|jama'?a?h?|jamaat|salah|salat|namaz|prayers?|sunrise|shuruq|taraweeh|ramadan|eid|timetable|schedule)|\d{1,2}\s?[:.]\s?\d{2}|الصلاة|اوقات|الفجر|الظهر|العصر|المغرب|العشاء|الجمعة/i;
const CLOCK = /\b\d{1,2}\s?[:.]\s?\d{2}\b/;
function focusText(text, around = 6, max = 40_000) {
  const lines = text.split("\n"), keep = new Uint8Array(lines.length);
  lines.forEach((l, i) => {
    if (/^(===|---) /.test(l) || /^\(\d+ screenshot/.test(l)) keep[i] = 1;
    else if (KEY_LINE.test(l)) for (let k = Math.max(0, i - around); k <= Math.min(lines.length - 1, i + around); k++) keep[k] = 1;
  });
  const out = [];
  lines.forEach((l, i) => { if (keep[i]) out.push(l); else if (out.at(-1) !== "…") out.push("…"); });
  return out.join("\n").slice(0, max);
}

async function capture(browser, site, box = {}) {
  const ctx = await browser.newContext({ userAgent: UA, viewport: { width: 1280, height: 1000 }, deviceScaleFactor: 1.5, locale: "en-CA", timezoneId: "America/Toronto" });
  box.ctx = ctx;
  const page = await ctx.newPage();
  const out = { text: [], images: [], pages: [site] };
  try {
    let links;
    try { links = await readPage(page, site, out); } catch (e) {
      if (e instanceof BotCheck) return { blocked: e.message };
      // Rule bot-check: a server that refuses or drops the reader's connection is refusing automated readers too.
      const refused = String(e).match(/net::ERR_(CONNECTION_REFUSED|CONNECTION_RESET|CONNECTION_CLOSED|EMPTY_RESPONSE)/);
      if (refused) return { blocked: `connection refused (${refused[0]}) at ${site}` };
      throw e;
    }
    const base = new URL(page.url());
    const next = [...new Map(links.filter((l) => {
      // Same-site prayer-times pages, plus "Prayer Times" links to a provider's page on another site (rule widget-links).
      try { const u = new URL(l.href); return (bare(u.host) === bare(base.host) || WIDGET_HOSTS.test(u.host)) && (LINK_RE.test(l.text) || LINK_RE.test(u.pathname) || WIDGET_HOSTS.test(u.host)) && u.href.split("#")[0] !== page.url().split("#")[0]; } catch { return false; }
    }).map((l) => [l.href.split("#")[0], l])).values()].slice(0, 2);
    for (const l of next) { try { out.pages.push(l.href); await readPage(page, l.href.split("#")[0], out); } catch { /* skip (a bot check on a sub-page just ends that page) */ } }
    if (!out.images.length) {   // nothing recognisable: one screenshot of the top of the home page
      await page.goto(site, { waitUntil: "domcontentloaded", timeout: 35_000 }).catch(() => {});
      await page.waitForTimeout(4_000);
      const buf = await page.screenshot({ type: "jpeg", quality: 80, clip: { x: 0, y: 0, width: 1280, height: 2400 }, fullPage: true }).catch(() => null);
      if (buf) out.images.push({ media_type: "image/jpeg", data: buf.toString("base64"), why: "top of home page" });
    }
  } finally { await ctx.close(); }
  const images = out.images.filter(fits);
  if (images.length < out.images.length) out.text.push(`(${out.images.length - images.length} screenshot(s) larger than 8000 px left out)`);
  const full = out.text.join("\n\n");
  return { text: focusText(full), fullChars: full.length, full: full.slice(0, 250_000), images, pages: out.pages };
}

// Compare what Claude extracted with an answer key (times "HH:MM"; rules "sunset", "sunset+3", "adhan+5").
// Maghrib is compared loosely: a sunset rule and a fixed time a few minutes after sunset are the same jama'ah.
function compare(key, got) {
  const diffs = [];
  for (const p of ["fajr", "dhuhr", "asr", "maghrib", "isha"]) {
    const want = key.times?.[p], have = got?.[p];
    if (!want || have === want) continue;
    const sunsetish = (v) => v && (/^sunset/.test(v) || /^1[6-8]:\d\d$/.test(v));
    if (p === "maghrib" && sunsetish(want) && sunsetish(have)) continue;
    diffs.push(`${p}: key ${want}, got ${have ?? "nothing"}`);
  }
  const wantJ = (key.jumuah ?? []).map((j) => j.khutbah).sort(), haveJ = (got?.jumuah ?? []).map((j) => j.khutbah).sort();
  if (wantJ.length && wantJ.join() !== haveJ.join()) diffs.push(`jumu'ah khutbah: key ${wantJ.join(", ")}, got ${haveJ.join(", ") || "nothing"}`);
  return diffs;
}

const keyFile = new URL("./answer-keys.json", import.meta.url);
const keys = JSON.parse(await readFile(keyFile, "utf8"));
const mediaType = (f) => /\.png$/i.test(f) ? "image/png" : /\.webp$/i.test(f) ? "image/webp" : "image/jpeg";

// Screenshot inbox: no browser needed.
async function readScreenshot({ file, id, taken, url, dry }) {
  const data = (await readFile(file)).toString("base64");
  return call({ mode: "ingest", source: "screenshot", dry, mosque_id: id, url, taken, text: "", images: [{ media_type: mediaType(file), data }] });
}
if (values("--image").length && !flag("--check")) {
  const ids = values("--id"), taken = values("--taken"), urls = values("--url");
  for (const [i, file] of values("--image").entries()) {
    try {
      const res = await readScreenshot({ file, id: ids[i], taken: taken[i] ?? taken[0], url: urls[i], dry: flag("--dry") });
      console.log(`• ${file}: ${res.status === "dry" ? "dry run, " : ""}${res.rows} rows, ${res.rules} rules, ${res.jumuah} jumu'ah, confidence ${res.confidence}, stored as ${res.stored_as}`);
      if (res.status === "dry") console.log("    " + JSON.stringify(res.resolved_today) + "\n    notes: " + res.notes);
    } catch (e) { process.exitCode = 1; console.log(`• ${file}: ERROR ${String(e).slice(0, 200)}`); }
  }
  process.exit();
}

// Per-rule test report (rule ids come from the rulebook; keys list the rules they exercise).
const { RULES } = await import(new URL("../../supabase/functions/scout/rules.ts", import.meta.url));
const ruleIds = new Set(RULES.map((r) => r.id));
for (const k of keys.keys) for (const r of k.rules ?? []) if (!ruleIds.has(r)) throw new Error(`answer key ${k.name}: unknown rule "${r}"`);
const ruleResult = new Map();   // id -> { pass: [], fail: [], stale: [] }
const record = (key, status) => { for (const r of key.rules ?? []) { const e = ruleResult.get(r) ?? { pass: [], fail: [], stale: [] }; e[status].push(key.name); ruleResult.set(r, e); } };

const browser = await chromium.launch();
try {
  let targets;
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto" }).format(new Date());
  const chosen = (k) => !values("--id").length || values("--id").includes(k.mosque_id);
  if (flag("--dry")) targets = values("--url").map((u) => ({ name: u, website: u }));
  else if (flag("--check")) targets = [...new Map(keys.keys.filter((k) => chosen(k) && !k.image && !k.doc).map((k) => [k.mosque_id, { id: k.mosque_id, name: k.name, website: k.url }])).values()];
  else if (values("--id").length) {
    const urls = values("--url");
    const known = urls.length ? [] : (await call({ mode: "targets" })).targets;
    targets = values("--id").map((id, i) => ({ id, website: urls[i] ?? known.find((k) => k.id === id)?.website }));
  }
  else {
    const t = await call({ mode: "targets" });
    // Rule daily-targets: least recently read first (never-read first), Sunni first, so a long list is worked through in
    // turn instead of always from the top of the alphabet; at most SCOUT_MAX_READS reads per run (cost cap; 150 covers the whole GTA list).
    targets = t.targets.sort((a, b) => Number(a.community !== "sunni") - Number(b.community !== "sunni") || String(a.last_browser ?? "").localeCompare(String(b.last_browser ?? "")));
    const max = Number(process.env.SCOUT_MAX_READS ?? 150);
    if (targets.length > max) { console.log(`Browser Scout: ${targets.length} due, reading the ${max} least recently read (the rest wait for the next run)`); targets = targets.slice(0, max); }
    for (const b of t.blocked ?? []) console.log(`• ${b.name}: skipped — ${b.reason} (since ${String(b.since).slice(0, 10)})`);
  }
  console.log(`Browser Scout: ${targets.length} mosque(s)`);
  let fails = 0;
  // Rule account-errors: a Claude account problem (key refused, credit used up) fails every read the same way, so the run
  // stops at the first one and ends red: GitHub then emails the owner, instead of a green run full of silent errors.
  const ACCOUNT_ERR = /authentication_error|invalid x-api-key|credit balance|insufficient[_ ](quota|credits)|billing|permission_error|No auth credentials|Payment Required/i;
  let accountError = null;
  // Rule read-economy: what earlier runs learned about each site (kept between runs in the GitHub Actions cache).
  // A page that has not changed since a read that stored several days of times is not sent to Claude again (for up to
  // 7 days); a site whose last three reads gave no usable times is read once a week; at most SCOUT_MAX_CLAUDE reads
  // go to Claude per run. The answer-key check and manual runs always read.
  const ECONOMY = !flag("--check") && !flag("--dry") && !values("--id").length;
  const STATE = process.env.SCOUT_STATE ?? ".scout-state/read-history.json";
  const hist = ECONOMY ? JSON.parse(await readFile(STATE, "utf8").catch(() => "{}")) : {};
  const MAX_CLAUDE = Number(process.env.SCOUT_MAX_CLAUDE ?? 60), DAY = 864e5;
  let claudeCalls = 0, economySkips = 0, directReads = 0, capReached = false;
  const spend = { reads: 0, escalated: 0, input: 0, output: 0, usd: 0 };   // rule model-tiers: what this run cost
  const verdict = (line, key, diffs, stale) => {
    if (stale) { record(key, "stale"); console.log(`${line}\n    ⚠ ${stale}`); return; }
    record(key, diffs.length ? "fail" : "pass");
    if (diffs.length) fails++;
    console.log(`${line}\n    ${diffs.length ? "✗ " + diffs.join("\n    ✗ ") : "✓ matches the answer key"}`);
  };
  // Rule time-limits: stop starting new reads after RUN_BUDGET minutes so the job ends cleanly before GitHub's limit.
  const runStart = Date.now(), RUN_BUDGET_MS = Number(process.env.SCOUT_RUN_BUDGET_MIN ?? 38) * 60_000;
  // Rule parallel-reads: daily runs read SCOUT_CONCURRENCY sites at once (each in its own browser context), so the
  // whole GTA list fits in one run; the answer-key check stays one at a time so its log reads in order.
  const WORKERS = flag("--check") ? 1 : Math.max(1, Number(process.env.SCOUT_CONCURRENCY ?? 4));
  let next = 0, skipped = 0, noClaude = false, waiting = 0;
  const readOne = async (t) => {
    const t0 = Date.now();
    const h = hist[t.id];
    if (ECONOMY && h) {
      const last3 = (h.outcomes ?? []).slice(-3);
      if (last3.length === 3 && last3.every((o) => o.kind !== "times") && Date.now() - Date.parse(last3[2].at) < 7 * DAY) {
        economySkips++; console.log(`• ${t.name ?? t.website}: skipped — no daily times in its last 3 reads; next read after ${new Date(Date.parse(last3[2].at) + 7 * DAY).toISOString().slice(0, 10)} (rule read-economy)`); return;
      }
    }
    // Rule account-errors: without a working Claude account only the pages trusted without AI are still read.
    if (noClaude && !certified(h)) { waiting++; return; }
    try {
      const cap = await captureLimited(browser, t.website);
      const live = (k) => k.mosque_id === t.id && !k.image && !k.doc;
      const keyFor = (d) => keys.keys.find((k) => live(k) && d >= k.valid_from && d <= k.valid_to) ?? keys.keys.find(live);
      if (cap.blocked) {
        const line = `• ${t.name ?? t.website}: bot check — not read (${cap.blocked})`;
        // Refusals depend on the reader's network, so only the scheduled reader (GitHub Actions) records them.
        if (!flag("--dry") && SCHEDULED) await call({ mode: "blocked", mosque_id: t.id, url: t.website, reason: cap.blocked });
        // Rule key-vs-site: a bot check where the key expects times is a change on the site's side, reported as a warning.
        if (flag("--check")) { const key = keyFor(today); verdict(line, key, [], key.expect === "bot check" ? undefined : "the site now shows a bot check to this reader — not a reading failure; the computer reader or a screenshot covers it (rule key-vs-site)"); }
        else console.log(line);
        return;
      }
      if (flag("--dry")) {
        await mkdir("out", { recursive: true });
        const slug = t.website.replace(/https?:\/\/(www\.)?/, "").replace(/[^a-z0-9]+/gi, "_").slice(0, 40);
        await writeFile(`out/${slug}.txt`, cap.text);
        for (const [i, im] of cap.images.entries()) await writeFile(`out/${slug}_${i}.jpg`, Buffer.from(im.data, "base64"));
        console.log(`• ${t.website}: ${cap.text.length} chars sent (of ${cap.fullChars} on the page), ${cap.images.length} image(s) [${cap.images.map((i) => i.why).join("; ")}] in ${Date.now() - t0} ms`);
        return;
      }
      // Rule read-economy: when the page has a readable prayer block, only that block (and timetable images) counts as a change;
      // clocks, countdowns and news no longer make an unchanged page look new.
      const block = prayerFingerprint(cap.full), posted = cap.images.filter((i) => /^timetable image/.test(i.why ?? ""));
      const hash = createHash("sha256").update(block || cap.text).update((block ? posted : cap.images).map((i) => i.data).join("|")).digest("hex");
      const row = ECONOMY && !t.jumuah_only ? directRead(t, cap.full, today) : null;
      if (row && certified(h)) {
        const last = h.direct, jump = last && ["fajr", "dhuhr", "asr", "isha"].some((p) => Math.abs(Date.parse(`2000-01-01T${row[p]}Z`) - Date.parse(`2000-01-01T${last[p]}Z`)) > 45 * 60_000);
        if (!jump) {   // a jump of more than 45 minutes (clock change, Ramadan) goes to Claude first
          await call({ mode: "direct", feed: "page", mosque_id: t.id, url: t.website, rows: [row] });
          h.direct = row; directReads++;
          console.log(`• ${t.name}: ${[row.fajr, row.dhuhr, row.asr, row.maghrib ?? "sunset", row.isha].join(" ")} — read directly, no AI (rule certified-pages)`); return;
        }
      }
      if (ECONOMY) {
        if (h?.hash === hash && h.multiDay && Date.now() - Date.parse(h.hashAt) < 7 * DAY) {
          economySkips++; console.log(`• ${t.name ?? t.website}: unchanged since ${h.hashAt.slice(0, 10)}, when its times for the coming days were stored — not re-read (rule read-economy)`); return;
        }
        // The same page gives the same answer: when its last read found no daily times, it is read again only once it changes.
        if (h?.hash === hash && h.daily === false && Date.now() - Date.parse(h.hashAt) < 7 * DAY) {
          economySkips++; console.log(`• ${t.name ?? t.website}: unchanged since ${h.hashAt.slice(0, 10)}, when it had no daily times — not re-read (rule read-economy)`); return;
        }
        // Rule focus-text: a page with no clock time in its text and no timetable image (only the fallback screenshot of
        // the home page) almost never yields times, so it goes to Claude at most once a week.
        const blind = !CLOCK.test(cap.text) && cap.images.every((i) => i.why === "top of home page");
        if (blind && h?.blindAt && Date.now() - Date.parse(h.blindAt) < 7 * DAY) {
          economySkips++; console.log(`• ${t.name ?? t.website}: no times on the page — not sent to Claude; next try after ${new Date(Date.parse(h.blindAt) + 7 * DAY).toISOString().slice(0, 10)} (rule focus-text)`); return;
        }
        if (noClaude) { waiting++; return; }
        if (claudeCalls >= MAX_CLAUDE) { capReached = true; return; }
        if (blind) (hist[t.id] ??= { outcomes: [] }).blindAt = new Date().toISOString();
        claudeCalls++;
      }
      const res = await call({ mode: "ingest", check: flag("--check"), mosque_id: t.id, url: t.website, text: cap.text, images: cap.images.map(({ media_type, data }) => ({ media_type, data })) });
      if (ECONOMY) {
        // Jumu'ah alone counts apart ("jumuah"): such a site is read once a week, not on every run.
        const daily = res.stored_as === "iqama" && res.rows + res.rules > 0 && res.covers_ahead !== false;
        const kind = daily ? "times" : res.jumuah > 0 ? (t.jumuah_only ? "times" : "jumuah") : res.stored_as && res.stored_as !== "iqama" ? "held" : "none";
        const e = (hist[t.id] ??= { outcomes: [] });
        e.outcomes = [...e.outcomes, { at: new Date().toISOString(), kind }].slice(-5);
        e.hash = hash; e.hashAt = new Date().toISOString(); e.daily = daily;
        if (row && res.stored_as === "iqama") {
          if (sameDaily(row, res.resolved_today)) { e.cert = [...(e.cert ?? []).filter((x) => x.at !== today), { at: today }].slice(-6); e.direct = row; }
          else { e.cert = []; console.log(`  ↳ ${t.name}: page parser ${[row.fajr, row.dhuhr, row.asr, row.isha].join(" ")} vs Claude ${["fajr", "dhuhr", "asr", "isha"].map((p) => res.resolved_today?.[p]).join(" ")} — not trusted, worth a look`); }
        }
        e.multiDay = res.stored_as === "iqama" && (res.rules > 0 || res.rows >= 10);
      }
      if (res.usage) { spend.reads++; spend.input += res.usage.input_tokens; spend.output += res.usage.output_tokens; spend.usd += res.usage.usd ?? 0; if ((res.usage.models ?? []).length > 1) spend.escalated++; }
      const line = `• ${t.name ?? t.id}: ${res.rows} rows, ${res.rules} rules, ${res.jumuah} jumu'ah, confidence ${res.confidence}, ${cap.images.length} image(s), ${Math.round((Date.now() - t0) / 1000)}s` +
        (res.usage ? ` [${(res.usage.models ?? []).join(" → ")}, ${res.usage.input_tokens}+${res.usage.output_tokens} tokens, ≈$${(res.usage.usd ?? 0).toFixed(4)}${res.usage.escalated ? `; sent on: ${res.usage.escalated}` : res.usage.first_confidence != null ? `; first read ${res.usage.first_confidence}` : ""}]` : "") +
        (res.stored_as && res.stored_as !== "iqama" ? ` — ${res.stored_as}` : "");
      if (flag("--check")) {
        const d = res.resolved_today?.date, key = keyFor(d);
        if (!(d >= key.valid_from && d <= key.valid_to)) { verdict(line, key, [], `key covers ${key.valid_from}..${key.valid_to}; today is ${d} — send a fresh screenshot (rule daily-keys-expire)`); return; }
        if (key.expect === "bot check") { record(key, "stale"); console.log(`${line}\n    ⚠ the site no longer shows a bot check — add a times key from a screenshot`); return; }
        verdict(line, key, key.expect === "jumuah only" ? compare(key, res.resolved_today).concat(res.stored_as === "iqama" && res.rows + res.rules > 0 ? ["daily times were stored for a Jumu'ah-only place"] : [])
          : key.expect === "held back" ? (res.stored_as === "iqama" && res.rows + res.rules > 0 ? ["adhan-only page was stored as iqama"] : []).concat(compare({ jumuah: key.jumuah }, res.resolved_today))
          : compare(key, res.resolved_today).concat(res.stored_as && res.stored_as !== "iqama" ? [`stored as ${res.stored_as}`] : []));
      } else console.log(line);
    } catch (e) {
      if (ACCOUNT_ERR.test(String(e))) { accountError ??= `${t.name ?? t.website}: ${String(e).slice(0, 300)}`; if (ECONOMY) noClaude = true; else next = targets.length; return; }
      fails++; console.log(`• ${t.name ?? t.website}: ERROR ${String(e).slice(0, 200)}`);
    }
  };
  await Promise.all(Array.from({ length: WORKERS }, async () => {
    while (next < targets.length) {
      if (!flag("--check") && Date.now() - runStart > RUN_BUDGET_MS) { skipped = targets.length - next; next = targets.length; break; }
      await readOne(targets[next++]);
    }
  }));
  if (skipped) console.log(`Browser Scout: time budget reached — ${skipped} left for the next run`);
  if (ECONOMY) {
    console.log(`Browser Scout: ${directReads} read directly without AI, ${claudeCalls} read(s) sent to Claude, ${economySkips} skipped by rule read-economy${capReached ? `, Claude cap of ${MAX_CLAUDE} reached — the rest wait for the next run` : ""}`);
    await mkdir(STATE.replace(/\/[^/]+$/, ""), { recursive: true }); await writeFile(STATE, JSON.stringify(hist));
  }
  if (spend.reads) console.log(`Browser Scout: Claude cost this run ≈ $${spend.usd.toFixed(3)} for ${spend.reads} read(s) (${spend.input} input + ${spend.output} output tokens; ${spend.escalated} sent on to the stronger model)`);
  if (accountError) {
    console.log(`::error title=Claude account problem — no mosque was read by Claude::${accountError.replace(/\n/g, " ")}`);
    console.log(`\nBrowser Scout stopped using Claude: it refused the Scout's API key or the account is out of credit. ${waiting} mosque(s) wait; ${directReads} were still read without AI.\nFix: in the Anthropic Console check the credit balance and create a new API key, then set it as the ANTHROPIC_API_KEY secret of the Supabase project (Edge Functions → Secrets).`);
    process.exitCode = 1;
  }
  // Fixtures: screenshots ("image") and timetable PDFs ("doc") a community member sent, re-read every check with all
  // the rules, writing nothing (dry run).
  if (flag("--check") && !accountError) for (const key of keys.keys.filter((k) => (k.image || k.doc) && chosen(k))) {
    const t0 = Date.now();
    try {
      const res = key.image
        ? await readScreenshot({ file: new URL(key.image, keyFile), id: key.mosque_id, taken: key.taken, url: key.url, dry: true })
        : await call({ mode: "ingest", dry: true, mosque_id: key.mosque_id, url: key.doc_url ?? key.url, taken: key.taken,
            text: `=== timetable PDF the mosque links from its own website: ${key.doc_url ?? key.url} ===`,
            docs: [{ media_type: "application/pdf", data: (await readFile(new URL(key.doc, keyFile))).toString("base64") }] });
      const heldBack = key.expect === "held back";
      verdict(`• ${key.name} [${key.image ? "screenshot" : "PDF"} ${key.taken}]: ${res.rows} rows, ${res.rules} rules, ${res.jumuah} jumu'ah, confidence ${res.confidence}, ${Math.round((Date.now() - t0) / 1000)}s${res.stored_as !== "iqama" ? ` — ${res.stored_as}` : ""}`,
        key, heldBack ? (res.stored_as === "iqama" && res.rows + res.rules > 0 ? ["start-time timetable was read as iqama"] : []).concat(compare({ jumuah: key.jumuah }, res.resolved_today))
          : compare(key, res.resolved_today).concat(res.stored_as !== "iqama" ? [`stored as ${res.stored_as}`] : []));
    } catch (e) { fails++; record(key, "fail"); console.log(`• ${key.name} [fixture]: ERROR ${String(e).slice(0, 200)}`); }
  }
  if (flag("--check")) {
    console.log("\nRules (supabase/functions/scout/rules.ts):");
    for (const r of RULES) {
      const e = ruleResult.get(r.id);
      const mark = e?.fail.length ? "✗" : e?.pass.length ? "✓" : e?.stale.length ? "⚠" : "·";
      const tail = e?.fail.length ? `failing: ${e.fail.join(", ")}` : e?.pass.length ? `${e.pass.length} key(s)` : e?.stale.length ? `only expired keys: ${e.stale.join(", ")}` : (["read", "browser"].includes(r.kind) && !values("--id").length ? "no answer key yet" : "");
      console.log(`  ${mark} ${r.kind.padEnd(7)} ${r.id}${tail ? " — " + tail : ""}`);
    }
  }
  if (flag("--check") && fails) process.exitCode = 1;
} finally { await browser.close(); }
