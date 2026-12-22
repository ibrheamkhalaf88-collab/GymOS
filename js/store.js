// ============================================================
// Store — local-first data for facility data (per device)
// Members / Devices / Ledger / Check-ins / Notifications
// All client business data stays on the device by design.
// ============================================================

import { requireWrite } from "./access.js";
import { codeSessionFromRecord, readSession, writeSession } from "./session.js";

const PREFIX = "dp_";
// "bills" are the monthly fixed expenses; "settings" holds one row per shared option
// (prices, gym name, trainers' page) so every device of the gym has the same ones.
const COLLECTIONS = ["members", "devices", "trainers", "ledger", "bills", "settings", "checkins", "notifications", "audit_log"];
const TABLES = COLLECTIONS.filter((c) => c !== "settings"); // what a spreadsheet export holds
const TOMB_KEY = "dp_tombstones";
const LEGACY_AUDIT_KEY = "dp_audit_log"; // one log shared by every account on the device
const AUDIT_MAX = 5000; // احتفظ بـ 5000 عملية كحد أقصى

const listeners = new Map();
let _suppressCloud = false;

// Single source of truth for "is cloud sync allowed to run?". dp_cloud is the
// explicit flag, but a licence with data_enabled implies sync is on — so a
// freshly activated code (which mints a JWT but never asked for a password)
// still uploads automatically instead of waiting for a manual "enable cloud".
function cloudEnabled() {
  if (localStorage.getItem("dp_cloud") === "1") return true;
  try {
    const lic = JSON.parse(localStorage.getItem("dp_license") || "null");
    if (lic && lic.code && lic.data_enabled !== false && lic.sync_enabled !== false) return true;
  } catch {}
  return false;
}

// ---- Per-account data isolation ----
// كل حساب له نطاق تخزين خاص به (dp_<id>_members …) حتى لا يرى أو يمسح أحدهم
// بيانات الآخر على نفس الجهاز. قبل الحسابات كانت البيانات عمومية على الجهاز.
function currentAccountId() {
  try {
    const u = JSON.parse(localStorage.getItem("dp_current_user") || "null");
    if (u && u.id) return String(u.id).replace(/[^A-Za-z0-9_-]/g, "") || null;
  } catch {}
  return null;
}

function memColKey(col) {
  const uid = currentAccountId();
  return uid ? `${PREFIX}${uid}_${col}` : `${PREFIX}${col}`;
}
function memTombKey() {
  const uid = currentAccountId();
  return uid ? `${PREFIX}${uid}_tombstones` : TOMB_KEY;
}
function memSeededKey() {
  const uid = currentAccountId();
  return uid ? `${PREFIX}${uid}_seeded` : "dp_seeded";
}
// السحابة مرتبطة بترخيص الجهاز — لا تسمح بدفع بيانات حساب آخر إلى سحابة
// ترخيص لا يملكه، ولا تعطل المزامنة إلا إذا كان الحساب مالك الترخيص.
export function cloudAllowed(lic) {
  if (!lic) return false;
  if (!lic.owner) return true;
  const o = String(lic.owner).toLowerCase();
  try {
    const u = JSON.parse(localStorage.getItem("dp_current_user") || "null");
    if (!u) return true;
    // جلسة كود التفعيل (activate.js) هي نفسها حساب هذا الترخيص — id هو الكود
    // نفسه. أقوى مطابقة ممكنة عندما يكون المالك رقم هاتف أو اسم بلا بريد
    // للمقارنة: بدونها كانت جلسات الأكواد تُطفئ المزامنة بصمت.
    if (u.id && lic.code && String(u.id).toLowerCase() === String(lic.code).toLowerCase()) return true;
    const email = String(u.email || "").toLowerCase();
    // Email-linked codes store owner as "user:<uuid>" (set by /api/trial under
    // a Supabase session) — they must match the session's user id, not email.
    // Without this, every email-linked account was silently never syncing.
    return email === o
      || (!!u.id && o === `user:${String(u.id).toLowerCase()}`);
  } catch { return true; }
}

function read(col) {
  try { return JSON.parse(localStorage.getItem(memColKey(col))) || []; }
  catch { return []; }
}
function readTomb() {
  try { return JSON.parse(localStorage.getItem(memTombKey())) || {}; }
  catch { return {}; }
}
function writeTomb(t) { localStorage.setItem(memTombKey(), JSON.stringify(t)); }
function tsOf(it) { return Number(it && it.updatedAt) || Number(it && it.createdAt) || 0; }

// ---------- Audit Log ----------
// One log per account. It used to be a single device-wide key, so signing in to
// a second gym showed the first gym's member names and phones. An account that
// has no log yet starts from its OWN rows of that shared key.
function readAudit() {
  const list = parseList(localStorage.getItem(memColKey("audit_log")));
  if (list) return list;
  const uid = currentAccountId();
  return (parseList(localStorage.getItem(LEGACY_AUDIT_KEY)) || [])
    .filter((l) => l && String(l.userId).replace(/[^A-Za-z0-9_-]/g, "") === uid);
}
function writeAudit(list) {
  // The member/payment row is already saved by now. A full disk must not turn
  // that into an exception, or the ledger entry that follows is never written.
  try { localStorage.setItem(memColKey("audit_log"), JSON.stringify(list)); }
  catch (e) { console.warn("[GymOS] audit entry skipped:", e && e.message); }
}
function parseList(raw) {
  try { const v = JSON.parse(raw); return Array.isArray(v) ? v : null; }
  catch { return null; }
}

function currentUserIdentity() {
  try {
    const u = JSON.parse(localStorage.getItem("dp_current_user") || "null");
    if (u) return { id: u.id, name: u.name, email: u.email };
  } catch {}
  return { id: "unknown", name: "Unknown", email: "" };
}

