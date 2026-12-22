// ============================================================
// Access — subscription gate: full / read-only / locked
//
// Replaces the old behaviour where an expired trial simply
// painted one red line of text on the login form and left the
// user with nowhere to go. Now an expired licence keeps the gym's
// data fully readable (and exportable) and offers a clear way in.
//
// SCOPE / HONESTY NOTE
// This is a UX + revenue guard, NOT a security boundary. Everything
// here lives in localStorage, which the user can edit by hand. The
// real enforcement is server-side: the codes table carries the real
// `expiresAt`, the Edge Function refuses to extend a licence past it,
// and RLS stops direct table access. So: fail OPEN on ambiguity —
// never lock a paying customer out over missing metadata — and let
// the server be the authority that actually matters.
// ============================================================

import { appConfig } from "./config.js";
import { accountSession, isTrialSessionId, readSession, writeSession } from "./session.js";

const LICENSE_KEY = "dp_license";
const SESSION_KEY = "dp_current_user";

export const DAY = 86400000;

export const FULL = "full";         // everything works
export const READONLY = "readonly"; // expired — read + export, no writes
export const LOCKED = "locked";     // not opened by the admin yet

/* ---------------------------------------------------------------
   Pure logic — no DOM, no storage. Directly unit-tested.
   --------------------------------------------------------------- */
export function computeAccess(input = {}, now = Date.now()) {
  const lic = input.lic || null;
  const user = input.user || null;

  // 0) An admin suspension beats every licence on the device.
  if (lic?.suspended || user?.suspended) {
    const base = { code: String(lic?.code || ""), tier: String(lic?.tier || "standard"), owner: String(lic?.owner || ""), expiresAt: Number(lic?.expiresAt) || 0, isTrial: false, isLifetime: false };
    return { ...base, state: READONLY, reason: "suspended", daysLeft: 0 };
  }

  // 1) A licence record is authoritative — it knows the real expiry instant.
  //    Except a trial this device once gave itself: only the admin opens an
  //    account, so that one keeps the data readable and nothing more.
  if (lic && isTrialSessionId(lic.code)) {
    const own = isTrialSessionId(user?.id) ? null : computeAccess({ user }, now);
    if (own?.state === FULL) return own;
    return { state: READONLY, reason: "trial_expired", daysLeft: 0, code: String(lic.code), tier: "trial", owner: String(lic.owner || ""), expiresAt: 0, isTrial: true, isLifetime: false };
  }

  if (lic) {
    const exp = Number(lic.expiresAt);
    const base = {
      code: String(lic.code || ""),
      tier: String(lic.tier || "standard"),
      owner: String(lic.owner || ""),
      expiresAt: exp,
      isTrial: String(lic.tier || "") === "trial",
      isLifetime: exp === 0,
    };
    // 0 is the sentinel for a lifetime licence
    if (exp === 0) return { ...base, state: FULL, reason: "lifetime", daysLeft: Infinity };
    if (Number.isFinite(exp) && exp > now) {
      return { ...base, state: FULL, reason: "active", daysLeft: daysBetween(exp, now) };
    }
    return { ...base, state: READONLY, reason: "license_expired", daysLeft: 0 };
  }

  // 2) No licence record. Email signups (js/signup.js) never write one,
  //    they only keep a session — so fall back to that.
  if (user && (user.subscription === "active" || user.subscription === "trial")) {
    const subEnd = Number(user.subEnd);
    const isTrial = user.subscription === "trial";
    const base = {
      code: String(user.email || "").split("@")[0].toUpperCase(),
      tier: isTrial ? "trial" : "standard",
      owner: String(user.name || user.email || ""),
      expiresAt: subEnd,
      isTrial,
      isLifetime: false,
    };
    // No usable expiry in the session → we cannot prove they're still covered,
    // so do NOT grant write access. Fail to read-only instead of failing open:
    // this branch used to give FULL forever, which is how phones kept entering
    // the app without any account. Read-only keeps their data visible/exportable
    // while they re-login (metadata refreshes) or activate a code. The server
    // remains the real authority on expiry.
    if (!Number.isFinite(subEnd) || subEnd <= 0) {
      return { ...base, state: READONLY, reason: "no_expiry_metadata", daysLeft: 0 };
    }
    if (subEnd > now) return { ...base, state: FULL, reason: isTrial ? "trial_active" : "active", daysLeft: daysBetween(subEnd, now) };
    return { ...base, state: READONLY, reason: isTrial ? "trial_expired" : "subscription_expired", daysLeft: 0 };
  }

  // 3) Nothing at all.
  return {
    state: LOCKED,
    reason: "no_license",
    code: "",
    tier: "standard",
    owner: "",
    expiresAt: 0,
    isTrial: false,
    isLifetime: false,
    daysLeft: 0,
  };
}

