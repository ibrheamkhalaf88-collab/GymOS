// Runs the real admin panel on the real admin.html against a fake API and
// checks what it SENDS: an edit must change only what the admin changed.
import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";

const DAY = 86400000;
const html = readFileSync(new URL("../admin.html", import.meta.url), "utf8").replace(/<script[\s\S]*?<\/script>/g, "");
let sent, users, downloads, failCodeRead;
const $ = (id) => document.getElementById(id);
const tick = (ms = 15) => new Promise((r) => setTimeout(r, ms));
const writes = () => sent.filter((c) => c.method !== "GET");
const user = (id, tier, daysLeft, extra = {}) => ({
  id, email: `${id}@test.local`, full_name: id, gym_name: `Gym ${id}`,
  accountStatus: {
    plan: tier, accountStatus: "allowed", unlimited: tier === "lifetime",
    subStatus: daysLeft > 0 ? "active" : "expired", subEnd: tier === "lifetime" ? null : Date.now() + daysLeft * DAY - 1000,
  },
  ...extra,
});

function reply(url, method, body) {
  const path = url.pathname.replace(/^.*\/gymos-api/, "");
  if (path === "/api/users" && method === "GET") {
    const from = Number(url.searchParams.get("cursor") || 0);
    const next = from + 2;
    return { data: users.slice(from, next), hasMore: next < users.length, nextCursor: next < users.length ? String(next) : null };
  }
  if (path === "/api/admin/backup" && url.searchParams.get("scope") === "stats") {
    return { stats: [{ code: "AAA-111", owner: "ann@test.local", members: 3 }] };
  }
  if (path === "/api/admin/backup" && method === "GET") {
    if (failCodeRead) return null;
    return { code: { code: "AAA-111" }, gyms: [{ device_id: "", data: { members: [{ id: 1 }] } }] };
  }
  if (path === "/api/coupons/PLUS30") return { tier: "monthly", days: 30 };
  if (path === "/api/users" && method === "POST") return { ok: true, id: "new", body };
  return { ok: true, data: [] };
}

before(async () => {
  const dom = new JSDOM(html, { url: "http://localhost/admin.html", pretendToBeVisual: true });
  for (const k of ["window", "document", "localStorage", "sessionStorage", "history", "HTMLElement", "Event", "File", "Blob"]) {
    globalThis[k] = k === "window" ? dom.window : dom.window[k];
  }
  for (const k of ["navigator", "location"]) Object.defineProperty(globalThis, k, { value: dom.window[k], configurable: true, writable: true });
  downloads = 0;
  URL.createObjectURL = () => { downloads++; return "blob:x"; };
  URL.revokeObjectURL = () => {};
  dom.window.HTMLAnchorElement.prototype.click = () => {};
  dom.window.File.prototype.text ??= function text() {
    return new Promise((resolve) => { const r = new dom.window.FileReader(); r.onload = () => resolve(r.result); r.readAsText(this); });
  };
  const realInterval = globalThis.setInterval;
  globalThis.setInterval = (...a) => { const t = realInterval(...a); t.unref?.(); return t; };
  sessionStorage.setItem("dp_admin_token", "t");
  localStorage.setItem("dp_current_user", '{"id":"gym"}');
  sent = [];
  users = [user("ann", "monthly", 12), user("old", "monthly", -40), user("vip", "lifetime", 0), user("bob", "trial", 5), user("eve", "yearly", 90)];
  globalThis.fetch = async (u, o = {}) => {
    const url = new URL(String(u));
    const call = { method: o.method || "GET", path: url.pathname.replace(/^.*\/gymos-api/, ""), body: o.body ? JSON.parse(o.body) : null };
    sent.push(call);
    const data = reply(url, call.method, call.body);
    return { ok: !!data, status: data ? 200 : 500, json: async () => data || { error: "INTERNAL_ERROR" } };
  };
  await import("../js/admin-panel.js");
  await tick(60);
});

beforeEach(async () => {
  failCodeRead = false;
  $("refreshBtn").click();
  await tick(60);
  sent = [];
  downloads = 0;
});

