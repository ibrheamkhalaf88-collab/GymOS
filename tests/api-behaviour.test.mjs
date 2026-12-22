// Runs the REAL gymos-api Edge Function against an in-memory database.
// The other suites only read its source; these send requests and check what
// happens to customers' licences and gym data.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync, rmSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { stripTypeScriptTypes } from "node:module";

const src = new URL("../supabase/functions/gymos-api/", import.meta.url);
const DAY = 86400000;
const db = { tables: {}, users: [], fail: null, mails: [], beforeWrite: null };

function builder(name) {
  const q = { op: "select", filters: [], sort: null, max: null, single: false, patch: null, conflict: null, returning: false };
  const rows = () => (db.tables[name] ||= []);
  const defaults = { otp_codes: { used: false, attempts: 0 }, codes: { used: false, revoked: false } }[name] || {};
  const run = () => {
    if (db.fail?.table === name && db.fail.op === q.op) return { data: null, error: { code: "XX000", message: "db down" } };
    if (q.op !== "select" && db.beforeWrite) { const f = db.beforeWrite; db.beforeWrite = null; f(name, q); }
    const hit = rows().filter((r) => q.filters.every((f) => f(r)));
    let out = hit;
    if (q.op === "insert" || q.op === "upsert") {
      const keys = q.op === "upsert" ? q.conflict.split(",") : { gyms: ["code", "device_id"], codes: ["code"], admin_settings: ["key"] }[name];
      const same = keys && rows().find((r) => keys.every((k) => r[k] === q.patch[k]));
      if (same && q.op === "insert") return { data: null, error: { code: "23505", message: "duplicate" } };
      if (same) out = [Object.assign(same, structuredClone(q.patch))];
      else {
        const row = { id: `${name}-${rows().length + 1}`, created_at: new Date(Date.now() + rows().length).toISOString(), ...defaults, ...structuredClone(q.patch) };
        rows().push(row); out = [row];
      }
    } else if (q.op === "update") hit.forEach((r) => Object.assign(r, structuredClone(q.patch)));
    else if (q.op === "delete") db.tables[name] = rows().filter((r) => !hit.includes(r));
    if (q.sort) out = [...out].sort((a, b) => (a[q.sort[0]] < b[q.sort[0]] ? -1 : 1) * (q.sort[1] ? 1 : -1));
    if (q.range) out = out.slice(q.range[0], q.range[1] + 1);
    if (q.max != null) out = out.slice(0, q.max);
    out = structuredClone(out);
    if (!q.single) return { data: out, error: null };
    if (out.length > 1) return { data: null, error: { code: "PGRST116", message: "multiple rows" } };
    return { data: out[0] || null, error: null };
  };
  const cmp = (fn) => (k, v) => { q.filters.push((r) => fn(r[k], v)); return b; };
  const b = {
    select: () => b, order: (k, o = {}) => { q.sort = [k, o.ascending !== false]; return b; },
    limit: (n) => { q.max = n; return b; }, range: (x, y) => { q.range = [x, y]; return b; },
    maybeSingle: () => { q.single = true; return b; },
    eq: cmp((a, v) => a === v), is: cmp((a, v) => (a ?? null) === v), in: cmp((a, v) => v.includes(a)),
    lt: cmp((a, v) => a < v), gt: cmp((a, v) => a > v),
    insert: (p) => { q.op = "insert"; q.patch = p; return b; },
    update: (p) => { q.op = "update"; q.patch = p; return b; },
    upsert: (p, o) => { q.op = "upsert"; q.patch = p; q.conflict = o.onConflict; return b; },
    delete: () => { q.op = "delete"; return b; },
    then: (ok, no) => Promise.resolve().then(run).then(ok, no),
  };
  return b;
}
const auth = {
  getUser: async (t) => ({ data: { user: db.users.find((u) => `sb-${u.id}` === t) || null }, error: null }),
  admin: {
    listUsers: async ({ page }) => ({ data: { users: page === 1 ? db.users : [] }, error: null }),
    getUserById: async (id) => ({ data: { user: db.users.find((u) => u.id === id) || null }, error: null }),
    createUser: async (a) => { const u = { id: `u${db.users.length + 1}`, app_metadata: {}, user_metadata: {}, created_at: new Date().toISOString(), ...a }; db.users.push(u); return { data: { user: u }, error: null }; },
    generateLink: async (a) => ({ data: { properties: { hashed_token: `hash-${a.type}-${a.email}` } }, error: null }),
    updateUserById: async (id, a) => { Object.assign(db.users.find((u) => u.id === id), a); return { data: {}, error: null }; },
    deleteUser: async (id) => { db.users = db.users.filter((u) => u.id !== id); return { data: {}, error: null }; },
  },
};
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
globalThis.__stubs = {
  createClient: () => ({ from: builder, auth }),
  bcrypt: { hash: async (p) => `$2a$${p}`, compare: async (p, h) => h === `$2a$${p}` },
  jwt: { sign: (p) => `jwt.${b64(p)}`, verify: (t) => { if (!t.startsWith("jwt.")) throw new Error("bad"); return JSON.parse(Buffer.from(t.slice(4), "base64url")); } },
  nodemailer: { default: { createTransport: () => ({ sendMail: async (m) => { db.mails.push(m); } }) } },
};
let handler;
globalThis.Deno = {
  env: { get: (k) => ({ JWT_SECRET: "test", ADMIN_PASSWORD: "test-admin-pass", ADMIN_EMAIL: "admin@test.local", SMTP_PASS: "x" })[k] },
  serve: (h) => { handler = h; },
};
const dir = mkdtempSync(join(tmpdir(), "gymos-api-"));
const js = stripTypeScriptTypes(readFileSync(new URL("index.ts", src), "utf8"))
  .replace(/import \{ createClient \} from "[^"]+";/, "const { createClient } = globalThis.__stubs;")
  .replace(/import bcrypt from "[^"]+";/, "const { bcrypt } = globalThis.__stubs;")
  .replace(/import jwt from "[^"]+";/, "const { jwt } = globalThis.__stubs;")
  .replace(/await import\("npm:nodemailer[^"]*"\)/g, "globalThis.__stubs.nodemailer");
writeFileSync(join(dir, "index.mjs"), js);
copyFileSync(new URL("totp.mjs", src), join(dir, "totp.mjs"));
await import(pathToFileURL(join(dir, "index.mjs")));
rmSync(dir, { recursive: true, force: true });

let ipN = 0;
async function call(method, path, body, token, ip = `10.0.0.${++ipN}`) {
  const res = await handler(new Request(`https://x.test/gymos-api${path}`, {
    method, headers: { "x-real-ip": ip, ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  }));
  return { status: res.status, body: await res.json() };
}
const codeRow = (o) => ({ code: "AAAAAA", tier: "monthly", days: 30, owner: "", used: true, revoked: false,
  used_at: new Date(Date.now() - 5 * DAY).toISOString(), created_at: new Date(Date.now() - 6 * DAY).toISOString(),
  devices: [], device_limit: 3, ...o });
const user = (o) => ({ id: "u1", email: "gym@test.local", user_metadata: {}, app_metadata: {}, created_at: "2026-01-01T00:00:00Z", ...o });
const tok = (code, deviceId = "d1") => `jwt.${b64({ code, deviceId })}`;
const adminTok = `jwt.${b64({ admin: true })}`;
const row = (c) => db.tables.codes.find((r) => r.code === c);
const daysLeft = (r) => Math.round((Date.parse(r.used_at) + r.days * DAY - Date.now()) / DAY);
async function otpFor(email) {
  assert.equal((await call("POST", "/api/auth/send-otp", { email })).status, 200);
  return db.tables.otp_codes.findLast((r) => r.email === email && !r.used).code;
}
beforeEach(() => { db.tables = { codes: [], gyms: [], otp_codes: [] }; db.users = []; db.fail = null; db.mails = []; db.beforeWrite = null; });

test("OTP sign-in opens the newest licence, does not mint a trial and does not restart the clock", async () => {
  db.tables.codes = [
    codeRow({ code: "TRIAL1", tier: "trial", owner: "gym@test.local", used_at: new Date(Date.now() - 40 * DAY).toISOString() }),
    codeRow({ code: "PAID01", owner: "gym@test.local", used_at: new Date(Date.now() - 20 * DAY).toISOString() }),
  ];
  const r = await call("POST", "/api/auth/verify-otp", { email: "gym@test.local", code: await otpFor("gym@test.local"), deviceId: "d1" });
  assert.equal(r.status, 200);
  assert.equal(r.body.record.code, "PAID01");
  assert.equal(db.tables.codes.length, 2);
  assert.equal(Math.round((Date.parse(r.body.user.subEnd) - Date.now()) / DAY), 10);
  assert.deepEqual(row("PAID01").devices.map((d) => d.deviceId), ["d1"]);
});

const signInAs = async (email) => call("POST", "/api/auth/verify-otp", { email, name: "New", code: await otpFor(email), deviceId: "d1" });
const left = (r) => Math.round((r.body.record.expiresAt - Date.now()) / DAY);
const googleUser = (o) => user({ email: "g@test.local", app_metadata: { providers: ["google"] }, created_at: new Date().toISOString(), ...o });

test("a new email gets 30 free days once, and the clock never restarts", async () => {
  let r = await signInAs("first@test.local");
  assert.equal(r.status, 200);
  assert.equal(r.body.user.subscription, "trial");
  assert.equal(left(r), 30);
  assert.equal(db.users[0].user_metadata.subTier, "trial");
  assert.equal((await call("GET", "/api/gym", null, r.body.token)).status, 200);
  db.tables.codes[0].used_at = new Date(Date.now() - 31 * DAY).toISOString();
  r = await signInAs("first@test.local");
  assert.equal(r.body.expired, true);
  assert.equal(db.tables.codes.length, 1);
  assert.equal((await call("GET", "/api/gym", null, r.body.token)).body.error, "EXPIRED");
});

test("deleting the account and its code, or another spelling of the inbox, earns no second month", async () => {
  await signInAs("some.one@gmail.com");
  const code = db.tables.codes[0].code;
  assert.equal((await call("DELETE", `/api/users/${db.users[0].id}?confirm=DELETE-${db.users[0].id}`, null, adminTok)).status, 200);
  db.tables.codes = db.tables.codes.filter((c) => c.code !== code);
  for (const e of ["some.one@gmail.com", "someone+2@gmail.com", "Someone@googlemail.com"]) {
    assert.equal((await signInAs(e.toLowerCase())).body.error, "PENDING_ACTIVATION", e);
  }
  assert.equal(db.tables.codes.length, 0);
});

test("an account the admin closed, or one from before the offer, cannot open itself", async () => {
  const mine = () => call("POST", "/api/auth/mine", { deviceId: "d1" }, "sb-u1");
  const act = (b) => call("POST", "/api/admin/users/u1/actions", b, adminTok);
  db.users = [googleUser({ created_at: "2026-12-21T23:00:00Z" })];
  assert.equal((await mine()).body.error, "NO_CODE");
  assert.equal((await signInAs("g@test.local")).body.error, "PENDING_ACTIVATION");
  db.users = [googleUser()];
  await act({ op: "terminate" });
  assert.equal((await mine()).body.error, "NO_CODE");
  db.tables.admin_settings = [];
  await act({ op: "suspend" });
  assert.equal((await mine()).body.error, "SUSPENDED");
  await act({ op: "reactivate" });
  assert.equal((await mine()).body.error, "NO_CODE");
  assert.equal((await call("POST", "/api/users", { email: "made@test.local", password: "longenough1", subscription: { tier: "none" } }, adminTok)).status, 201);
  assert.equal((await signInAs("made@test.local")).body.error, "PENDING_ACTIVATION");
  assert.equal(db.tables.codes.length, 0);
});

test("deleting a customer's code for good does not turn them into a new customer", async () => {
  db.tables.codes = [codeRow({ code: "PAID01", owner: "was@test.local" })];
  const ask = await call("DELETE", "/api/codes/PAID01?permanent=true", null, adminTok);
  assert.equal(ask.body.error, "CONFIRMATION_REQUIRED");
  assert.equal((await call("DELETE", `/api/codes/PAID01?permanent=true&confirm=${ask.body.confirmToken}`, null, adminTok)).status, 200);
  assert.equal((await signInAs("was@test.local")).body.error, "PENDING_ACTIVATION");
});

test("Google sign-up gets the month too, two requests at once open one; an unproven address gets none", async () => {
  const mine = () => call("POST", "/api/auth/mine", { deviceId: "d1" }, "sb-u1");
  db.users = [googleUser({ app_metadata: { providers: ["email"] } })];
  assert.equal((await mine()).body.error, "NO_CODE");
  db.users = [googleUser()];
  for (const r of await Promise.all([mine(), mine()])) assert.equal(r.status, 200);
  assert.equal(db.tables.codes.length, 1);
  const r = await mine();
  assert.equal(r.status, 200);
  assert.equal(left(r), 30);
});

test("a database error while opening the month does not use it up", async () => {
  db.fail = { table: "codes", op: "insert" };
  assert.equal((await signInAs("dberr@test.local")).status, 500);
  db.fail = null;
  assert.equal(left(await signInAs("dberr@test.local")), 30);
});

test("without a free month, the plan the admin sets opens the gym with sync", async () => {
  db.tables.admin_settings = [{ key: "trial:new@test.local", value: "x" }];
  const signIn = async () => call("POST", "/api/auth/verify-otp", { email: "new@test.local", name: "New", code: await otpFor("new@test.local"), deviceId: "d1" });
  let r = await signIn();
  assert.equal(r.body.error, "PENDING_ACTIVATION");
  assert.equal(r.body.token, undefined);
  assert.equal(r.body.tokenHash, "hash-magiclink-new@test.local");
  assert.equal(db.tables.codes.length, 0);
  await signIn();
  assert.equal(db.users.length, 1, "one account, however often they try");

  const op = (b) => call("POST", `/api/admin/users/${db.users[0].id}/actions`, b, adminTok);
  assert.equal((await op({ op: "set_plan", tier: "trial" })).status, 200);
  r = await signIn();
  assert.equal(r.status, 200);
  assert.equal(daysLeft(db.tables.codes[0]), 30);
  assert.equal((await call("GET", "/api/gym", null, r.body.token)).status, 200);
  await op({ op: "adjust_days", days: 10 });
  assert.equal(db.tables.codes.length, 1, "later changes reuse the code");
  assert.equal(daysLeft(db.tables.codes[0]), 40);
  db.tables.codes[0].used_at = new Date(Date.now() - 41 * DAY).toISOString();
  assert.equal((await call("GET", "/api/gym", null, r.body.token)).body.error, "EXPIRED");
});

test("a code the admin assigned starts at the next sign-in, after the time already paid, with the gym", async () => {
  db.users = [user()];
  db.tables.codes = [codeRow({ code: "OLD001", owner: "gym@test.local" }),
    codeRow({ code: "NEW001", owner: "gym@test.local", used: false, used_at: null, created_at: new Date().toISOString() })];
  db.tables.gyms = [{ code: "OLD001", device_id: "", data: { members: [{ id: "m1" }] }, saved_at: "2026-01-01" }];
  for (let i = 0; i < 2; i++) assert.equal((await call("POST", "/api/auth/mine", { deviceId: "d1" }, "sb-u1")).body.record.code, "NEW001");
  assert.equal(row("NEW001").used, true);
  assert.equal(daysLeft(row("NEW001")), 55);
  assert.equal(db.tables.gyms.find((g) => g.code === "NEW001").data.members.length, 1);
});

test("a suspended account without a code hears so, and a renewed code reaches a code-only device", async () => {
  db.users = [user({ app_metadata: { suspended: true } })];
  assert.equal((await call("POST", "/api/auth/mine", { deviceId: "d1" }, "sb-u1")).body.error, "SUSPENDED");
  db.tables.codes = [codeRow({ devices: [{ deviceId: "d1" }] })];
  const r = await call("POST", "/api/auth/refresh", { code: "AAAAAA", deviceId: "d1" });
  assert.equal(r.body.record.expiresAt, Date.parse(row("AAAAAA").used_at) + 30 * DAY);
});

test("suspended and revoked accounts cannot sign in with an email code", async () => {
  db.tables.codes = [codeRow({ code: "SUSP01", owner: "s@test.local", account_suspended: true }), codeRow({ code: "REVK01", owner: "r@test.local", revoked: true })];
  assert.equal((await call("POST", "/api/auth/verify-otp", { email: "s@test.local", code: await otpFor("s@test.local") })).body.error, "SUSPENDED");
  assert.equal((await call("POST", "/api/auth/verify-otp", { email: "r@test.local", code: await otpFor("r@test.local") })).body.error, "REVOKED");
});

test("an email code dies after five wrong guesses from any address, and works only once", async () => {
  const good = await otpFor("a@test.local");
  const bad = good === "000000" ? "111111" : "000000";
  for (let i = 0; i < 5; i++) assert.equal((await call("POST", "/api/auth/verify-otp", { email: "a@test.local", code: bad })).status, 400);
  assert.equal((await call("POST", "/api/auth/verify-otp", { email: "a@test.local", code: good })).status, 400);
  const next = await otpFor("b@test.local");
  assert.equal((await call("POST", "/api/auth/verify-otp", { email: "b@test.local", code: next })).status, 200);
  assert.equal((await call("POST", "/api/auth/verify-otp", { email: "b@test.local", code: next })).status, 400);
});

test("password reset changes the email login and every owned code", async () => {
  db.users = [user()];
  db.tables.codes = [codeRow({ code: "MINE01", owner: "user:u1" }), codeRow({ code: "MINE02", owner: "gym@test.local" }), codeRow({ code: "OTHER1", owner: "x@test.local", pass_hash: "keep" })];
  const r = await call("POST", "/api/auth/reset-password-otp", { email: "gym@test.local", code: await otpFor("gym@test.local"), newPassword: "new-password-1" });
  assert.equal(r.status, 200);
  assert.equal(db.users[0].password, "new-password-1");
  assert.equal(row("MINE01").pass_hash, "$2a$new-password-1");
  assert.equal(row("MINE02").pass_hash, "$2a$new-password-1");
  assert.equal(row("OTHER1").pass_hash, "keep");
});

test("gym save: a failed read never overwrites the cloud copy", async () => {
  db.tables.codes = [codeRow()];
  db.tables.gyms = [{ code: "AAAAAA", device_id: "", saved_at: "2026-01-01T00:00:00.000Z", data: { members: [{ id: "m1", updatedAt: 1 }] } }];
  db.fail = { table: "gyms", op: "select" };
  assert.equal((await call("PUT", "/api/gym", { data: { members: [] } }, tok("AAAAAA"))).status, 500);
  assert.equal((await call("GET", "/api/gym", null, tok("AAAAAA"))).status, 500, "an error is not an empty gym");
  assert.equal(db.tables.gyms[0].data.members.length, 1);
  db.fail = { table: "codes", op: "select" };
  assert.equal((await call("GET", "/api/gym", null, tok("AAAAAA"))).status, 500, "an error is not a revoked licence");
});

test("gym save: two devices saving at the same moment keep both changes", async () => {
  db.tables.codes = [codeRow()];
  const at = "2026-01-01T00:00:00.000Z";
  db.tables.gyms = [{ code: "AAAAAA", device_id: "", saved_at: at, data: { members: [{ id: "m1", updatedAt: 1 }] } }];
  db.beforeWrite = () => { Object.assign(db.tables.gyms[0], { saved_at: "2026-01-02T00:00:00.000Z", data: { members: [{ id: "m1", updatedAt: 1 }, { id: "m2", updatedAt: 2 }] } }); };
  const r = await call("PUT", "/api/gym", { data: { members: [{ id: "m3", updatedAt: 3 }] } }, tok("AAAAAA"));
  assert.equal(r.status, 200);
  assert.deepEqual(db.tables.gyms[0].data.members.map((m) => m.id).sort(), ["m1", "m2", "m3"]);
  // first save ever, and another device creates the row in between
  db.tables.gyms = [];
  db.beforeWrite = () => { db.tables.gyms.push({ code: "AAAAAA", device_id: "", saved_at: at, data: { members: [{ id: "m1", updatedAt: 1 }] } }); };
  assert.equal((await call("PUT", "/api/gym", { data: { members: [{ id: "m2", updatedAt: 2 }] } }, tok("AAAAAA"))).status, 200);
  assert.deepEqual(db.tables.gyms[0].data.members.map((m) => m.id).sort(), ["m1", "m2"]);
});

test("renewal extends the real licence and ignores an end date the user edited", async () => {
  db.users = [user({ user_metadata: { subTier: "monthly", subStart: new Date().toISOString(), subEnd: new Date(Date.now() + 3000 * DAY).toISOString() } })];
  db.tables.codes = [codeRow({ code: "OLD001", owner: "gym@test.local", used_at: new Date(Date.now() - 20 * DAY).toISOString() }), codeRow({ code: "NEW001", used: false, used_at: null })];
  const r = await call("POST", "/api/auth/activate", { code: "NEW001", deviceId: "d1" }, "sb-u1");
  assert.equal(r.status, 200);
  assert.equal(daysLeft(row("NEW001")), 40, "10 days left + 30 new");
  assert.equal(Math.round((Date.parse(db.users[0].user_metadata.subEnd) - Date.now()) / DAY), 40);
});

test("admin: a new plan starts today and lifetime is not cut by adding days", async () => {
  db.users = [user()];
  db.tables.codes = [codeRow({ owner: "user:u1", used_at: new Date(Date.now() - 200 * DAY).toISOString() })];
  const op = (b) => call("POST", "/api/admin/users/u1/actions", b, adminTok);
  assert.equal((await op({ op: "set_plan", tier: "monthly" })).status, 200);
  assert.equal(daysLeft(row("AAAAAA")), 30);
  assert.equal((await op({ op: "set_unlimited" })).body.after.unlimited, true);
  assert.equal((await op({ op: "adjust_days", days: 7 })).body.error, "ALREADY_UNLIMITED");
  assert.equal(row("AAAAAA").tier, "lifetime");
  db.fail = { table: "codes", op: "update" };
  assert.equal((await op({ op: "set_plan", tier: "yearly" })).status, 500, "a failed write is never reported as done");
});

test("admin login locks after eight wrong passwords and 2FA setup cannot disarm 2FA", async () => {
  const login = (password, ip) => call("POST", "/api/admin/login", { email: "admin@test.local", password }, null, ip);
  for (let i = 0; i < 8; i++) assert.equal((await login("nope", "9.9.9.9")).status, 401);
  assert.equal((await login("test-admin-pass", "9.9.9.9")).status, 429);
  assert.equal((await login("test-admin-pass", "9.9.9.8")).status, 200);
  db.tables.admin_2fa = [{ admin_email: "admin@test.local", secret: "S", enabled: true, recovery_codes: [] }];
  assert.equal((await call("POST", "/api/admin/2fa/setup", {}, adminTok)).body.error, "ALREADY_ENABLED");
  db.fail = { table: "admin_2fa", op: "select" };
  assert.equal((await login("test-admin-pass", "9.9.9.7")).status, 500, "a failed lookup must not skip 2FA");
});

test("the contact form is rate limited", async () => {
  const send = () => call("POST", "/api/contact", { name: "n", email: "e@x.y", subject: "s", message: "m" }, null, "8.8.8.8");
  for (let i = 0; i < 5; i++) assert.equal((await send()).status, 200);
  assert.equal((await send()).status, 429);
});

// ---------- trainers' page ----------
const KEY = "k_0123456789abcdef";
const trainerGym = (o = {}) => ({
  code: "AAAAAA", device_id: "", saved_at: new Date().toISOString(),
  data: {
    trainers: [{ id: "t1", name: "Ahmad", salary: 900, portalKey: KEY, updatedAt: 1 }, { id: "t2", name: "Sami", portalKey: "k_ffffffffffffffff", updatedAt: 1 }],
    settings: [{ id: "trainerPortal", value: true, updatedAt: 1 }, { id: "gymName", value: "Gym", updatedAt: 1 }],
    members: [
      { id: "m1", name: "Ended", trainerId: "t1", status: "active", expiresAt: Date.now() - DAY, paidAmount: 77, dueAmount: 5, updatedAt: 1 },
      { id: "m2", name: "Frozen", trainerId: "t1", status: "frozen", remainingDays: 9, expiresAt: Date.now() - DAY, updatedAt: 1 },
      { id: "m3", name: "Active", trainerId: "t1", status: "active", expiresAt: Date.now() + DAY, updatedAt: 1 },
      { id: "m4", name: "OtherTrainer", trainerId: "t2", status: "active", expiresAt: Date.now() - DAY, updatedAt: 1 },
      { id: "m5", name: "NoTrainer", status: "active", expiresAt: Date.now() - DAY, updatedAt: 1 },
    ],
    ledger: [{ id: "l1", type: "revenue", amount: 777, updatedAt: 1 }], ...o,
  },
});
async function trainerLink(trainerId = "t1") {
  const r = await call("POST", "/api/trainer/link", { trainerId }, tok("AAAAAA"));
  return r.body.token;
}
const signup = (o) => ({ id: "m_0123456789abcdef", name: "New", phone: "0599", plan: "pro", days: 30, paidAmount: 49, dueAmount: 10, ...o });

test("trainers' page: a trainer sees only their own ended and frozen members, and no money", async () => {
  db.tables.codes = [codeRow()]; db.tables.gyms = [trainerGym()];
  const r = await call("GET", "/api/trainer/me", null, await trainerLink());
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.ended.map((m) => m.name), ["Ended"]);
  assert.deepEqual(r.body.frozen.map((m) => m.name), ["Frozen"]);
  assert.doesNotMatch(JSON.stringify(r.body), /OtherTrainer|NoTrainer|777|900|salary|paidAmount|dueAmount|portalKey/);
});

test("trainers' page: the link opens nothing that belongs to the owner", async () => {
  db.tables.codes = [codeRow()]; db.tables.gyms = [trainerGym()];
  const t = await trainerLink();
  for (const [m, p, b] of [["GET", "/api/gym"], ["PUT", "/api/gym", { data: { members: [] } }], ["POST", "/api/trainer/link", { trainerId: "t2" }],
    ["POST", "/api/auth/set-password", { password: "newpass123" }], ["GET", "/api/users"]]) {
    const r = await call(m, p, b, t);
    assert.ok(r.status === 401 || r.status === 403, `${m} ${p} → ${r.status}`);
  }
  assert.equal(db.tables.codes[0].pass_hash, undefined);
  assert.equal((await call("GET", "/api/trainer/me", null, tok("AAAAAA"))).status, 401, "an owner's token is not a trainer's");
});

test("trainers' page: a registration reaches the gym once, with its payment, credited to the trainer", async () => {
  db.tables.codes = [codeRow()]; db.tables.gyms = [trainerGym()];
  const t = await trainerLink();
  const r = await call("POST", "/api/trainer/members", signup({ trainerId: "t2", status: "frozen" }), t);
  assert.equal(r.status, 200);
  await call("POST", "/api/trainer/members", signup(), t); // the phone sends it again
  const { members, ledger } = db.tables.gyms[0].data;
  const added = members.filter((m) => m.name === "New");
  assert.equal(added.length, 1);
  assert.deepEqual([added[0].trainerId, added[0].addedBy, added[0].status, added[0].dueAmount], ["t1", "trainer", "active", 10]);
  assert.equal(members.length, 6, "nobody else was touched");
  assert.deepEqual(ledger.filter((l) => l.memberId === added[0].id).map((l) => [l.amount, l.trainerId, l.type]), [[49, "t1", "revenue"]]);
  assert.equal(r.body.registeredMonth, 1);
});

test("trainers' page: a registration the owner deleted does not come back, and bad input is refused", async () => {
  db.tables.codes = [codeRow()]; db.tables.gyms = [trainerGym({ _tombstones: { members: { m_0123456789abcdef: 5 } } })];
  const t = await trainerLink();
  assert.equal((await call("POST", "/api/trainer/members", signup(), t)).status, 200);
  for (const bad of [{ id: "m1" }, { name: " " }, { days: 0 }, { days: 5000 }, { plan: "free" }, { paidAmount: -1 }, { dueAmount: "x" }]) {
    assert.equal((await call("POST", "/api/trainer/members", signup({ id: "m_aaaaaaaaaaaaaaaa", ...bad }), t)).status, 400, JSON.stringify(bad));
  }
  assert.equal(db.tables.gyms[0].data.members.length, 5);
});

test("trainers' page: closed by the owner, by a new key, by deleting the trainer, or with the gym", async () => {
  const closed = async (change) => {
    db.tables.codes = [codeRow()]; db.tables.gyms = [trainerGym()];
    const t = await trainerLink();
    change(db.tables.gyms[0].data, db.tables.codes[0]);
    return (await call("GET", "/api/trainer/me", null, t)).body.error;
  };
  assert.equal(await closed((d) => { d.settings[0].value = false; }), "LINK_DISABLED");
  assert.equal(await closed((d) => { d.trainers[0].portalKey = "k_another_key_123456"; }), "LINK_DISABLED");
  assert.equal(await closed((d) => { d.trainers[0].portalKey = null; }), "LINK_DISABLED");
  assert.equal(await closed((d) => { d.trainers.shift(); }), "LINK_DISABLED");
  assert.equal(await closed((d, c) => { c.revoked = true; }), "GYM_INACTIVE");
  assert.equal(await closed((d, c) => { c.sync_enabled = false; }), "GYM_INACTIVE");
});

test("trainers' page: no link before the owner turns the page on", async () => {
  db.tables.codes = [codeRow()]; db.tables.gyms = [trainerGym({ settings: [] })];
  assert.equal((await call("POST", "/api/trainer/link", { trainerId: "t1" }, tok("AAAAAA"))).status, 409);
});

test("fixed bills and shared settings reach the gym's other devices", async () => {
  db.tables.codes = [codeRow()];
  await call("PUT", "/api/gym", { data: { bills: [{ id: "b1", updatedAt: 1 }], settings: [{ id: "prices", value: { pro: 60 }, updatedAt: 2 }] } }, tok("AAAAAA", "d1"));
  await call("PUT", "/api/gym", { data: { members: [] } }, tok("AAAAAA", "d2")); // an older version of the app
  const r = await call("GET", "/api/gym", null, tok("AAAAAA", "d3"));
  assert.deepEqual([r.body.data.bills.length, r.body.data.settings[0].value.pro], [1, 60]);
});

test("trainers' page: men's and women's sections — asked for only when split, and junk is not stored", async () => {
  db.tables.codes = [codeRow()]; db.tables.gyms = [trainerGym()];
  const t = await trainerLink();
  assert.equal((await call("GET", "/api/trainer/me", null, t)).body.split, false);
  db.tables.gyms[0].data.settings.push({ id: "splitGender", value: true, updatedAt: 1 });
  assert.equal((await call("GET", "/api/trainer/me", null, t)).body.split, true);
  await call("POST", "/api/trainer/members", signup({ gender: "female" }), t);
  await call("POST", "/api/trainer/members", signup({ id: "m_bbbbbbbbbbbbbbbb", name: "Odd", gender: "<b>" }), t);
  const by = (n) => db.tables.gyms[0].data.members.find((m) => m.name === n);
  assert.equal(by("New").gender, "female");
  assert.equal("gender" in by("Odd"), false);
});
