// ============================================================
// GymOS API client — activation codes, code login and the gym's cloud copy
// (Supabase edge function `gymos-api`, JWT per code). The admin panel has its
// own client in admin-panel.js.
// ============================================================

import { appConfig } from "./config.js";
import { sanitizeCode, validatePassword } from "./validate.js";
import { getDeviceId } from "./license.js";

const API = () => String(appConfig.apiUrl || "").replace(/\/+$/, "");

/* ---------------- Client JWT storage ----------------
   Persisted in localStorage, not sessionStorage. The gym's members, phones and
   ledger already live in localStorage in plaintext, so keeping the token there
   does not change the threat model — but sessionStorage did: closing the tab
   dropped the token while dp_cloud stayed "1", so every later sync quietly
   failed with 401 and the customer's local edits were never backed up again. */
const JWT_KEY = "dp_jwt";
const jwtExpiryKey = () => `${JWT_KEY}_exp`;

export function getJwt() {
  try {
    const t = localStorage.getItem(JWT_KEY) || sessionStorage.getItem(JWT_KEY) || "";
    if (!t) return "";
    const exp = Number(localStorage.getItem(jwtExpiryKey()) || 0);
    // Client-side pre-check only; the server remains the authority.
    if (exp && Date.now() >= exp) { clearJwt(); return ""; }
    return t;
  } catch { return ""; }
}

export function setJwt(token) {
  try {
    if (token) {
      localStorage.setItem(JWT_KEY, token);
      sessionStorage.setItem(JWT_KEY, token);
      // jsonwebtoken exp is in seconds; mirror it locally so an expired token is
      // never sent (and the UI can prompt for a fresh login instead).
      const exp = Number(String(token).split(".")[1] ? (JSON.parse(atob(String(token).split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).exp || 0) : 0) * 1000;
      if (exp) localStorage.setItem(jwtExpiryKey(), String(exp));
    } else {
      // clearJwt-style wipe: an empty-string token used to LINGER as dp_jwt=""
      // and dp_jwt_exp stayed stale, confusing the next getJwt() read.
      localStorage.removeItem(JWT_KEY);
      sessionStorage.removeItem(JWT_KEY);
      localStorage.removeItem(jwtExpiryKey());
    }
  } catch { /* private mode */ }
}

export function clearJwt() {
  try {
    localStorage.removeItem(JWT_KEY);
    localStorage.removeItem(jwtExpiryKey());
    sessionStorage.removeItem(JWT_KEY);
  } catch { /* ignore */ }
}

async function api(path, { method = "GET", body, auth = false, bearer = "", timeoutMs = 15000 } = {}) {
  const headers = { "Content-Type": "application/json" };
  if (appConfig.supabaseAnonKey) headers["apikey"] = appConfig.supabaseAnonKey;
  if (auth) headers.Authorization = `Bearer ${getJwt()}`;
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  let res;
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    try {
      res = await fetch(`${API()}${path}`, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timeoutId);
    }
  } catch (e) {
    if (e.name === 'AbortError') {
      throw Object.assign(new Error("Request timed out / انتهت المهلة"), { code: "TIMEOUT" });
    }
    // Transport failure (offline, DNS, blocked). Give it a code so callers
    // stop mislabeling it as e.g. NOT_FOUND ("code not found" was shown to
    // users who were simply offline).
    throw Object.assign(new Error("NETWORK"), { code: "NETWORK" });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || "REQUEST_FAILED"), { code: data.error, status: res.status, secs: data.secs });
  return data;
}

/* ---------------- Email ↔ code cloud link ----------------
   Email/password (and Google) accounts authenticate with Supabase, but every
   gym's cloud data is keyed by an activation code. These calls let such a
   session discover the server code bound to its user id — without
   this, signing in on a second device showed an empty gym forever. */
