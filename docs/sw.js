// Keeps the widget (widget.html only) on the computer. It opens from the saved copy, and the copy is renewed behind it.
const NAME = "adrik-widget-1", SHELL = ["widget.html", "widget.webmanifest", "icon.svg", "icon-192.png"];
self.addEventListener("install", (e) => e.waitUntil(caches.open(NAME).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())));
self.addEventListener("activate", (e) => e.waitUntil(caches.keys().then((all) => Promise.all(all.filter((k) => k.startsWith("adrik-widget-") && k !== NAME).map((k) => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener("fetch", (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== "GET") return;
  const own = u.origin === self.location.origin, font = /^fonts\.(googleapis|gstatic)\.com$/.test(u.hostname), times = u.pathname.endsWith("/times/times.json");
  if (!own && !font && !times) return;                   // the server and the road service are always asked live
  const key = own ? u.origin + u.pathname : e.request.url; // the options after "?" change nothing in the page itself
  const live = fetch(own ? new Request(key, { cache: "no-cache" }) : e.request).then((r) => { if (r.ok) { const copy = r.clone(); e.waitUntil(caches.open(NAME).then((c) => c.put(key, copy))); } return r; });
  const saved = () => caches.match(key);
  e.respondWith(times ? live.catch(async () => (await saved()) || Response.error()) : saved().then((r) => r || live));
  e.waitUntil(live.catch(() => {}));
});
