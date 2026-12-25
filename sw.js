// Digital Pulse — minimal service worker
// Network-first for pages and code; cache-first for other static assets.
const CACHE = "dp-cache-v42";
const ASSETS = [
  "index.html", "onboarding.html", "activate.html", "app.html",
  "login.html", "signup.html", "reset-password.html", "auth/callback.html",
  "privacy-policy.html", "contact.html", "trainer.html",
  "css/theme.css",
  // The app's module graph is precached, not just the HTML shell. These are
  // hard `import` dependencies (app.js -> store.js -> access.js), and the
  // module missing from the cache kills the whole app on a cold offline start.
  "js/app.js", "js/access.js", "js/store.js", "js/db.js", "js/license.js",
  "js/version.js", "js/finance.js", "js/trainer.js",
  "js/i18n.js", "js/ui.js", "js/validate.js", "js/config.js",
  "js/supabase-client.js", "js/login.js", "js/activate.js", "js/signup.js",
  "js/tailwind-config.js", "js/pwa.js",
  // Same failure mode, reached differently: these are pulled in by `import`
  // (app.js -> sync-status-ui.js, login/signup -> native-oauth.js) or by an
  // HTML <script src> (onboarding/admin-panel/contact), and vendor/supabase-js.js
  // is the UMD bundle every page loads before anything else works.
  "js/sync-status-ui.js", "js/native-oauth.js", "js/onboarding.js",
  "js/contact.js",
  // login/activate/signup hard-import session.js, and login/app pull in
  // cloud-link.js. Missing these killed login.html offline — and every
  // home-screen launch passes through it (onboarding -> login -> app), so
  // an iOS user who signed in once could not reopen the app without network.
  "js/session.js", "js/cloud-link.js",
  "vendor/supabase-js.js",
  "vendor/tailwind.js", "vendor/chart.umd.min.js", "vendor/xlsx.full.min.js",
  "vendor/material-symbols.css",
  "vendor/fonts/MaterialSymbolsOutlined-400.ttf",
  "vendor/fonts/MaterialSymbolsOutlined-500.ttf",
  "vendor/fonts/MaterialSymbolsOutlined-600.ttf",
  "vendor/fonts/MaterialSymbolsOutlined-700.ttf",
  "assets/icons/icon.svg", "assets/icons/icon-192.png", "assets/icons/icon-512.png",
  "manifest.webmanifest",
];

// Nice to have offline. Fetched after the app itself, and never allowed to fail
// the install: one missing picture must not cost the user the offline app.
const EXTRAS = [
  "assets/img/intro-start.jpg", "assets/img/intro-assistant.jpg",
  "assets/img/intro-members.jpg", "assets/img/intro-decisions.jpg",
  "assets/img/activation-bg.jpg",
  "admin.html", "admin-login.html", "js/admin-panel.js",
];

const SHELL = "index.html";
const FONTS = "dp-fonts-v1"; // Google Fonts; survives app releases

// A phone can be "connected" while nothing answers. Wait this long for the
// first reply, then open from the cache — and keep using it for a while, so
// the wait is paid once and not again for every file the page imports.
const PATIENCE_MS = 3500;
const SLOW_FOR_MS = 30000;
let slowUntil = 0;

// Some hosts serve app.html at /app and redirect the full name to it. Both
// addresses share one cache entry, stored without the query so links with
// tokens in them are never kept.
function pageKey(address) {
  const { origin, pathname } = new URL(address, self.location);
  if (pathname.endsWith("/")) return origin + pathname + "index.html";
  return origin + pathname + (/\.\w+$/.test(pathname) ? "" : ".html");
}
// A browser refuses to open a page from a response marked as redirected.
const clean = (res) => (res.redirected ? new Response(res.body, { status: res.status, headers: res.headers }) : res);
async function store(cache, u) {
  const req = fresh(u);
  const res = await fetch(req);
  if (!res.ok) throw new Error(`${u}: ${res.status}`);
  await cache.put(pageKey(req.url), clean(res));
}

const fresh = (u) => new Request(u, { cache: "no-cache" }); // never the HTTP cache

self.addEventListener("install", (e) => {
  e.waitUntil(
    caches.open(CACHE).then(async (c) => {
      await Promise.all(ASSETS.map((u) => store(c, u)));
      await Promise.allSettled(EXTRAS.map((u) => store(c, u)));
      await self.skipWaiting();
    })
  );
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE && k !== FONTS).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Network first, so an update reaches people at once; the cache when the
// network is gone or too slow. Resolves to undefined when neither has it.
async function networkFirst(e) {
  const cache = await caches.open(CACHE);
  const key = pageKey(e.request.url);
  const cached = await cache.match(key);
  if (cached && Date.now() < slowUntil) return cached;

  const network = fetch(e.request, { cache: "no-cache" }).then((res) => {
    if (res.ok && !res.redirected) e.waitUntil(cache.put(key, res.clone()));
    return res;
  });
  if (!cached) return network.catch(() => undefined);

  let timer;
  const patience = new Promise((resolve) => {
    timer = setTimeout(() => { slowUntil = Date.now() + SLOW_FOR_MS; resolve(cached); }, PATIENCE_MS);
  });
  try {
    const res = await Promise.race([network, patience]);
    return res.status >= 500 ? cached : res; // the host is down, the app is not
  } catch {
    return cached;
  } finally {
    clearTimeout(timer);
  }
}

// Google Fonts: kept once downloaded. The stylesheet blocks the page while it
// loads, so on a dead connection an empty one (system font) beats a black screen.
async function font(request, isCss) {
  const cache = await caches.open(FONTS);
  const hit = await cache.match(request.url);
  if (hit) return hit;
  try {
    const res = await fetch(request.url, { mode: "cors", credentials: "omit", signal: AbortSignal.timeout(PATIENCE_MS) });
    if (res.ok) await cache.put(request.url, res.clone());
    return res;
  } catch {
    return isCss ? new Response("", { headers: { "Content-Type": "text/css" } }) : Response.error();
  }
}

self.addEventListener("fetch", (e) => {
  if (e.request.method !== "GET") return;
  const url = new URL(e.request.url);

  if (url.hostname === "fonts.googleapis.com" || url.hostname === "fonts.gstatic.com") {
    e.respondWith(font(e.request, url.hostname === "fonts.googleapis.com"));
    return;
  }
  if (url.origin !== location.origin) return; // API, Supabase: always network

  if (e.request.mode === "navigate") {
    e.respondWith(networkFirst(e).then(async (res) => res || (await caches.match(SHELL)) || Response.error()));
    return;
  }
  if (/\.(js|css|html)$/.test(url.pathname)) {
    // Never answer a script with a page: a clean failure can be retried.
    e.respondWith(networkFirst(e).then((res) => res || Response.error()));
    return;
  }
  // Fonts, icons, pictures: cache first
  e.respondWith(caches.match(e.request).then((hit) => hit || fetch(e.request)));
});