export function daysBetween(expiresAt, now = Date.now()) {
  if (expiresAt === 0) return Infinity;
  return Math.max(0, Math.floor((expiresAt - now) / DAY));
}

export function canWrite(access) {
  return !!access && access.state === FULL;
}

/* ---------------------------------------------------------------
   Storage bridge
   --------------------------------------------------------------- */
function readJSON(key) {
  try { return JSON.parse(localStorage.getItem(key) || "null"); }
  catch { return null; }
}

export function readInputs() {
  return { lic: readJSON(LICENSE_KEY), user: readJSON(SESSION_KEY) };
}

let _cache = null;
export function getAccess(force = false) {
  if (force || !_cache) _cache = computeAccess(readInputs());
  return _cache;
}
export function invalidate() { _cache = null; }

/* ---------------------------------------------------------------
   Write guard — installed into the store's mutation choke points.
   Returns false and opens the gate when the write is not allowed.
   --------------------------------------------------------------- */
let onBlocked = null;
/** The default handler always shows the gate. Without this, a refused write
    would be a silent no-op — the user taps "add member" and nothing happens
    with no explanation, which reads as a broken app rather than a paywall. */
export function setBlockedHandler(fn) { onBlocked = fn; }

export function requireWrite(what = "") {
  const a = getAccess();
  if (canWrite(a)) return true;
  if (onBlocked) onBlocked(a, what);
  else showGate(a);
  return false;
}

/* ---------------------------------------------------------------
   UI — Modal activation gate over the app (not a separate page)
   --------------------------------------------------------------- */
const BRAND = "#CCFF00";
const INK = "#c4c9ac";

/** A WhatsApp chat with the admin that already says who is asking. */
export function contactLink(text = "مرحباً، أريد تفعيل حسابي في Digital Pulse") {
  const { lic, user } = readInputs();
  const who = user?.email || lic?.code || "";
  return `https://wa.me/${appConfig.supportWhatsApp}?text=${encodeURIComponent(who ? `${text} (${who})` : text)}`;
}

const HTML = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => HTML[c]);

function fmtDate(ts) {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return "";
  try {
    return new Date(ts).toLocaleDateString(undefined, { year: "numeric", month: "numeric", day: "numeric" });
  } catch { return ""; }
}

