// Behavioural tests for the paths that used to lose or mix gym data:
// activation, code sessions, sync races and backup restore.
import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

let store, db, link, access, session;
let requests, handler;
const DAY = 86400000;

before(async () => {
  const dom = new JSDOM(`<!doctype html><html><body></body></html>`, {
    url: "https://app.test/app.html", pretendToBeVisual: true,
  });
  for (const k of ["window", "document", "screen", "localStorage", "sessionStorage", "HTMLElement", "CustomEvent", "navigator", "location"]) {
    Object.defineProperty(globalThis, k, { value: k === "window" ? dom.window : dom.window[k], configurable: true, writable: true });
  }
  globalThis.setInterval = () => 0;
  globalThis.fetch = async (url, opts = {}) => {
    const req = { path: new URL(String(url)).pathname.replace(/^\/gymos-api/, ""), method: opts.method || "GET",
      auth: (opts.headers || {}).Authorization || "", body: opts.body ? JSON.parse(opts.body) : null };
    requests.push(req);
    const { status = 200, body } = await handler(req);
    return { ok: status < 400, status, json: async () => body };
  };
  db = await import("../js/db.js");
  store = (await import("../js/store.js")).store;
  link = await import("../js/cloud-link.js");
  access = await import("../js/access.js");
  session = await import("../js/session.js");
});

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  requests = [];
  handler = () => { throw new Error("unexpected request"); };
  access.invalidate();
});

const record = (code, extra = {}) => ({ code, tier: "standard", owner: "", days: 30, expiresAt: Date.now() + 30 * DAY, ...extra });
const names = () => store.all("members").map((m) => m.name).sort();

// ---------- Only the admin opens an account ----------
const ended = () => localStorage.setItem("dp_license", JSON.stringify(record("OLD234", { expiresAt: Date.now() - DAY })));

test("a trial this device gave itself opens nothing, and suspension beats any licence", () => {
  const live = { subscription: "active", subEnd: Date.now() + DAY };
  const tri = { code: "TRI-XYZ", tier: "trial", expiresAt: Date.now() + 20 * DAY };
  assert.equal(access.computeAccess({ lic: tri }).state, "readonly");
  assert.equal(access.computeAccess({ lic: tri, user: { id: "TRI-XYZ", subscription: "trial", subEnd: live.subEnd } }).state, "readonly");
  assert.equal(access.computeAccess({ lic: tri, user: { id: "u1", ...live } }).state, "full");
  assert.equal(access.computeAccess({ lic: record("PAY234"), user: { id: "u1", ...live, suspended: true } }).reason, "suspended");
  assert.equal(access.computeAccess({ user: session.accountSession({ id: "new", email: "n@b.test" }) }).state, "locked");
});

test("'check again' opens the app once the admin renewed, and not before", async () => {
  const press = async () => {
    access.invalidate(); access.hideGate(); access.showGate();
    document.getElementById("gateRecheckBtn").click();
    for (let i = 0; i < 50 && document.getElementById("gateMsg").textContent.includes("Checking"); i++) await new Promise((r) => setTimeout(r, 10));
  };
  ended();
  handler = () => ({ body: { ok: true, record: record("OLD234", { days: 0, expiresAt: Date.now() - DAY }), token: "t" } });
  await press();
  assert.equal(access.getAccess(true).state, "readonly");
  assert.match(document.getElementById("gateMsg").textContent, /Not activated yet/);
  handler = () => ({ status: 403, body: { error: "SUSPENDED" } });
  await press();
  assert.equal(access.getAccess(true).reason, "suspended");
  handler = () => ({ body: { ok: true, record: record("OLD234", { tier: "lifetime", days: 0, expiresAt: null }), token: "t" } });
  await press();
  assert.equal(access.getAccess(true).reason, "lifetime");
  access.hideGate();
});

// ---------- One namespace per gym ----------
test("two gyms logging in by code on one device never see each other's members", () => {
  link.installCodeLicence(record("AAA222"), { login: true });
  store.insert("members", { name: "Gym A member" });
  localStorage.removeItem("dp_current_user"); localStorage.removeItem("dp_license"); // logout

  link.installCodeLicence(record("BBB333"), { login: true });
  assert.deepEqual(names(), []);
  assert.equal(store.getAuditLog().length, 0, "the activity log is per gym too");

  link.installCodeLicence(record("AAA222"), { login: true });
  assert.deepEqual(names(), ["Gym A member"], "gym A's rows are still there");
});

test("rows saved by an old session-less code login go to that code, not to the next gym", () => {
  localStorage.setItem("dp_license", JSON.stringify(record("AAA222")));
  localStorage.setItem("dp_members", JSON.stringify([{ id: "m1", name: "Old row", updatedAt: 5 }]));

  link.installCodeLicence(record("BBB333"), { login: true });
  assert.deepEqual(names(), []);

  link.installCodeLicence(record("AAA222"), { login: true });
  assert.deepEqual(names(), ["Old row"]);
  assert.ok(localStorage.getItem("dp_members"), "original kept");
});