function auditLog(action, collection, itemId, details = {}) {
  const user = currentUserIdentity();
  const log = {
    id: uid("audit"),
    ts: Date.now(),
    action,           // "create" | "update" | "delete"
    collection,       // "members" | "devices" | "trainers" | "ledger" | "checkins"
    itemId,
    userId: user.id,
    userName: user.name,
    userEmail: user.email,
    details,          // { before: {...}, after: {...}, fields: ["name", "phone"] }
  };
  const logs = readAudit();
  logs.unshift(log);
  if (logs.length > AUDIT_MAX) logs.length = AUDIT_MAX;
  writeAudit(logs);
  return log;
}

function getAuditLog(options = {}) {
  let logs = readAudit();
  if (options.collection) logs = logs.filter(l => l.collection === options.collection);
  if (options.itemId) logs = logs.filter(l => l.itemId === options.itemId);
  if (options.userId) logs = logs.filter(l => l.userId === options.userId);
  if (options.action) logs = logs.filter(l => l.action === options.action);
  if (options.since) logs = logs.filter(l => l.ts >= options.since);
  if (options.until) logs = logs.filter(l => l.ts <= options.until);
  if (options.limit) logs = logs.slice(0, options.limit);
  return logs;
}

function write(col, list) {
  const key = memColKey(col);
  const payload = JSON.stringify(list);
  try {
    localStorage.setItem(key, payload);
  } catch (e) {
    // Quota exceeded (or private mode): never silently lose the write. Surface
    // it so the UI can warn the user to export a backup instead of pretending
    // the data was saved.
    console.warn("[GymOS] localStorage write failed:", e && e.message, "for", col);
    try { window.dispatchEvent(new CustomEvent("dp:storagefull", { detail: { col, error: e && e.message } })); } catch {}
    // Do not throw — callers expect void; the event above is the signal.
  }
  emit(col, list);
  if (!_suppressCloud) queueCloudSave();
}

// ---- Website cloud sync (online mode only) ----
// After login/activation with a password, every change is pushed to the
// cloud so the owner can continue from any browser.
// NOTE: only a *minimal* subset is sent to the cloud (no member photos,
// no volatile checkin/notification logs) to keep cloud storage very small.
let _cloudTimer = null;

// ---- Sync status (for the live badge in Settings) ----
// dp_pending_sync = "1" means: there are local changes that have NOT
// reached the cloud yet. The Settings cloud-sync row renders this state
// live; the UI listens to the "dp:syncstatus" event.
const PENDING_KEY = "dp_pending_sync";
let _editSeq = 0; // bumped on every local change, so a push can tell what it covered
let _syncState = "ok"; // ok | syncing | error | auth
let _lastSyncOk = 0;

function setSyncState(s) {
  if (_syncState === s) return;
  _syncState = s;
  try { window.dispatchEvent(new CustomEvent("dp:syncstatus")); } catch {}
}

// ---- Auth-failure suspension (G4) ----
// بعد ٣ فشل متتالي بسبب انتهاء الجلسة نُعلّق المؤقّت (20s) كي لا يضرب 401
// بلا نهاية. تُستأنف المزامنة تلقائياً عند أول نجاح (markSaved → resumeAutoSync)
// أو يدوياً من زر «مزامنة الآن» الذي ينادي syncNow مباشرة.
const AUTH_SUSPEND_AFTER = 3;
let _authFails = 0;

function noteAuthFailure() {
  _authFails += 1;
  if (_authFails >= AUTH_SUSPEND_AFTER && _syncTimer) {
    clearInterval(_syncTimer);
    _syncTimer = null;
  }
}

function resumeAutoSync() {
  if (_syncTimer) return;
  if (!cloudEnabled()) return;
  const lic = JSON.parse(localStorage.getItem("dp_license") || "null");
  if (!lic || !lic.code || !cloudAllowed(lic)) return;
  _syncTimer = setInterval(syncNow, 20000);
}

function syncStatus() {
  const enabled = cloudEnabled();
  const pending = enabled && localStorage.getItem(PENDING_KEY) === "1";
  const state = !enabled ? "off"
    : _syncing ? "syncing"
    : _syncState === "auth" ? "auth"
    : _syncState === "error" ? "error"
    : pending ? "pending" : "ok";
  return { state, pending, lastOk: _lastSyncOk, enabled };
}