function gateContent(a) {
  const isLocked = a.state === LOCKED;
  // Suspended ≠ expired (contract §1): an admin suspension gets its own title
  // and message. No state offers a code box or a trial: the admin opens accounts.
  const isSuspended = a.reason === "suspended";
  const when = fmtDate(a.expiresAt);
  const title = isSuspended ? "Account suspended" : isLocked ? "Account not activated" : a.isTrial ? "Free trial ended" : "Subscription ended";
  const titleAr = isSuspended ? "الحساب موقوف إدارياً" : isLocked ? "الحساب غير مفعّل" : a.isTrial ? "انتهت الفترة المجانية" : "انتهى الاشتراك";
  const icon = isSuspended ? "⛔" : isLocked ? "🔒" : "⏳";
  const message = isSuspended
    ? "This account was suspended by the administrator. Your data is safe — you can still view, search and export everything — but changes are paused until the suspension is lifted."
    : isLocked
    ? "Contact us and we will open your account. There is no code to enter."
    : "Contact us to renew. Your data is safe: you can still view, search and export everything.";
  const messageAr = isSuspended
    ? "تم إيقاف هذا الحساب من قِبل الإدارة. بياناتك محفوظة — ما زال بإمكانك عرض أعضائك والبحث وتصدير كل شيء — لكن التعديلات متوقفة حتى يُرفع الإيقاف."
    : isLocked
    ? "تواصل معنا وبنفتحلك الحساب من عندنا. ما في كود تدخله."
    : "تواصل معنا للتجديد. بياناتك محفوظة، ولا يزال بإمكانك عرض وبحث وتصدير كل شيء.";

  return `
    <div style="text-align:center;margin-bottom:20px">
      <div style="font-size:52px;line-height:1;margin-bottom:12px">${icon}</div>
      <h1 style="margin:0;font-size:21px;font-weight:800;letter-spacing:-.02em">${esc(title)}</h1>
      <p style="margin:6px 0 0;font-size:19px;font-weight:700;color:#c4c9ac" dir="rtl">${esc(titleAr)}</p>
      ${when ? `<p style="margin:10px 0 0;font-size:12px;color:#6b6f5a">${esc(when)}</p>` : ""}
    </div>
    <p style="font-size:13.5px;line-height:1.7;color:${INK};text-align:center;margin:0 0 18px">
      ${esc(message)}
      <br /><span dir="rtl" style="color:#8b8f78">${esc(messageAr)}</span>
    </p>
    ${!isLocked && !isSuspended ? `
    <div style="background:#14150f;border:1px solid #2a2c1e;border-radius:12px;padding:14px;margin-bottom:20px">
      <div style="font-size:11px;text-transform:uppercase;letter-spacing:.14em;color:#6b6f5a;margin-bottom:9px">Still available</div>
      <div style="font-size:12.5px;color:${INK};line-height:1.9">
        ✓ View members & history<br />✓ Search and reports<br />✓ Export a backup
      </div>
      <div style="font-size:11px;text-transform:uppercase;letter-spacing:.14em;color:#6b6f5a;margin:11px 0 9px">Paused</div>
      <div style="font-size:12.5px;color:#7a7e68;line-height:1.9">
        ✕ Adding or editing members<br />✕ Payments and check-ins
      </div>
    </div>` : ""}
    <a id="gateContact" href="${esc(contactLink())}" target="_blank" rel="noopener" style="display:block;text-align:center;background:${BRAND};color:#000;font-weight:800;padding:15px;border-radius:12px;text-decoration:none;font-size:15px">
      💬 تواصل مع الإدارة على واتساب
      <span style="display:block;font-size:11.5px;font-weight:600;opacity:.75">Contact us on WhatsApp</span>
    </a>
    <a href="tel:${esc(appConfig.supportPhone.replace(/\s/g, ""))}" dir="ltr" style="display:block;text-align:center;margin-top:12px;color:${INK};font-size:13.5px;text-decoration:none">📞 ${esc(appConfig.supportPhone)}</a>
    <button type="button" id="gateRecheckBtn" style="display:block;width:100%;margin-top:14px;min-height:48px;background:transparent;color:${BRAND};font-weight:700;border-radius:12px;border:1px solid #4a5a10;font-size:13.5px;cursor:pointer">
      فعّلتوا حسابي؟ تحقّق الآن / Check again
    </button>
    <p id="gateMsg" role="status" style="text-align:center;font-size:12.5px;color:#ffb9a0;margin:10px 0 0;min-height:1.4em"></p>
    <a href="login.html?reason=login_required" style="display:block;text-align:center;font-size:12.5px;color:${INK};text-decoration:underline">عندي حساب ثاني — تسجيل الدخول / Sign in</a>
    ${!isLocked ? `<button type="button" id="gateReadOnlyBtn" style="display:block;width:100%;margin-top:14px;min-height:48px;background:transparent;color:${INK};font-weight:700;border-radius:12px;border:1px solid #333527;font-size:13.5px;cursor:pointer">
      متابعة للعرض فقط / Continue read-only
    </button>` : ""}`;
}

// Modal shell with semi-transparent backdrop
function shell(inner) {
  return `<div id="dpGate" style="position:fixed;inset:0;z-index:100000;display:flex;justify-content:center;padding:20px;background:rgba(0,0,0,.85);backdrop-filter:blur(8px);color:#fff;font-family:Inter,Tajawal,system-ui,sans-serif;overflow-y:auto">
  <div style="width:100%;max-width:440px;margin:auto;background:#000;border:1px solid #444933;border-radius:16px;padding:28px 24px;box-shadow:0 24px 60px rgba(0,0,0,.9);position:relative;overflow:hidden">
    <div style="position:absolute;top:0;left:0;width:4px;height:100%;background:${BRAND}"></div>
    ${inner}
  </div>
</div>`;
}