test("ensureCodeSession keeps the newest version of a row and never resurrects a deleted one", () => {
  localStorage.setItem("dp_license", JSON.stringify(record("AAA222")));
  localStorage.setItem("dp_members", JSON.stringify([
    { id: "m1", name: "newer", updatedAt: 9 }, { id: "m2", name: "deleted", updatedAt: 3 }]));
  localStorage.setItem("dp_AAA222_members", JSON.stringify([{ id: "m1", name: "older", updatedAt: 2 }]));
  localStorage.setItem("dp_AAA222_tombstones", JSON.stringify({ members: { m2: 7 } }));
  assert.equal(store.ensureCodeSession(), true);
  assert.deepEqual(names(), ["newer"]);
  assert.equal(store.ensureCodeSession(), false, "runs once");
});

test("a local trial never replaces a signed-in account", () => {
  session.writeSession({ id: "uuid-1", email: "a@b.test" });
  link.installCodeLicence({ code: "TRI-XYZ", tier: "trial", days: 30, data_enabled: false });
  assert.equal(session.readSession().id, "uuid-1");
});

test("a paid code takes over the device trial together with its rows", () => {
  link.installCodeLicence({ code: "TRI-XYZ", tier: "trial", days: 30, data_enabled: false });
  localStorage.setItem("dp_TRI-XYZ_members", JSON.stringify([{ id: "t1", name: "Trial member", updatedAt: 5 }]));
  link.installCodeLicence(record("PAY234"));
  assert.equal(session.readSession().id, "PAY234");
  assert.deepEqual(names(), ["Trial member"]);
});

test("renewing with a new code keeps the same rows on screen and keeps syncing", async () => {
  const { cloudAllowed } = await import("../js/store.js");
  link.installCodeLicence(record("OLD234"), { login: true });
  store.insert("members", { name: "Kept" });
  link.installCodeLicence(record("NEW234", { owner: "user:OLD234" }));
  assert.deepEqual(names(), ["Kept"]);
  assert.equal(cloudAllowed(JSON.parse(localStorage.getItem("dp_license"))), true);
});

test("ISO subscription dates survive the session writer", () => {
  const s = session.writeSession({ id: "u", subEnd: "2030-01-01T00:00:00.000Z" });
  assert.equal(s.subEnd, Date.parse("2030-01-01T00:00:00.000Z"));
});

// ---------- Sync ----------
test("an edit made while the cloud is downloading is kept and pushed", async () => {
  link.installCodeLicence(record("AAA222"), { login: true });
  localStorage.setItem("dp_jwt", "t");
  store.insert("members", { id: "m1", name: "before", photo: "data:img" });
  let pushed;
  handler = (req) => {
    if (req.method === "GET") {
      store.update("members", "m1", { name: "edited during sync" });
      store.insert("members", { id: "m2", name: "added during sync" });
      return { body: { data: { members: [{ id: "m1", name: "cloud", updatedAt: 1 }], _tombstones: {} } } };
    }
    pushed = req.body;
    return { body: { ok: true } };
  };
  await store.syncNow();
  assert.deepEqual(names(), ["added during sync", "edited during sync"]);
  assert.equal(store.get("members", "m1").photo, "data:img", "local photo survives");
  assert.match(JSON.stringify(pushed), /edited during sync/);
  assert.match(JSON.stringify(pushed), /added during sync/);
  assert.doesNotMatch(JSON.stringify(pushed), /data:img/);
});

test("an edit made while pushing stays marked as unsynced", async () => {
  link.installCodeLicence(record("AAA222"), { login: true });
  localStorage.setItem("dp_jwt", "t");
  handler = (req) => {
    if (req.method === "GET") return { body: { data: null } };
    store.insert("members", { name: "late" });
    return { body: { ok: true } };
  };
  await store.syncNow();
  assert.equal(localStorage.getItem("dp_pending_sync"), "1");
});

test("a reply that arrives after switching gyms is not written into the new gym", async () => {
  link.installCodeLicence(record("AAA222"), { login: true });
  localStorage.setItem("dp_jwt", "t");
  handler = () => {
    link.installCodeLicence(record("BBB333"), { login: true });
    return { body: { data: { members: [{ id: "a", name: "Gym A", updatedAt: 1 }] } } };
  };
  await store.syncNow();
  assert.deepEqual(names(), []);
  assert.equal(requests.filter((r) => r.method !== "GET").length, 0);
});