function syncStatusDetailed() {
  const base = syncStatus();
  if (!base.enabled && base.state !== "off") return base;
  
  // Count pending items by collection
  const pendingCounts = {};
  COLLECTIONS.forEach(c => {
    if (c === "audit_log") return;
    const list = read(c);
    // Items with updatedAt > lastSyncOk are pending
    const pending = list.filter(item => item.updatedAt && item.updatedAt > _lastSyncOk).length;
    if (pending > 0) pendingCounts[c] = pending;
  });
  
  const totalPending = Object.values(pendingCounts).reduce((a, b) => a + b, 0);
  
  return {
    ...base,
    pendingCounts,
    totalPending,
    lastSyncOk: _lastSyncOk,
    lastSyncOkFormatted: _lastSyncOk ? new Date(_lastSyncOk).toLocaleString("ar-EG", { day: "numeric", month: "numeric", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "—",
  };
}

function markSaved(pushedSeq) {
  // Edits made while the request was in flight are not in the cloud yet.
  if (pushedSeq === _editSeq) localStorage.removeItem(PENDING_KEY);
  _lastSyncOk = Date.now();
  _authFails = 0; // نجاح واحد يلغي سلسلة فشل المصادقة
  resumeAutoSync(); // إن كان المؤقّت معلّقاً بسبب 401 → أعد تشغيله
  setSyncState("ok");
}

const LOCAL_ONLY = new Set(["checkins", "notifications", "audit_log"]); // never leave the device

function cloudDump() {
  const dump = {};
  COLLECTIONS.forEach((c) => {
    if (LOCAL_ONLY.has(c)) return;
    const list = read(c);
    if (c === "members") {
      dump[c] = list.filter((x) => !x._demo).map(({ photo: _photo, ...m }) => m); // drop demo rows + heavy base64 photos
    } else {
      dump[c] = list.filter((x) => !x._demo);
    }
  });
  dump._tombstones = readTomb();
  return dump;
}

function queueCloudSave() {
  if (!cloudEnabled()) return;
  _editSeq += 1;
  // There are local changes not yet confirmed by the cloud → badge "unsynced".
  localStorage.setItem(PENDING_KEY, "1");
  try { window.dispatchEvent(new CustomEvent("dp:syncstatus")); } catch {}
  clearTimeout(_cloudTimer);
  _cloudTimer = setTimeout(async () => {
    try {
      const lic = JSON.parse(localStorage.getItem("dp_license") || "null");
      if (!lic || !lic.code || !cloudAllowed(lic)) { localStorage.removeItem(PENDING_KEY); return; }
      const { codesDb } = await import("./db.js");
      if (!codesDb.saveGym) { localStorage.removeItem(PENDING_KEY); return; }
      const dump = cloudDump();
      const seq = _editSeq;
      // saveGym resolves { ok:false } instead of throwing on failure — only a
      // confirmed push may clear the pending flag (a silent false here used
      // to show "synced" while the data never left this device).
      const res = await codesDb.saveGym(lic.code, { savedAt: Date.now(), data: dump });
      if (!res.ok) {
        if (res.auth) { setSyncState("auth"); noteAuthFailure(); }
        else setSyncState("error");
        return;
      }
      markSaved(seq);
    } catch (err) {
      setSyncState("error"); // pending flag stays set → retried by sync loop / online event
      console.warn("[GymOS] cloud save skipped:", err && err.message);
    }
  }, 1500);
}
// ---------- Multi-device sync engine ----------
// Pulls the cloud state, merges item-by-item with the local state by
// updatedAt (newer wins; deletions propagate via tombstones), writes the
// merged result locally (only if changed), then pushes it back. The server
// also merges, so two devices editing at the same time never clobber.
let _syncing = false;
let _syncTimer = null;

function mergeTombstones(a, b) {
  const out = { ...(a || {}) };
  Object.keys(b || {}).forEach((c) => {
    out[c] = out[c] || {};
    Object.keys(b[c]).forEach((id) => {
      const t = Number(b[c][id]) || 0;
      if (!out[c][id] || t > out[c][id]) out[c][id] = t;
    });
  });
  return out;
}

// Does the merged state hold anything the cloud copy lacks?
function cloudIsBehind(merged, tombstones, cloud) {
  if (!cloud) return true;
  const rows = Object.keys(merged).some((c) => {
    const there = new Map((cloud[c] || []).map((x) => [x.id, tsOf(x)]));
    return merged[c].length !== there.size || merged[c].some((x) => there.get(x.id) !== tsOf(x));
  });
  return rows || Object.keys(tombstones || {}).some((c) =>
    Object.keys(tombstones[c]).some((id) => (Number(cloud._tombstones?.[c]?.[id]) || 0) < tombstones[c][id]));
}

function mergeStates(local, cloud, tombstones) {
  const result = {};
  COLLECTIONS.forEach((c) => {
    if (LOCAL_ONLY.has(c)) return;
    const tomb = tombstones[c] || {};
    const ex = local[c] || [];
    const inc = cloud[c] || [];
    const map = new Map();
    const exMap = new Map(ex.map((x) => [x.id, x]));
    const incMap = new Map(inc.map((x) => [x.id, x]));
    const ids = new Set([...exMap.keys(), ...incMap.keys()]);
    ids.forEach((id) => {
      const e = exMap.get(id);
      const i = incMap.get(id);
      let winner;
      if (!e) winner = i;
      else if (!i) winner = e;
      else winner = tsOf(i) > tsOf(e) ? i : e; // tie → keep local
      const t = tomb[id];
      if (t && tsOf(winner) <= t) return; // deleted
      if (winner && !winner.photo) {
        const other = winner === e ? i : e;
        if (other && other.photo) winner = { ...winner, photo: other.photo };
      }
      if (winner) map.set(id, winner);
    });
    result[c] = [...map.values()];
  });
  return result;
}

async function syncNow() {
  if (_syncing) return;
  if (!cloudEnabled()) return;
  const lic = JSON.parse(localStorage.getItem("dp_license") || "null");
  if (!lic || !lic.code || !cloudAllowed(lic)) return;
  _syncing = true;
  setSyncState("syncing");
  try {
    const { codesDb } = await import("./db.js");
    if (!codesDb.saveGym) return;
    const account = currentAccountId();
    const cloudRes = await codesDb.loadGym(lic.code);
    // The user signed in to another gym while we were waiting: this answer
    // belongs to the previous one.
    if (account !== currentAccountId() || lic.code !== JSON.parse(localStorage.getItem("dp_license") || "null")?.code) return;
    if (cloudRes && cloudRes.auth) {
      // G7: انتهت الجلسة — لا تقرأ السحابة كأنها فارغة ولا تدفع شيئاً.
      // دفع الكاش المحلي كاملاً فوق سحابة غير مقروءة كان سيطغى على أجهزة أخرى.
      setSyncState("auth");
      noteAuthFailure();
      return;
    }
    const cloud = cloudRes && cloudRes.data ? cloudRes.data : null;
    // Read local data only now, after the wait. From here to the write below
    // nothing awaits, so an edit made during the download cannot be overwritten.
    const local = cloudDump();
    let merged, mergedTomb;
    if (cloud) {
      mergedTomb = mergeTombstones(local._tombstones, cloud._tombstones);
      merged = mergeStates(local, cloud, mergedTomb);
    } else {
      merged = local;
      mergedTomb = local._tombstones;
    }
    _suppressCloud = true;
    COLLECTIONS.forEach((c) => {
      if (!(c in merged)) return;
      const cur = read(c);
      // Photos are never uploaded, so the merged rows lack them: put them back.
      const photos = c === "members" ? new Map(cur.filter((m) => "photo" in m).map((m) => [m.id, m.photo])) : null;
      const next = photos
        ? merged[c].map((m) => (!m.photo && photos.has(m.id) ? { ...m, photo: photos.get(m.id) } : m))
        : merged[c];
      if (cur.length !== next.length || JSON.stringify(cur) !== JSON.stringify(next)) write(c, next);
    });
    writeTomb(mergedTomb);
    _suppressCloud = false;
    const seq = _editSeq;
    // Nothing new here: do not upload the whole gym again every 20 seconds.
    if (!cloudIsBehind(merged, mergedTomb, cloud)) { markSaved(seq); return; }
    const push = {};
    COLLECTIONS.forEach((c) => { if (c in merged) push[c] = merged[c]; });
    push._tombstones = mergedTomb;
    // Same honesty rule as queueCloudSave: saveGym returns { ok:false } on
    // failure, and clearing dp_pending_sync without a confirmed push is
    // silent data loss. An auth failure suspends the loop (G4) + shows the banner.
    const res = await codesDb.saveGym(lic.code, { savedAt: Date.now(), data: push });
    if (!res.ok) {
      if (res.auth) { setSyncState("auth"); noteAuthFailure(); }
      else setSyncState("error");
      return;
    }
    markSaved(seq);
  } catch (e) {
    setSyncState("error");
    console.warn("[GymOS] sync failed:", e && e.message);
  } finally {
    _suppressCloud = false;
    _syncing = false;
    // A local edit may have been queued mid-flight or the state flapped from
    // "syncing" back during the await — re-notify so the badge is accurate.
    try { window.dispatchEvent(new CustomEvent("dp:syncstatus")); } catch {}
  }
}

let _onVis = null;
let _onFocus = null;
let _onOnline = null;

function startSync() {
  if (_syncTimer) return;
  if (!cloudEnabled()) return;
  const lic = JSON.parse(localStorage.getItem("dp_license") || "null");
  if (!lic || !lic.code || !cloudAllowed(lic)) return;
  syncNow();
  _syncTimer = setInterval(syncNow, 20000);
  _onVis = () => { if (document.visibilityState === "visible") syncNow(); };
  _onFocus = () => syncNow();
  // Network came back → push any pending changes immediately.
  _onOnline = () => syncNow();
  document.addEventListener("visibilitychange", _onVis);
  window.addEventListener("focus", _onFocus);
  window.addEventListener("online", _onOnline);
}

function stopSync() {
  if (_syncTimer) { clearInterval(_syncTimer); _syncTimer = null; }
  if (_onVis) { document.removeEventListener("visibilitychange", _onVis); _onVis = null; }
  if (_onFocus) { window.removeEventListener("focus", _onFocus); _onFocus = null; }
  if (_onOnline) { window.removeEventListener("online", _onOnline); _onOnline = null; }
}

function emit(col, list) {
  (listeners.get(col) || new Set()).forEach((cb) => cb(list));
}

// Demo seeding removed on purpose: a fresh install must arrive EMPTY.
// (The old fake roster confused real gym owners and could leak into their
// cloud on the first sync.)

export function uid(prefix = "id") {
  const uuid = typeof crypto !== "undefined" && crypto.randomUUID
    ? crypto.randomUUID().replace(/-/g, "").slice(0, 16)
    : Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  return `${prefix}_${uuid}`;
}

// ---------- Plans & prices (editable by the admin) ----------
const PLAN_PRICES_KEY = "dp_plan_prices";

// Pricing per marketing-strategy skill: charm endings (<$100 rule),
// middle-tier anchoring (Pro positioned as best value), entry "Half" tier
export const PLANS = [
  { key: "half", en: "Half", ar: "نص", defaultPrice: 9 },
  { key: "regular", en: "Regular", ar: "عادي", defaultPrice: 29 },
  { key: "pro", en: "Pro", ar: "اخترافي", defaultPrice: 49 },
];

export function planPrices() {
  const defaults = Object.fromEntries(PLANS.map((p) => [p.key, p.defaultPrice]));
  try {
    const saved = store.setting("prices") || JSON.parse(localStorage.getItem(PLAN_PRICES_KEY));
    if (saved && typeof saved === "object") return { ...defaults, ...saved };
  } catch {}
  return defaults;
}

export function savePlanPrices(prices) {
  if (!store.saveSetting("prices", prices)) return false;
  localStorage.setItem(PLAN_PRICES_KEY, JSON.stringify(prices));
  return true;
}

// Sort members newest-join-first (deterministic). The stored array order can
// be scrambled after a cloud merge or an import, so the roster+exports always
// present clients in a stable, meaningful order.
export function sortMembers(list = []) {
  return list
    .slice()
    .sort((a, b) => (b.joinDate || b.createdAt || 0) - (a.joinDate || a.createdAt || 0));
}

// ---------- Men / women sections (optional, `splitGender` setting) ----------
export const SECTIONS = { male: "شباب", female: "بنات" };
export const SECTION_KEY = "dp_section";
/** Does a row belong to the chosen section? "" = everyone, "none" = not sorted yet. */
export const inSection = (row, section) =>
  !section || (section === "none" ? !SECTIONS[row.gender] : row.gender === section);

// ---------- Lazy loader for SheetJS (xlsx) ----------
// vendor/xlsx.full.min.js is ~930 KB, so it is injected on the first export /
// import instead of being loaded (and parsed) on every page view. Mirrors the
// ensureChart() pattern used in app.js. Resolves immediately if already loaded.
let xlsxLoading = null;
function ensureXLSX() {
  if (typeof XLSX !== "undefined") return Promise.resolve();
  if (xlsxLoading) return xlsxLoading;
  xlsxLoading = new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "vendor/xlsx.full.min.js";
    s.onload = () =>
      typeof XLSX !== "undefined" ? resolve() : reject(new Error("SheetJS failed to initialise"));
    s.onerror = () => reject(new Error("Failed to load SheetJS (vendor/xlsx.full.min.js)"));
    document.head.appendChild(s);
  });
  // Allow a later retry if the first attempt failed (e.g. offline).
  xlsxLoading.catch(() => { xlsxLoading = null; });
  return xlsxLoading;
}