export function hideGate() {
  document.getElementById("dpGate")?.remove();
  document.body.style.overflow = "";
}

export function showGate(access = getAccess()) {
  if (access.state === FULL) { hideGate(); return; }
  if (document.getElementById("dpGate")) return;
  
  document.body.style.overflow = "hidden";
  document.body.insertAdjacentHTML("beforeend", shell(gateContent(access)));
  
  document.getElementById("gateReadOnlyBtn")?.addEventListener("click", hideGate);

  const btn = document.getElementById("gateRecheckBtn");
  btn.addEventListener("click", async () => {
    const msg = document.getElementById("gateMsg");
    btn.disabled = true;
    msg.textContent = "جاري التحقق… / Checking…";
    const verdict = await fetchServerVerdict();
    if (canWrite(getAccess(true))) { window.location.reload(); return; }
    btn.disabled = false;
    msg.textContent = {
      NETWORK: "لا يوجد اتصال — افحص الإنترنت / No connection",
      NO_IDENTITY: "سجّل الدخول أولاً حتى نعرف حسابك / Sign in first",
      SUSPENDED: "الحساب ما زال موقوفاً / Still suspended",
    }[verdict] || "الحساب لسه مش مفعّل — تواصل مع الإدارة / Not activated yet";
  });
}

export function isGateOpen() {
  return !!document.getElementById("dpGate");
}

/* Read-only strip along the bottom of the app, so the state is
   visible before the user discovers a dead button.
   A SUSPENDED account is a different state with a different message
   (contract §1) — it gets its own banner pinned to the TOP of the app
   in an amber/red tone; the bottom strip says "trial ended", which is
   the wrong message for an admin suspension. */
const BANNER_ID = "dpAccessBar";
const SUSPENDED_BANNER_ID = "dpSuspendedBar";

function removeBannerStrip() {
  document.getElementById(BANNER_ID)?.remove();
  document.body.style.paddingBottom = "";
  document.body.classList.remove("dp-readonly");
}

export function showBanner(access = getAccess()) {
  if (access.state !== READONLY) { removeBannerStrip(); hideSuspendedBanner(); return; }
  if (access.reason === "suspended") { removeBannerStrip(); showSuspendedBanner(); return; }
  hideSuspendedBanner();
  if (document.getElementById(BANNER_ID)) return;
  const el = document.createElement("div");
  el.id = BANNER_ID;
  el.setAttribute("role", "status");
  el.style.cssText = "position:fixed;left:0;right:0;bottom:var(--dp-banner-bottom,0);z-index:99990;background:#1a1408;border-top:1px solid #4a3d12;padding:11px 14px;display:flex;align-items:center;gap:12px;justify-content:center;flex-wrap:wrap;font-family:Inter,Tajawal,system-ui,sans-serif;box-shadow:0 -8px 24px rgba(0,0,0,.5)";
  el.innerHTML = `<span style="font-size:12.5px;color:#e8d9a0">⏳ ${access.isTrial ? "Free trial" : "Subscription"} ended — read only &nbsp;<span dir="rtl" style="color:#a99a6b">${access.isTrial ? "انتهت الفترة المجانية" : "انتهى الاشتراك"} — عرض فقط</span></span>
    <a href="${esc(contactLink())}" target="_blank" rel="noopener" style="background:${BRAND};color:#000;font-weight:800;font-size:12px;padding:8px 16px;border-radius:9px;text-decoration:none;white-space:nowrap">تواصل معنا / Contact us</a>`;
  document.body.appendChild(el);
  document.body.classList.add("dp-readonly");
  document.body.style.paddingBottom = "64px";
}

/* The suspended banner — bilingual, Arabic first (RTL), unmistakable. */
function showSuspendedBanner() {
  if (document.getElementById(SUSPENDED_BANNER_ID)) return;
  const el = document.createElement("div");
  el.id = SUSPENDED_BANNER_ID;
  el.setAttribute("role", "alert");
  el.style.cssText = "position:fixed;left:0;right:0;top:0;z-index:99990;background:#20100a;border-bottom:1px solid #6b2a12;padding:11px 14px;display:flex;align-items:center;gap:12px;justify-content:center;flex-wrap:wrap;font-family:Inter,Tajawal,system-ui,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.5)";
  el.innerHTML = `<span style="font-size:13px;font-weight:700;color:#ffb9a0" dir="rtl">⛔ الحساب موقوف إدارياً — تواصل مع الإدارة</span>
    <span style="font-size:12px;color:#d9a08c">Account suspended — contact your administrator</span>`;
  document.body.appendChild(el);
}

