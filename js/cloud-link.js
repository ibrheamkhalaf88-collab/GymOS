// ============================================================
// Cloud link — bind an email/Google session to its server code
//
// Gym cloud data is keyed by an activation code (see /api/gym). Email auth
// users never entered a code, so without this step NOTHING they saved ever
// reached the cloud — and a second device they signed into looked empty.
// After Supabase auth succeeds we ask the server for the code bound to the
// user id, install it as the device licence, and turn
// cloud sync on. Never throws: a network failure must not break sign-in.
// ============================================================

import { findLinkedCode, setJwt } from "./db.js";
import { license, deviceName, getDeviceId } from "./license.js";
import { codeSessionFromRecord, isTrialSessionId, readSession, writeCodeSession, writeSession } from "./session.js";
import { store } from "./store.js";

/* The one place that installs a code's licence on this device — used by code
   login, activation and renewal alike. The session decides which local
   namespace is read and pushed, so it must always end up belonging to the
   licence: leaving it unset (or on another gym) mixed two gyms' data.

   login: the visitor proved who they are with code + password, so another
   account's leftover session gives way to theirs (its rows stay on the device).
   Activation keeps the signed-in account: the server binds the code to it. */
export function installCodeLicence(record, { login = false } = {}) {
  store.ensureCodeSession(); // settle rows of an older session-less licence first
  const prev = readSession();
  license.save(record);
  localStorage.setItem("dp_license_mode", "online");
  localStorage.setItem("dp_cloud", record.data_enabled !== false ? "1" : "0");

  const owner = String(record.owner || "").toLowerCase();
  const ownedByPrev = !!prev?.id && !!owner &&
    (owner === String(prev.email || "").toLowerCase() || owner === `user:${prev.id}`.toLowerCase());
  const session = login && !ownedByPrev
    ? writeSession(codeSessionFromRecord(record) || {})
    : writeCodeSession(record);
  if (session && isTrialSessionId(prev?.id)) store.adoptNamespace(prev.id, session.id);
  return session;
}

export async function linkCloudIdentity(supabase) {
  try {
    if (!supabase) return false;
    const SESSION_TIMEOUT_MS = 8000;
    const { data: { session } } = await Promise.race([
      supabase.auth.getSession(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Session check timed out')), SESSION_TIMEOUT_MS))
    ]);
    const token = session?.access_token;
    if (!token) return false;
    const deviceId = getDeviceId();
    const curCode = license.get()?.code || "";
    let res;
    try {
      res = await Promise.race([
        findLinkedCode(token, deviceId, deviceName()),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Find linked code timed out')), 10000))
      ]);
    } catch (e) {
      if (e?.code !== "NO_CODE") throw e; // 429/500/network → try again next sign-in
      // No code linked to this account: keep whatever licence the device has.
      // Without one the access gate offers activation.
      return !!curCode;
    }
    if (!res?.record?.code || !res?.token) return false;
    // Signing into a DIFFERENT account on a device that already has a licence:
    // always adopt the account's own code, otherwise the device keeps pulling
    // the previous account's gym (the "logged in again and it's empty" bug).
    if (curCode && curCode === res.record.code) return true;
    license.save(res.record);
    setJwt(res.token);
    localStorage.setItem("dp_license_mode", "online");
    const L = license.get();
    localStorage.setItem("dp_cloud", L && L.data_enabled !== false ? "1" : "0");
    return true;
  } catch (e) {
    console.warn("[cloud-link] skipped:", e?.message || e);
    return false;
  }
}