async function bearerApi(path, accessToken, body) {
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` };
  if (appConfig.supabaseAnonKey) headers["apikey"] = appConfig.supabaseAnonKey;
  let res;
  try {
    // Hard ceiling: the cloud-link step must never hang a sign-in — if the
    // functions host is unreachable the login still completes offline-first.
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 8000);
    try {
      res = await fetch(`${API()}${path}`, { method: "POST", headers, body: JSON.stringify(body || {}), signal: ctrl.signal });
    } finally { clearTimeout(t); }
  } catch {
    throw Object.assign(new Error("NETWORK"), { code: "NETWORK" });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || "REQUEST_FAILED"), { code: data.error, status: res.status });
  return data;
}

/** Find the server code already linked to this Supabase session's user id. */
export function findLinkedCode(accessToken, deviceId, deviceName) {
  return bearerApi("/api/auth/mine", accessToken, { deviceId, deviceName });
}

/* ---------------- JWT re-mint (expired / lost / rotated token) ----------------
   A 401 mid-sync used to loop forever: the token was dead but nothing ever
   re-minted it. Recovery paths, in order:
     1. A live Supabase email session → POST /api/auth/mine (same device).
     2. Code-only device → POST /api/auth/refresh — the server re-mints ONLY
        for a deviceId already registered to the code (never widens access).
   Returns the fresh token, or null when both paths fail (caller surfaces an
   auth failure instead of retrying the doomed request). */
const isAuthErr = (e) => e?.status === 401 || e?.code === "UNAUTHORIZED";

/** Decode a JWT payload and return its `code` claim (or null when unreadable). */
function jwtPayloadCode(token) {
  try {
    const parts = String(token || "").split(".");
    const b64 = parts[1] ? parts[1].replace(/-/g, "+").replace(/_/g, "/") : "";
    return JSON.parse(atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4)))?.code || null;
  } catch { return null; }
}

export async function remintJwt(code) {
  clearJwt();
  const deviceId = localStorage.getItem("dp_device_id") || "";
  try {
    const { supabase } = await import("./supabase-client.js");
    if (supabase) {
      const { data: { session } } = await supabase.auth.getSession();
      if (session?.access_token) {
        const res = await findLinkedCode(session.access_token, deviceId, navigator.userAgent.slice(0, 40));
        if (res?.record?.code && res?.token) { setJwt(res.token); return res.token; }
      }
    }
  } catch { /* no email session — fall through to the code-only path */ }
  if (!code || !deviceId) return null;
  try {
    const r = await api("/api/auth/refresh", { method: "POST", body: { code, deviceId } });
    if (r?.token) { setJwt(r.token); return r.token; }
  } catch { /* device not registered / code revoked / rate-limited */ }
  return null;
}

/* ---------------- Activation identity ----------------
   The server never activates a code anonymously: it wants the Supabase email
   session or the JWT of the code already on this device. Returns "" when the
   visitor has neither, so callers can ask for a login instead of sending a
   request that is certain to 401 (and counts toward the IP lockout). */
async function activationBearer() {
  try {
    const { supabase } = await import("./supabase-client.js");
    const { data } = (await supabase?.auth.getSession()) || {};
    if (data?.session?.access_token) return data.session.access_token;
  } catch { /* no email session — try the code token */ }
  const jwt = getJwt();
  if (jwt) return jwt;
  let code = "";
  try { code = JSON.parse(localStorage.getItem("dp_license") || "null")?.code || ""; } catch { /* corrupt licence */ }
  return code ? (await remintJwt(code)) || "" : "";
}

// The activate route has its own error vocabulary; the screens share one.
const ACTIVATE_ERRORS = {
  CODE_NOT_FOUND: "NOT_FOUND",
  CODE_REVOKED: "REVOKED",
  CODE_ALREADY_USED: "ALREADY_USED",
  UNAUTHORIZED: "LOGIN_REQUIRED",
};

/* ---------------- Shared helpers ---------------- */
export function normalizeCode(raw) {
  const clean = String(raw || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  return clean.length === 6 ? `${clean.slice(0, 3)}-${clean.slice(3)}` : null;
}

/* ---------------- Public API ---------------- */
export const codesDb = {
  async activate(code, deviceInfo) {
    const id = sanitizeCode(code);
    if (!id) return { ok: false, error: "INVALID_FORMAT" };
    try {
      const bearer = await activationBearer();
      if (!bearer) return { ok: false, error: "LOGIN_REQUIRED" };
      const r = await api("/api/auth/activate", {
        method: "POST",
        bearer,
        body: { code: id, deviceId: deviceInfo?.deviceId || getDeviceId(), deviceName: deviceInfo?.deviceName || "Web App" },
      });
      setJwt(r.token);
      sessionStorage.setItem("dp_code", r.record.code);
      return { ok: true, record: r.record, alreadyUsed: !!r.idempotent };
    } catch (err) {
      return { ok: false, error: ACTIVATE_ERRORS[err.code] || err.code || "FAILED", secs: err.secs };
    }
  },

  async verifyClientLogin(code, password) {
    const id = sanitizeCode(code);
    if (!id) return { ok: false, error: "INVALID_FORMAT" };
    // No strength check here: temporary passwords from the admin panel may hold
    // no digit, and rejecting them locally locked their owners out.
    if (!password) return { ok: false, error: "WRONG_PASSWORD" };
    try {
      const r = await api("/api/auth/login", {
        method: "POST",
        body: { code: id, password, deviceId: localStorage.getItem("dp_device_id") || "" },
      });
      setJwt(r.token);
      sessionStorage.setItem("dp_code", r.record.code);
      return { ok: true, record: r.record, expired: !!r.expired };
    } catch (err) {
      return { ok: false, error: err.code || "FAILED", secs: err.secs };
    }
  },

  async setClientPassword(code, password) {
    const id = sanitizeCode(code);
    if (!id || !validatePassword(password)) throw new Error("Weak password / كلمة السر ضعيفة");
    // auth:true is essential — the server reads the code from the JWT that
    // activate() just stored. It answers { ok: true } with no token, so the
    // stored one must be left alone.
    await api("/api/auth/set-password", { method: "POST", auth: true, body: { code: id, password } });
    sessionStorage.setItem("dp_code", id);
    return true;
  },

  async changeClientPassword(code, currentPw, newPw) {
    if (!sanitizeCode(code) || !validatePassword(newPw)) return { ok: false, error: "WEAK_PASSWORD" };
    try {
      await api("/api/auth/change-password", { method: "POST", auth: true, body: { current: currentPw, next: newPw } });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.code || "FAILED" };
    }
  },

  /** The personal link token of one trainer (see trainer.html). */
  async trainerLink(trainerId) {
    try {
      const r = await api("/api/trainer/link", { method: "POST", auth: true, body: { trainerId } });
      return { ok: true, token: r.token };
    } catch (err) {
      return { ok: false, error: err.code || "FAILED" };
    }
  },

  async loadGym(code) {
    try {
      const g = await api("/api/gym", { auth: true });
      return g && g.data ? g : null;
    } catch (err) {
      // A dead JWT must NEVER read as "cloud empty" — that made syncNow push
      // the whole local dump over whatever was really there. Distinguish:
      // network/other errors keep the old null, auth errors re-mint once and
      // then surface { auth: true } so the caller can abort the sync.
      if (!isAuthErr(err)) return null;
      if (!(await remintJwt(code))) return { auth: true };
      try {
        const g = await api("/api/gym", { auth: true });
        return g && g.data ? g : null;
      } catch (e2) { return isAuthErr(e2) ? { auth: true } : null; }
    }
  },

  async saveGym(code, data) {
    // The server keys this write by the JWT's code and ignores the body's code.
    // If the stored token belongs to a DIFFERENT code (stale licence after a
    // switch), the push would silently land in the old account's cloud row.
    // Read through the expiry-aware getJwt() — the raw dp_jwt read here used
    // to happily decode an EXPIRED token and skip the refresh entirely.
    let jwtCode = jwtPayloadCode(getJwt());
    if (jwtCode && code && jwtCode !== code) {
      console.warn("[GymOS] saveGym: JWT code mismatch, attempting to refresh...");
      if (!(await remintJwt(code))) {
        console.warn("[GymOS] saveGym blocked: could not re-mint a token");
        return { ok: false, auth: true };
      }
      jwtCode = jwtPayloadCode(getJwt());
      if (jwtCode && code && jwtCode !== code) {
        console.warn("[GymOS] saveGym blocked: token belongs to a different code");
        return { ok: false, auth: true };
      }
    }
    try {
      await api("/api/gym", { method: "PUT", auth: true, body: data });
      return { ok: true, auth: false };
    } catch (err) {
      if (!isAuthErr(err)) return { ok: false, auth: false };
      // Dead JWT (expired/lost/rotated) → the endless silent 401 loop fix:
      // clear + re-mint ONCE, retry the PUT exactly once, then surface an
      // auth-specific failure ({ ok:false, auth:true }) instead of a bare false.
      if (!(await remintJwt(code))) return { ok: false, auth: true };
      try {
        await api("/api/gym", { method: "PUT", auth: true, body: data });
        return { ok: true, auth: false };
      } catch (e2) {
        return { ok: false, auth: isAuthErr(e2) };
      }
    }
  },
};
