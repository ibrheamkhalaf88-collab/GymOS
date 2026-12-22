// The app must open without a network: everything a page loads is precached,
// and the service worker answers from the cache when the network is gone or slow.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (f) => readFileSync(path.join(root, f), "utf8");
const sw = read("sw.js");
const BASE = "https://app.test/GymOS/";

function worker({ files = {}, network }) {
  const store = new Map([["dp-cache-old", new Map()]]);
  const open = (n) => {
    if (!store.has(n)) store.set(n, new Map());
    const m = store.get(n);
    const key = (r, o) => { const u = new URL(r.url || r, BASE); if (o?.ignoreSearch) u.search = ""; return u.href; };
    return {
      match: async (r, o) => m.get(key(r, o))?.clone(),
      put: async (r, res) => { m.set(key(r), res); },
    };
  };
  const handlers = {};
  const now = { t: 0 };
  const ctx = {
    self: { location: new URL(BASE), addEventListener: (k, f) => { handlers[k] = f; }, skipWaiting: async () => {}, clients: { claim: async () => {} } },
    location: new URL(BASE), URL, Response, AbortSignal, Promise,
    Request: class { constructor(u) { this.url = new URL(u, BASE).href; } },
    Date: { now: () => now.t },
    setTimeout: (f) => setTimeout(f, 5), clearTimeout,
    fetch: (r) => network(String(r.url || r)),
    caches: {
      open: async (n) => open(n), keys: async () => [...store.keys()], delete: async (n) => store.delete(n),
      match: async (r) => { for (const n of store.keys()) { const h = await open(n).match(r); if (h) return h; } },
    },
  };
  vm.runInNewContext(sw, ctx);
  const cacheName = sw.match(/dp-cache-v\d+/)[0];
  for (const [f, body] of Object.entries(files)) open(cacheName).put(f, new Response(body));
  const run = async (type, extra = {}) => {
    const waits = []; let answer;
    handlers[type]({ ...extra, waitUntil: (p) => waits.push(p), respondWith: (p) => { answer = p; } });
    const res = await answer; await Promise.all(waits); return res;
  };
  const get = (u, mode = "cors") => run("fetch", { request: { url: new URL(u, BASE).href, method: "GET", mode } });
  return { run, get, store, now, cacheName };
}
const down = () => Promise.reject(new TypeError("offline"));

test("every local file a page needs is precached", () => {
  const listed = new Set([...sw.matchAll(/"([^"\s]+\.\w+)"/g)].map((m) => m[1]));
  const seen = new Set();
  const visit = (f) => {
    if (seen.has(f)) return;
    seen.add(f);
    assert.ok(existsSync(path.join(root, f)), `${f} does not exist`);
    assert.ok(listed.has(f), `${f} is not in sw.js`);
    if (!/^(js|auth)\/|^[^/]+\.html$|\.css$/.test(f) || f.startsWith("vendor/tailwind")) return;
    const src = read(f);
    const add = (r) => visit(path.posix.normalize(path.posix.join(path.posix.dirname(f), r)));
    for (const m of src.matchAll(/(?:from\s*|import\(\s*|import\s+)['"](\.[^'"]+\.js)['"]/g)) add(m[1]);
    if (f.endsWith(".html")) for (const m of src.matchAll(/(?:src|href)="([^":#?]+\.\w+)[^":]*"/g)) add(m[1]);
    if (f.endsWith(".css")) for (const m of src.matchAll(/url\(['"]?(?!data:|https?:)([^'")]+)/g)) add(m[1]);
  };
  ["onboarding.html", "index.html", "app.html", "login.html", "activate.html", "signup.html", "reset-password.html", "auth/callback.html"].forEach(visit);
});

test("install survives a missing picture; activate drops only old app caches", async () => {
  const w = worker({ network: async (u) => new Response("x", { status: u.includes("intro-") ? 404 : 200 }) });
  w.store.set("dp-fonts-v1", new Map());
  await w.run("install");
  await w.run("activate");
  assert.deepEqual([...w.store.keys()].sort(), [w.cacheName, "dp-fonts-v1"].sort());
});

test("offline: pages open with any query, scripts never get HTML back", async () => {
  const w = worker({ files: { "index.html": "shell", "login.html": "login", "js/app.js": "app" }, network: down });
  assert.equal(await (await w.get("login.html?reason=trial", "navigate")).text(), "login");
  assert.equal(await (await w.get("", "navigate")).text(), "shell");
  assert.equal(await (await w.get("js/app.js")).text(), "app");
  assert.equal((await w.get("js/unknown.js")).type, "error");
});

test("a host that serves pages without .html still opens offline", async () => {
  let up = true;
  const w = worker({ network: async (u) => {
    if (!up) return down();
    const res = new Response(u.includes("app") ? "app" : "x");
    if (u.endsWith(".html")) Object.defineProperty(res, "redirected", { value: true });
    return res;
  } });
  await w.run("install");
  up = false;
  for (const u of ["app", "app?x=1", "app.html"]) {
    const res = await w.get(u, "navigate");
    assert.equal(await res.text(), "app", u);
    assert.equal(res.redirected, false, "browsers refuse a redirected answer to a navigation");
  }
  await assert.rejects(worker({ network: async () => new Response("", { status: 404 }) }).run("install"), "an incomplete copy is not installed");
});

test("online: the new version wins and is stored without the query", async () => {
  const w = worker({ files: { "app.html": "old" }, network: async () => new Response("new") });
  assert.equal(await (await w.get("app.html?access_token=secret", "navigate")).text(), "new");
  assert.ok(![...w.store.get(w.cacheName).keys()].some((k) => k.includes("secret")));
  assert.equal(await w.store.get(w.cacheName).get(BASE + "app.html").text(), "new");
});

test("connected but silent network: the wait is paid once, then tried again later", async () => {
  let calls = 0;
  const w = worker({ files: { "app.html": "page", "js/app.js": "app" }, network: () => { calls++; return new Promise(() => {}); } });
  assert.equal(await (await w.get("app.html", "navigate")).text(), "page");
  assert.equal(await (await w.get("js/app.js")).text(), "app");
  assert.equal(calls, 1);
  w.now.t = 31000;
  await w.get("js/app.js");
  assert.equal(calls, 2);
});

test("a server error falls back to the cache; API calls are left alone", async () => {
  const w = worker({ files: { "app.html": "page" }, network: async () => new Response("bad", { status: 503 }) });
  assert.equal(await (await w.get("app.html", "navigate")).text(), "page");
  assert.equal(await w.get("https://api.test/api/gym"), undefined);
});

test("blocked Google Fonts give an empty stylesheet instead of a stuck page", async () => {
  const w = worker({ network: down });
  const res = await w.get("https://fonts.googleapis.com/css2?family=Tajawal");
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "");
});

test("a signed-in device never ages out to the login page (login needs a network)", () => {
  for (const f of ["js/onboarding.js", "js/login.js"]) assert.doesNotMatch(read(f), /loginAt\s*[<>)]|- \w+\.loginAt/, f);
});