// ---------- Restore ----------
test("a restored backup survives the next sync even for rows that were deleted", async () => {
  link.installCodeLicence(record("AAA222"), { login: true });
  localStorage.setItem("dp_jwt", "t");
  store.insert("members", { name: "Restored" });
  const backup = JSON.parse(JSON.stringify(store.exportAll()));
  store.remove("members", store.all("members")[0].id);
  assert.equal(store.importAll(backup), true);

  const cloudTomb = JSON.parse(localStorage.getItem("dp_AAA222_tombstones"));
  handler = (req) => (req.method === "GET" ? { body: { data: { members: [], _tombstones: cloudTomb } } } : { body: { ok: true } });
  await store.syncNow();
  assert.deepEqual(names(), ["Restored"]);
});

test("a file that is not a backup is refused before anything is written", () => {
  link.installCodeLicence(record("AAA222"), { login: true });
  store.insert("members", { name: "Mine" });
  for (const bad of [null, {}, { data: "x" }, { data: { other: [] } }]) assert.throws(() => store.importAll(bad));
  assert.deepEqual(names(), ["Mine"]);
});

// ---------- Code password ----------
test("a temporary password without digits reaches the server", async () => {
  handler = () => ({ body: { ok: true, record: record("ABC234"), token: "t" } });
  assert.equal((await db.codesDb.verifyClientLogin("ABC-234", "ABCDEFGHJKLM")).ok, true);
  assert.equal(requests.length, 1);
});

// ---------- Frozen memberships ----------
test("a frozen member keeps its days after the old end date passes", async () => {
  const { memberStatus, paidUntil } = await import("../js/store.js");
  const m = { status: "frozen", expiresAt: Date.now() - 10 * DAY, remainingDays: 12 };
  assert.equal(memberStatus(m), "frozen", "not expired — otherwise Resume disappears");
  assert.ok(Math.abs(paidUntil(m) - (Date.now() + 12 * DAY)) < 1000);
  assert.equal(memberStatus({ ...m, status: "active" }), "expired");
});

// ---------- Men / women sections ----------
test("sections: counts follow the chosen section, and members not sorted yet are never lost", async () => {
  const { inSection } = await import("../js/store.js");
  link.installCodeLicence(record("AAA333"), { login: true });
  const add = (name, o) => store.insert("members", { name, status: "active", expiresAt: Date.now() + 5 * DAY, ...o });
  add("Ali", { gender: "male" }); add("Sara", { gender: "female" }); add("Old");
  const active = (s) => store.stats(s).activeMembers;
  assert.deepEqual([active(), active("male"), active("female")], [3, 1, 1]);
  assert.equal(inSection({}, "male"), false);
  assert.equal(inSection({ gender: "x" }, "none"), true, "an unknown value still shows up somewhere");
});

test("sections: money, devices, bills and visits belong to one section, and the two plus the shared make the total", () => {
  link.installCodeLicence(record("AAA444"), { login: true });
  store.saveSetting("splitGender", true);
  const enter = (s) => localStorage.setItem("dp_section", s);
  const net = (s) => store.here("ledger", { section: s }).reduce((t, l) => t + (l.type === "expense" ? -l.amount : l.amount), 0);
  const member = (name, gender, paidAmount) => store.insert("members", { name, gender, paidAmount, status: "active", expiresAt: Date.now() + 5 * DAY });
  const tx = (type, amount, o) => store.insert("ledger", { type, amount, description: "x", date: Date.now(), ...o });

  enter("female");
  const sara = member("Sara", "female", 50);
  member("Ali", "male", 30); // added from the women's side by mistake: still the men's money
  tx("revenue", 5);                    // the women's fridge
  tx("expense", 100, { gender: "" });  // rent for both
  store.insert("devices", { name: "Bike" });
  store.insert("bills", { name: "Net", amount: 9 });
  assert.deepEqual([net("female"), net("male"), net("")], [55, 30, -15]);
  assert.equal(store.stats("female").totalRevenue, 55);

  enter("male");
  assert.deepEqual(["devices", "bills", "members"].map((c) => store.here(c).length), [0, 0, 1]);
  store.recordCheckin(sara.id);
  assert.deepEqual([store.stats("female").checkins7[6], store.stats("male").checkins7[6], store.stats().checkins7[6]], [1, 0, 1]);

  store.remove("members", sara.id);
  assert.equal(net("female"), 55, "a deleted member's payments stay in her section");
  store.insert("trainers", { name: "Both", gender: "" });
  assert.deepEqual([store.here("trainers").length, store.here("trainers", { shared: true }).length], [0, 1]);

  store.saveSetting("splitGender", false);
  assert.equal(store.here("devices").length, 1, "split off: everything is together again");
});

test("sections: payments recorded before the split keep their section when the member is deleted", () => {
  link.installCodeLicence(record("AAA555"), { login: true });
  const m = store.insert("members", { name: "Old", paidAmount: 20, status: "active", expiresAt: Date.now() + DAY });
  store.saveSetting("splitGender", true);
  store.update("members", m.id, { gender: "male" });
  store.remove("members", m.id);
  assert.equal(store.here("ledger", { section: "male" }).length, 1);
});