// One value per calendar day, oldest first; days with no visits count as 0.
function checkinSeries(rows, days, field = "count") {
  const start = new Date(); start.setHours(0, 0, 0, 0);
  const totals = new Map();
  rows.forEach((c) => {
    const d = new Date(Number(c.date) || 0); d.setHours(0, 0, 0, 0);
    totals.set(d.getTime(), (totals.get(d.getTime()) || 0) + (Number(c[field]) || 0));
  });
  return Array.from({ length: days }, (_, i) => {
    const d = new Date(start); d.setDate(start.getDate() - (days - 1 - i));
    return totals.get(d.getTime()) || 0;
  });
}

/* Restoring a row is a new edit. With its old timestamp it loses to the
   tombstone left when it was deleted, and the next sync erased the whole backup. */
function restoredRow(row, tombs) {
  return { ...row, updatedAt: Math.max(Date.now(), (Number(tombs?.[row.id]) || 0) + 1) };
}

/** Live membership status — not the stored field, which goes stale the moment a
 *  membership expires. A freeze stops the clock (its days are kept in
 *  remainingDays), so a frozen member never counts as expired. */
export function memberStatus(m) {
  if (m.status === "frozen") return "frozen";
  if (Date.now() > m.expiresAt) return "expired";
  return m.status === "trial" ? "trial" : "active";
}