const rows = () => [...document.querySelectorAll("#usersTableBody tr[data-open-account]")].map((r) => r.dataset.openAccount);
async function edit(id, change = () => {}) {
  document.querySelector(`#usersTableBody [data-action="edit"][data-id="${id}"]`).click();
  await change();
  $("userForm").dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
  await tick(40);
}
const pick = (tier) => { $("userSubType").value = tier; $("userSubType").dispatchEvent(new Event("change")); };

test("paging: following pages are appended once, in order", async () => {
  assert.deepEqual(rows(), ["ann", "old"]);
  window.dispatchEvent(new Event("scroll"));
  window.dispatchEvent(new Event("scroll")); // a second scroll while loading is ignored
  await tick(40);
  assert.deepEqual(rows(), ["ann", "old", "vip", "bob"]);
  window.dispatchEvent(new Event("scroll"));
  await tick(40);
  assert.deepEqual(rows(), ["ann", "old", "vip", "bob", "eve"]);
  $("refreshBtn").click();
  await tick(40);
  assert.deepEqual(rows(), ["ann", "old"], "refresh starts from page one again");
});

test("renaming a customer never touches the subscription", async () => {
  for (const id of ["ann", "old"]) {
    sent = [];
    await edit(id, () => { $("userName").value = "New name"; });
    assert.deepEqual(writes(), [{ method: "PATCH", path: `/api/users/${id}`, body: { name: "New name" } }]);
    assert.ok(sent.some((c) => c.method === "GET" && c.path === "/api/users"), "the list is refreshed after saving");
  }
});

test("the form shows the days left, and +30 adds to them", async () => {
  await edit("ann", () => {
    assert.equal($("userDays").value, "12");
    document.querySelector('[data-days="30"]').click();
  });
  assert.deepEqual(writes().map((w) => w.body), [{ op: "set_remaining", days: 42 }]);
});

test("changing the plan sets the plan and its own length", async () => {
  await edit("ann", () => pick("yearly"));
  assert.deepEqual(writes().map((w) => w.body), [{ op: "set_plan", tier: "yearly" }, { op: "set_remaining", days: 365 }]);
  sent = [];
  await edit("ann", () => pick("lifetime"));
  assert.deepEqual(writes().map((w) => w.body), [{ op: "set_unlimited" }]);
});

test("coupon days are added to the time left and the coupon is claimed once", async () => {
  await edit("ann", async () => {
    $("couponCode").value = "plus30";
    $("applyCouponBtn").click();
    await tick();
    assert.equal(writes().length, 0, "applying alone does not claim it");
  });
  assert.deepEqual(writes().map((w) => w.path.split("/").pop()), ["redeem", "actions"]);
  assert.deepEqual(writes()[1].body, { op: "set_remaining", days: 42 });
});

async function restore(content) {
  document.querySelector('#usersTableBody [data-action="restore"][data-id="ann"]').click();
  await tick();
  const input = [...document.querySelectorAll('input[type="file"]')].pop();
  Object.defineProperty(input, "files", { value: [new File([JSON.stringify(content)], "b.json")] });
  input.dispatchEvent(new Event("change"));
  await tick(40);
  $("confirmOk").click();
  await tick(40);
}
const gym = (code) => ({ codes: [{ code: { code }, gyms: [{ device_id: "", data: { members: [{ id: 9 }] } }] }] });

test("restore writes only to the selected customer's own code, after a snapshot", async () => {
  await restore(gym("AAA-111"));
  assert.deepEqual(writes(), [{ method: "PUT", path: "/api/admin/backup", body: { code: "AAA-111", data: { members: [{ id: 9 }] } } }]);
  assert.equal(downloads, 1, "the current data is saved first");
  sent = [];
  await restore({ kind: "pre-restore-snapshot", code: "AAA-111", data: { members: [{ id: 7 }] } });
  assert.deepEqual(writes()[0].body.data, { members: [{ id: 7 }] }, "our own snapshot can be restored");
});

test("restore refuses another customer's file, a file without members, and a failed snapshot", async () => {
  await restore(gym("ZZZ-999"));
  await restore({ hello: "world" });
  failCodeRead = true;
  await restore(gym("AAA-111"));
  assert.deepEqual(writes(), []);
});

test("admin logout leaves the gym account on this browser signed in", () => {
  $("adminLogoutBtn").click();
  assert.equal(sessionStorage.getItem("dp_admin_token"), null);
  assert.equal(localStorage.getItem("dp_current_user"), '{"id":"gym"}');
});