export function hideSuspendedBanner() {
  document.getElementById(SUSPENDED_BANNER_ID)?.remove();
}

export function hideBanner() {
  removeBannerStrip();
  hideSuspendedBanner();
}

/* ---------------------------------------------------------------
   Reconnect re-check (owner-flagged flaw #8)
   ---------------------------------------------------------------
   The gate recomputes from localStorage, but a suspension or expiry
   that happened server-side never reaches an idle device: the server
   only ever ANSWERS, it never pushes. So the moment the browser fires
   'online' we (1) ask the same endpoints the app-start flow uses for
   a fresh verdict, and (2) re-render the gate/banner so a suspension
   or early expiry applies as soon as the device reconnects — not
   only on the next reload.

   • live email session → POST /api/auth/mine  (findLinkedCode, the
     exact call linkCloudIdentity() uses at app start)
   • code-only device  → POST /api/auth/refresh (the remintJwt()
     endpoint; called directly because remintJwt swallows the error
     code and we must distinguish SUSPENDED from a dead network)

   A SUSPENDED verdict is written onto the local licence (computeAccess
   reads lic.suspended) so the state flips on THIS session. A healthy
   verdict refreshes expiresAt from the server record and lifts a stale
   suspension mark — admin reactivation propagates too. Anything else
   (offline, 429, NOT_FOUND, transport error) stays silent: the fail-
   OPEN rule wins, the server remains the authority on every write. */

const RECONNECT_THROTTLE_MS = 10_000; // flaky links fire 'online' repeatedly
let _lastReconnectCheck = 0;
let _recheckInFlight = false;

const UA_SLICE = () => String((typeof navigator !== "undefined" && navigator.userAgent) || "").slice(0, 40);

// supabase-js can wait forever on its own lock after a sign-out.
const within8s = (p) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error("timeout")), 8000))]);

function applyVerdict(error, record) {
  if (error && error !== "SUSPENDED") return; // REVOKED / NOT_FOUND / network — never guess
  const suspended = error === "SUSPENDED";
  const lic = readJSON(LICENSE_KEY);
  const user = readSession();
  if (user && !!user.suspended !== suspended) writeSession({ ...user, suspended });
  if (!lic) return;
  const patch = {};
  if (!!lic.suspended !== suspended) patch.suspended = suspended;
  if (record && record.code === lic.code) {
    // null + 0 days is a lifetime licence; null + days is one that has not
    // started, which must not be read as the lifetime sentinel.
    const exp = record.expiresAt == null ? (Number(record.days) > 0 ? NaN : 0) : Number(record.expiresAt);
    if (Number.isFinite(exp) && exp !== Number(lic.expiresAt)) Object.assign(patch, { expiresAt: exp, tier: record.tier || lic.tier });
  }
  if (!Object.keys(patch).length) return;
  try { localStorage.setItem(LICENSE_KEY, JSON.stringify({ ...lic, ...patch })); } catch { /* private mode */ }
}

/* Ask the server what this account may do now. Returns "OK" or the reason it
   could not say so. Never throws and never locks anyone out on a dead network. */