/** When the paid time ends; for a frozen member, if it resumed right now. */
export function paidUntil(m) {
  return m.status === "frozen" && m.remainingDays != null
    ? Date.now() + Number(m.remainingDays) * 86400000 : m.expiresAt;
}

export const store = {
  sortMembers,
  all(col) {
    if (!COLLECTIONS.includes(col)) throw new Error(`Unknown collection: ${col}`);
    if (col === "audit_log") return readAudit();
    const key = memColKey(col);
    const raw = localStorage.getItem(key);
    if (raw !== null) return read(col);
    const seedFlag = localStorage.getItem(memSeededKey());
    // Migration: account يدخل أول مرة على جهاز فيه داتا قديمة (داتا ما قبل
    // الحسابات) → نستورد نسخة إلى نطاقه حتى لا تضيع بيانات المالك السابق.
    // الهجرة مرة واحدة فقط على الجهاز — فلا تتسرب الداتا القديمة لحسابات أخرى.
    if (seedFlag !== "1") {
      const uid = currentAccountId();
      if (uid && localStorage.getItem("dp_legacy_migrated") !== "1") {
        // نستورد كل المجموعات في نفَس واحدة: الكود القديم رفع علامة
        // "dp_legacy_migrated" بعد أول مجموعة، فكان members يستورد لكن
        // devices/ledger/trainers لا تُستورد أبداً. النسخ الأصلية تبقى في
        // مكانها، والبيانات الموجودة في نطاق الحساب لا تُستبدل أبداً.
        let imported = false;
        for (const c of [...COLLECTIONS, "tombstones"]) {
          if (c === "audit_log") continue; // mixed accounts — readAudit() filters it
          const legacyRaw = localStorage.getItem(PREFIX + c);
          const targetKey = c === "tombstones" ? memTombKey() : memColKey(c);
          if (legacyRaw === null || localStorage.getItem(targetKey) !== null) continue;
          try {
            JSON.parse(legacyRaw); // تحقق من السلامة قبل المساس بالنطاق
            localStorage.setItem(targetKey, legacyRaw);
            imported = true;
          } catch { /* سطر قديم تالف — تخطَّه */ }
        }
        if (imported) localStorage.setItem("dp_legacy_migrated", "1");
        if (localStorage.getItem(key) !== null) return read(col);
      }
    }
    // لا تعيد زرع تلقائياً بعد مسح المستخدم — ارجع فارغاً، الزرع فقط عند أول تثبيت
    if (seedFlag === "1") return [];
    // No demo seeding: a brand-new install must be EMPTY. The old fake roster
    // (Alex Mercer, Sarah Connor…) confused real gym owners and could leak into
    // their cloud on first sync. Legacy pre-account data still migrates above.
    localStorage.setItem(memColKey(col), "[]");
    if (COLLECTIONS.every((c) => c === "audit_log" || localStorage.getItem(memColKey(c)) !== null)) localStorage.setItem(memSeededKey(), "1");
    return [];
  },

  // اعتماد نطاق تجربة جهازية إلى حساب كود فعلي عند التبديل على نفس الجهاز:
  // نسخ صفوف التجربة إلى نطاق الكود — بدون حذف الأصل، وبدون لمس صفوف موجودة
  // أصلاً في نطاق الهدف (التجربة ملك للجهاز، الكود ملك للحساب).
  adoptNamespace(fromId, toId) {
    const clean = (v) => String(v || "").replace(/[^A-Za-z0-9_-]/g, "");
    const from = clean(fromId), to = clean(toId);
    if (!from || !to || from === to) return 0;
    let copied = 0;
    for (const c of [...COLLECTIONS, "tombstones"]) {
      const srcKey = `${PREFIX}${from}_${c}`;
      const dstKey = `${PREFIX}${to}_${c}`;
      const raw = localStorage.getItem(srcKey);
      if (raw === null || localStorage.getItem(dstKey) !== null) continue;
      try {
        JSON.parse(raw);
        localStorage.setItem(dstKey, raw);
        copied++;
      } catch { /* سطر تالف — تخطَّه */ }
    }
    return copied;
  },

  /* Older versions let a code sign in without writing a session, so its rows
     went to the shared dp_<collection> keys and the next gym on the device saw
     and uploaded them. Give such a device its session and move the visible rows
     into the code's own namespace: newest version of each row wins, nothing is
     removed. Must run before the first read of the app. */
  ensureCodeSession() {
    let lic = null;
    try { lic = JSON.parse(localStorage.getItem("dp_license") || "null"); } catch { /* corrupt licence */ }
    if (!lic?.code || readSession()) return false;
    const bare = Object.fromEntries(COLLECTIONS.map((c) => [c, read(c)])); // no session yet → shared keys
    const bareTomb = readTomb();
    const bareAudit = parseList(localStorage.getItem(LEGACY_AUDIT_KEY)) || [];
    if (!writeSession(codeSessionFromRecord(lic))) return false;

    const tomb = mergeTombstones(readTomb(), bareTomb);
    const mine = Object.fromEntries(COLLECTIONS.map((c) => [c, read(c)]));
    const merged = mergeStates(mine, bare, tomb);
    const byId = (a, b) => [...new Map([...b, ...a].map((x) => [x.id, x])).values()];
    merged.checkins = byId(mine.checkins, bare.checkins);
    merged.notifications = byId(mine.notifications, bare.notifications);
    merged.audit_log = byId(mine.audit_log, bareAudit.filter((l) => l?.userId === "unknown"))
      .sort((a, b) => b.ts - a.ts);
    COLLECTIONS.forEach((c) => localStorage.setItem(memColKey(c), JSON.stringify(merged[c])));
    writeTomb(tomb);
    localStorage.setItem(memSeededKey(), "1");
    localStorage.setItem("dp_legacy_migrated", "1"); // the shared rows are claimed
    return true;
  },

  subscribe(col, cb) {
    if (!listeners.has(col)) listeners.set(col, new Set());
    listeners.get(col).add(cb);
    return () => listeners.get(col).delete(cb);
  },

  /** A gym-wide option, the same on every device. Undefined until someone sets it. */
  setting(id) {
    return this.get("settings", id)?.value;
  },
  saveSetting(id, value) {
    return this.get("settings", id) ? this.update("settings", id, { value }) : this.insert("settings", { id, value });
  },

  /** The section this device is working in: "male", "female" or "" (everyone).
   *  The split itself is the gym's setting; the section stays on the device, so
   *  the phone at the women's desk keeps showing the women. */
  section() {
    const s = this.setting("splitGender") === true ? localStorage.getItem(SECTION_KEY) : "";
    return SECTIONS[s] ? s : "";
  },
  /** Which section a money row belongs to: its member's or trainer's, and when
   *  there is none (or they were deleted) the one it was recorded in. */
  ledgerSections() {
    const of = new Map([...this.all("trainers"), ...this.all("members")].map((x) => [x.id, x.gender || ""]));
    return (l) => {
      const s = of.get(l.memberId || l.trainerId) || l.gender;
      return SECTIONS[s] ? s : "";
    };
  },
  /** A collection as the current section sees it. Rows of the whole gym (rent, a
   *  trainer for both) appear only with `shared`, so no sum counts them twice. */
  here(col, { section = this.section(), shared = false } = {}) {
    const rows = this.all(col);
    if (!section) return rows;
    const of = col === "ledger" ? this.ledgerSections() : (r) => (SECTIONS[r.gender] ? r.gender : "");
    return rows.filter((r) => { const s = of(r); return s === section || (shared && !s); });
  },

  insert(col, data, { autoLedger = true, method } = {}) {
    if (!requireWrite(`add ${col}`)) return null;
    const item = { id: uid(col[0]), createdAt: Date.now(), updatedAt: Date.now(), ...data };
    if (["ledger", "devices", "bills"].includes(col) && !("gender" in data) && this.setting("splitGender") === true) {
      item.gender = data.memberId || data.trainerId ? this.ledgerSections()(data) : this.section();
    }
    const list = this.all(col);
    list.unshift(item);
    write(col, list);

    auditLog("create", col, item.id, { after: item });

    // Auto ledger entry when a paying member joins
    if (autoLedger && col === "members" && Number(data.paidAmount) > 0) {
      this.insert("ledger", {
        type: "revenue",
        amount: Number(data.paidAmount),
        description: `Membership: ${data.name}`,
        category: "subscriptions",
        memberId: item.id,
        ...(data.trainerId ? { trainerId: data.trainerId } : {}),
        ...(method ? { method } : {}),
        date: Date.now(),
      });
    }
    return item;
  },

  // Counts one visit: on the member and in today's row of the check-ins chart.
  recordCheckin(memberId) {
    if (!requireWrite("check-in")) return null;
    const member = this.get("members", memberId);
    if (!member) return null;
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const list = this.all("checkins");
    const row = list.find((c) => { const d = new Date(Number(c.date) || 0); d.setHours(0, 0, 0, 0); return d.getTime() === today.getTime(); });
    const own = SECTIONS[member.gender] ? { [member.gender]: (Number(row?.[member.gender]) || 0) + 1 } : {};
    if (row) Object.assign(row, own, { count: (Number(row.count) || 0) + 1, updatedAt: Date.now() });
    else list.push({ id: uid("c"), date: Date.now(), count: 1, ...own, createdAt: Date.now(), updatedAt: Date.now() });
    write("checkins", list);
    return this.update("members", memberId, { checkins: (Number(member.checkins) || 0) + 1, lastCheckinAt: Date.now() });
  },

  update(col, id, patch) {
    if (!requireWrite(`edit ${col}`)) return null;
    const list = this.all(col);
    const i = list.findIndex((x) => x.id === id);
    if (i === -1) throw new Error("Item not found");
    const before = { ...list[i] };
    const changedFields = Object.keys(patch).filter(k => patch[k] !== before[k]);
    list[i] = { ...list[i], ...patch, updatedAt: Date.now() };
    write(col, list);
    auditLog("update", col, id, { before, after: list[i], fields: changedFields });
    return list[i];
  },

  remove(col, id) {
    if (!requireWrite(`delete ${col}`)) return false;
    const list = this.all(col);
    const item = list.find((x) => x.id === id);
    const filtered = list.filter((x) => x.id !== id);
    // Their payments stay, and stay in their section.
    if (["members", "trainers"].includes(col) && SECTIONS[item?.gender]) {
      const mine = (l) => (l.memberId || l.trainerId) === id && l.gender !== item.gender;
      const ledger = this.all("ledger");
      if (ledger.some(mine)) write("ledger", ledger.map((l) => (mine(l) ? { ...l, gender: item.gender, updatedAt: Date.now() } : l)));
    }
    const t = readTomb();
    t[col] = t[col] || {};
    t[col][id] = Date.now();
    writeTomb(t);
    write(col, filtered);
    if (item) auditLog("delete", col, id, { before: item });
    return true;
  },

  get(col, id) {
    return this.all(col).find((x) => x.id === id) || null;
  },

  resetAll() {
    // يمسح بيانات الحساب الحالي فقط — لا يمس أحداً آخر على نفس الجهاز.
    // Every removed item is tombstoned so the wipe propagates to the CLOUD
    // copy (the sync engine unions local+cloud; without tombstones the next
    // pull would resurrect everything the user just deleted).
    const now = Date.now();
    const tomb = readTomb();
    COLLECTIONS.forEach((c) => {
      if (c === "audit_log" || c === "settings") return; // the record of who did what, and the gym's options, survive a reset
      (read(c) || []).forEach((item) => {
        if (item && item.id) { tomb[c] = tomb[c] || {}; tomb[c][item.id] = now; }
      });
      localStorage.removeItem(memColKey(c));
    });
    writeTomb(tomb);
    // لا تعد زرع بيانات وهمية بعد المسح — اتركها فارغة للعميل النهائي
    localStorage.setItem(memSeededKey(), "1");
    // Push the emptied state to the cloud immediately (sync is stopped by the
    // caller, so this is the only chance before the page reloads).
    queueCloudSave();
  },

  exportAll() {
    const dump = {};
    COLLECTIONS.forEach((c) => { dump[c] = this.all(c); });
    return { app: "digital-pulse", version: 1, exportedAt: new Date().toISOString(), data: dump };
  },

  importAll(dump) {
    if (!requireWrite("import a backup")) return false;
    if (!dump || typeof dump.data !== "object" || !dump.data) throw new Error("Invalid backup file");
    const entries = Object.entries(dump.data).filter(([col, list]) => COLLECTIONS.includes(col) && Array.isArray(list));
    if (!entries.length) throw new Error("Invalid backup file");
    const tomb = readTomb();
    entries.forEach(([col, list]) => {
      if (col === "audit_log") {
        const known = new Set(readAudit().map((l) => l.id));
        writeAudit([...readAudit(), ...list.filter((l) => l?.id && !known.has(l.id))].sort((a, b) => b.ts - a.ts).slice(0, AUDIT_MAX));
        return;
      }
      write(col, list.filter((x) => x && typeof x === "object").map((x) => restoredRow(x, tomb[col])));
    });
    return true;
  },

  // ---------- Excel / CSV Export & Import ----------
  // Uses SheetJS (xlsx) loaded lazily from vendor/xlsx.full.min.js

  /** Export all collections to XLSX (multi-sheet workbook) */
  async exportToXLSX() {
    await ensureXLSX();
    if (typeof XLSX === 'undefined') throw new Error('SheetJS not loaded');
    const wb = XLSX.utils.book_new();
    TABLES.forEach((c) => {
      const data = this.all(c);
      if (data.length === 0) {
        // Still create sheet with headers
        const ws = XLSX.utils.aoa_to_sheet([[]]);
        XLSX.utils.book_append_sheet(wb, ws, c);
        return;
      }
      const headers = [...new Set(data.flatMap(Object.keys))]; // rows do not all hold the same fields
      const rows = data.map((row) => headers.map((h) => row[h]));
      const ws = XLSX.utils.aoa_to_sheet([headers, ...rows]);
      // Set column widths
      const cols = headers.map(() => ({ wch: 20 }));
      ws['!cols'] = cols;
      XLSX.utils.book_append_sheet(wb, ws, c);
    });
    const wbout = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
    return new Blob([wbout], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  },

  /** Export all collections to CSV (single file, collections separated by blank row) */
  exportToCSV() {
    let csv = '';
    TABLES.forEach((c) => {
      const data = this.all(c);
      csv += `=== ${c.toUpperCase()} ===\n`;
      if (data.length === 0) {
        csv += '\n';
        return;
      }
      const headers = [...new Set(data.flatMap(Object.keys))]; // rows do not all hold the same fields
      csv += headers.join(',') + '\n';
      data.forEach((row) => {
        csv += headers.map((h) => {
          const v = row[h];
          if (v === null || v === undefined) return '';
          const s = String(v);
          return s.includes(',') || s.includes('"') || s.includes('\n') ? '"' + s.replace(/"/g, '""') + '"' : s;
        }).join(',') + '\n';
      });
      csv += '\n';
    });
    return new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  },

  /** Import from XLSX or CSV file — returns { added, updated, errors } */
  async importFromFile(file, options = {}) {
    if (!requireWrite("import from file")) return { added: 0, updated: 0, errors: ['Write access denied'] };
    const { dryRun = false, skipDuplicates = true, keyField = 'id' } = options;

    // SheetJS parses both XLSX and CSV here, so make sure it is loaded first.
    await ensureXLSX();
    if (typeof XLSX === 'undefined') throw new Error('SheetJS not loaded');

    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = async (e) => {
        try {
          const data = new Uint8Array(e.target.result);
          let workbook;
          const name = file.name.toLowerCase();
          if (name.endsWith('.xlsx') || name.endsWith('.xls')) {
            workbook = XLSX.read(data, { type: 'array' });
          } else if (name.endsWith('.csv')) {
            const text = new TextDecoder('utf-8').decode(data);
            workbook = XLSX.read(text, { type: 'string' });
          } else {
            reject(new Error('Unsupported file format. Use .xlsx, .xls, or .csv'));
            return;
          }

          const results = { added: 0, updated: 0, errors: [] };

          for (const sheetName of workbook.SheetNames) {
            const col = sheetName.toLowerCase();
            if (col === "audit_log") continue; // a history, not data to edit back in
            if (!COLLECTIONS.includes(col)) {
              results.errors.push(`Sheet "${sheetName}" is not a recognized collection (${COLLECTIONS.join(', ')})`);
              continue;
            }
            const ws = workbook.Sheets[sheetName];
            const rows = XLSX.utils.sheet_to_json(ws, { defval: '' });
            if (!rows.length) continue;

            const existing = this.all(col);
            const existingMap = new Map(existing.map((r) => [r[keyField], r]));

            for (const row of rows) {
              const key = row[keyField];
              if (!key) {
                results.errors.push(`Row missing ${keyField} in ${col}: ${JSON.stringify(row).slice(0, 80)}`);
                continue;
              }
              const exists = existingMap.has(key);
              if (exists && skipDuplicates) {
                // Optionally update
                if (!dryRun) {
                  this.update(col, key, row);
                  results.updated++;
                }
              } else if (!exists) {
                if (!dryRun) {
                  // Money rows have their own sheet: no automatic ledger entry here.
                  this.insert(col, restoredRow(row, readTomb()[col]), { autoLedger: false });
                  results.added++;
                }
              } else {
                results.errors.push(`Duplicate ${keyField} "${key}" in ${col} (use skipDuplicates to update)`);
              }
            }
          }
          resolve(results);
        } catch (err) {
          reject(err);
        }
      };
      reader.onerror = () => reject(new Error('Failed to read file'));
      reader.readAsArrayBuffer(file);
    });
  },

  startSync,
  stopSync,
  syncNow,
  syncStatus,
  syncStatusDetailed,
  auditLog: auditLog,
  getAuditLog: getAuditLog,

  // ---------- Derived stats ----------
  /** One section's numbers, or everyone's. Check-ins are counted per section only
   *  since the split learned to; older days have just the gym's total. */
  stats(section = "") {
    const members = this.here("members", { section });
    const devices = this.here("devices", { section, shared: true });
    const ledger = this.here("ledger", { section });
    const checkins = this.all("checkins");

    const startOfToday = new Date(); startOfToday.setHours(0, 0, 0, 0);
    const monthStart = new Date(); monthStart.setDate(1); monthStart.setHours(0, 0, 0, 0);
    const lastMonthStart = new Date(monthStart); lastMonthStart.setMonth(monthStart.getMonth() - 1);

    const revenueBetween = (from, to) =>
      ledger.filter((l) => l.type === "revenue" && l.date >= from && l.date < to)
            .reduce((s, l) => s + Number(l.amount || 0), 0);

    const thisMonthRev = revenueBetween(monthStart.getTime(), Infinity);
    const lastMonthRev = revenueBetween(lastMonthStart.getTime(), monthStart.getTime());
    const growth = lastMonthRev > 0 ? ((thisMonthRev - lastMonthRev) / lastMonthRev) * 100 : (thisMonthRev > 0 ? 100 : 0);

     return {
       activeMembers: members.filter((m) => memberStatus(m) === "active").length,
       endedToday: members.filter((m) => memberStatus(m) === "expired" && m.expiresAt >= startOfToday.getTime()).length,
       totalExpired: members.filter((m) => memberStatus(m) === "expired").length,
       maintAlerts: devices.filter((d) => d.maintenanceStatus !== "completed").length,
       revenueThisMonth: thisMonthRev,
      revenueGrowthPct: Math.round(growth * 10) / 10,
      totalRevenue: ledger.filter((l) => l.type === "revenue").reduce((s, l) => s + Number(l.amount || 0), 0),
      totalExpenses: ledger.filter((l) => l.type === "expense").reduce((s, l) => s + Number(l.amount || 0), 0),
      checkins7: checkinSeries(checkins, 7, section || "count"),
      checkins30: checkinSeries(checkins, 30, section || "count"),
    };
  },
};