async function fetchServerVerdict() {
  if (!navigator.onLine) return "NETWORK";
  const lic = readJSON(LICENSE_KEY);
  try {
    const { getDeviceId } = await import("./license.js");
    const deviceId = getDeviceId();

    // 1) Email/Google account — but only the one this device is working as: a
    //    leftover session must not replace the gym opened with code + password.
    const { supabase } = await import("./supabase-client.js").catch(() => ({}));
    const { data } = (supabase && await within8s(supabase.auth.getSession())) || {};
    const token = data?.session?.access_token;
    if (token && readSession()?.id === data.session.user?.id) {
      const { findLinkedCode, setJwt } = await import("./db.js");
      try {
        const res = await findLinkedCode(token, deviceId, UA_SLICE());
        if (res.record.code !== lic?.code) {
          const { installCodeLicence } = await import("./cloud-link.js");
          installCodeLicence(res.record);
          setJwt(res.token);
        }
        applyVerdict(null, res.record);
        return "OK";
      } catch (e) {
        applyVerdict(e?.code || "FAILED", null);
        if (e?.code !== "NO_CODE") return e?.code || "FAILED";
        // Opened by the admin without a licence code: the plan is on the account.
        const { data: fresh } = await within8s(supabase.auth.getUser());
        if (fresh?.user) writeSession(accountSession(fresh.user));
        return "NO_CODE";
      }
    }

    // 2) Code-only device — /api/auth/refresh answers only for a device
    //    already registered to the code, so a stolen code alone learns nothing.
    if (!lic?.code || isTrialSessionId(lic.code)) return "NO_IDENTITY";
    const headers = { "Content-Type": "application/json" };
    if (appConfig.supabaseAnonKey) headers.apikey = appConfig.supabaseAnonKey;
    const res = await fetch(`${appConfig.apiUrl}/api/auth/refresh`, {
      method: "POST", headers,
      body: JSON.stringify({ code: lic.code, deviceId }),
      signal: AbortSignal.timeout(8000),
    });
    const body = await res.json().catch(() => ({}));
    const error = res.ok ? null : body.error || "FAILED";
    applyVerdict(error, body.record || null);
    return error || "OK";
  } catch {
    return "NETWORK";
  }
}

async function onReconnect() {
  const now = Date.now();
  if (now - _lastReconnectCheck < RECONNECT_THROTTLE_MS) return; // no double-refresh
  _lastReconnectCheck = now;
  if (_recheckInFlight) return;
  _recheckInFlight = true;
  try {
    await fetchServerVerdict();
  } finally {
    _recheckInFlight = false;
  }
  const cur = getAccess(true);
  showBanner(cur);
  enforceSyncSuspension(cur.reason === "suspended");
  if (cur.state !== FULL) showGate(cur);
  else hideGate();
}

/* Suspended accounts must not keep the cloud-sync loop retrying in the
   background — every attempt just hits the server's SUSPENDED gate and
   the badge flaps "login expired" with nothing actionable. The retry
   loop itself lives in store.js (startSync/stopSync + the 20s interval),
   which is OUTSIDE this file's ownership — so we drive it through the
   store's public API from here and flag it in the contract report.
   startSync() is idempotent and re-checks entitlements, so restarting
   after the suspension lifts is safe. */
let _syncStoppedByUs = false;
async function enforceSyncSuspension(suspended) {
  try {
    const { store } = await import("./store.js");
    if (suspended) {
      store.stopSync();
      _syncStoppedByUs = true;
    } else if (_syncStoppedByUs) {
      _syncStoppedByUs = false;
      store.startSync();
    }
  } catch { /* store unavailable (pure-Node tests / offline shell) — never break the gate */ }
}

/* ---------------------------------------------------------------
   Boot wiring
   --------------------------------------------------------------- */
export function install({ blockOnLocked = true } = {}) {
  invalidate();
  const a = getAccess();
  setBlockedHandler((acc) => showGate(acc));
  showBanner(a);
  enforceSyncSuspension(a.reason === "suspended");

  // Reconnect re-check (flaw #8): suspension/expiry must apply as soon as
  // the device regains network — a tablet left offline all day must not
  // keep running on a stale FULL state until the next reload.
  window.addEventListener("online", onReconnect);

  if (blockOnLocked && a.state === LOCKED) showGate(a);
  // What the admin changed since the last visit applies now, not at the next sign-in.
  if (navigator.onLine) onReconnect();

  // Re-check periodically: a licence can lapse while the app sits open
  // on a tablet all day, and the UI must not silently keep writing.
  setInterval(() => {
    const cur = getAccess(true);
    showBanner(cur);
    enforceSyncSuspension(cur.reason === "suspended");
    if (cur.state !== FULL) showGate(cur);
    else { hideGate(); hideBanner(); }
  }, 60_000);

  // Another tab signed in → pick it up without a reload.
  window.addEventListener("storage", (e) => {
    if (e.key === LICENSE_KEY || e.key === SESSION_KEY) {
      const cur = getAccess(true);
      enforceSyncSuspension(cur.reason === "suspended");
      if (canWrite(cur)) { hideGate(); hideBanner(); }
      else showGate(cur);
    }
  });

  return a;
}