// ============================================================
// Digital Pulse — main SPA logic (pixel-faithful to Stitch designs)
// Screens: dashboard / roster / hardware / ledger / reports / profile
// ============================================================

import { bySection,
  AUTO_CATEGORIES, CATEGORIES, METHODS, categoryName, changePct, debtors, monthSummary, monthlyHistory,
  salaryOwed, totals, trainerStats, unpaidBills,
  PERIODS, fridgeAccount, periodBounds, statement,
} from "./finance.js";
import { store, uid, PLANS, planPrices, savePlanPrices, memberStatus as effStatus, paidUntil, SECTIONS, SECTION_KEY, inSection } from "./store.js";
import { clearJwt, getJwt } from "./db.js";
import { license } from "./license.js";
import { i18n, currentLang } from "./i18n.js";
import { showToast, openModal, confirmDialog, fmt, initials, escapeHtml } from "./ui.js";
import { sanitizeName, sanitizeAmount, sanitizePhone, validatePassword, csvCell } from "./validate.js";
import { appConfig } from "./config.js";
import { contactLink, install as installAccess, requireWrite } from "./access.js";
import { isTrialSessionId } from "./session.js";
import { isNativeApp } from "./native-oauth.js";
import { isNewer, pickApkAsset, normalizeTag } from "./version.js";
import "./sync-status-ui.js";

// Before anything reads the store: a licence without a session must not use the
// data keys shared by every gym on this device.
store.ensureCodeSession();

// store.js raises this when the browser refuses a write because storage is full.
window.addEventListener("dp:storagefull", () => {
  showToast("الذاكرة ممتلئة — صدّر نسخة احتياطية فوراً / Storage full — export a backup now", "err", 6000);
});

// Build-time injected commit SHA (set by CI/CD or local build)
const COMMIT_SHA = (typeof __COMMIT_SHA__ !== "undefined" ? __COMMIT_SHA__ : "local-dev");

const $ = (sel, root = document) => root.querySelector(sel);
const screen = document.getElementById("screen");
let currentTab = "dashboard";
let charts = [];

// ---------- In-app update (native APK only) — download & install in-app ----------
// Checked on start and whenever the app comes back to the front (one GitHub API
// call per 6h at most), and on demand from the profile screen. A new version is
// downloaded in the background and installed when the user leaves the app; where
// Android insists on a confirmation, a dismissible bar offers it instead. The pure comparison helpers live in js/version.js and
// the native installer in android/.../AutoUpdaterPlugin.java.
const UPDATE_CHECK_KEY = "dp_last_version_check";
const UPDATE_CHECK_INTERVAL = 6 * 3600 * 1000;
const RELEASES_API = "https://api.github.com/repos/ibrheamkhalaf88-collab/GymOS/releases/latest";
const RELEASES_PAGE = "https://github.com/ibrheamkhalaf88-collab/GymOS/releases/latest";

enforceUpdateIfNeeded().catch(() => {});
watchForUpdates();

// The version actually installed on the device. Capacitor's App plugin knows it
// for real; appConfig.appVersion is only the version this bundle was built for.
async function installedVersion() {
  const app = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.App;
  try {
    const info = await app.getInfo();
    if (info && info.version) return String(info.version);
  } catch { /* web build, or plugin unavailable */ }
  return appConfig.appVersion;
}

async function fetchLatestRelease(timeoutMs = 3000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(RELEASES_API, {
      headers: { Accept: "application/vnd.github+json" },
      signal: ctrl.signal,
      cache: "no-store",
    });
    if (!res.ok) return null;
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

// manual=true is the profile button: it reports the outcome either way.
async function enforceUpdateIfNeeded(manual = false) {
  if (!isNativeApp()) {
    if (manual) showToast("التحديث داخل التطبيق متاح بنسخة الأندرويد فقط");
    return;
  }
  if (!navigator.onLine) {
    if (manual) showToast("ما في إنترنت", "err");
    return;
  }

  const lastCheck = Number(localStorage.getItem(UPDATE_CHECK_KEY) || 0);
  if (!manual && Date.now() - lastCheck < UPDATE_CHECK_INTERVAL) return;

  let release;
  try {
    release = await fetchLatestRelease();
  } catch {
    if (manual) showToast("ما قدرنا نتواصل مع سيرفر التحديثات", "err");
    return;
  }
  if (!release) {
    if (manual) showToast("ما قدرنا نجيب معلومات آخر إصدار", "err");
    return;
  }

  const current = await installedVersion();
  const latest = normalizeTag(release.tag_name);
  const apk = pickApkAsset(release);
  // A release exists a few minutes before its APK is attached: look again soon.
  if (apk || !isNewer(latest, current)) localStorage.setItem(UPDATE_CHECK_KEY, String(Date.now()));

  if (!latest || !isNewer(latest, current)) {
    if (manual) showToast(`أنت على آخر إصدار (v${current})`);
    return;
  }

  if (manual) { await autoDownloadAndInstall(apk || RELEASES_PAGE); return; }
  const updater = updaterPlugin();
  if (!apk || !updater) return;
  offerUpdate(await updater.prepareUpdate({ url: apk, version: latest }));
}

function watchForUpdates() {
  const updater = isNativeApp() ? updaterPlugin() : null;
  if (!updater) return;
  updater.preparedUpdate().then(offerUpdate).catch(() => {});
  updater.addListener("installResult", (d) => {
    if (d && d.status === "needsUser") updater.preparedUpdate().then(offerUpdate).catch(() => {});
  });
  // Opening the photo or file picker also hides the page; the app must not be
  // replaced while the user is choosing a file or filling in a form.
  let pickingFile = false;
  document.addEventListener("click", (e) => { pickingFile = !!e.target.closest?.('input[type="file"]'); }, true);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") { enforceUpdateIfNeeded().catch(() => {}); return; }
    if (!pickingFile && !document.querySelector(".modal-backdrop, #dp-update-overlay")) updater.installSilently().catch(() => {});
  });
}

// `ready` is { version, silent }: silent ones install themselves.
function offerUpdate(ready) {
  if (!ready || !ready.version || ready.silent || document.getElementById("dp-update-bar-offer")) return;
  const el = document.createElement("div");
  el.id = "dp-update-bar-offer";
  el.dir = "rtl";
  el.style.cssText = "position:fixed;inset-inline:12px;bottom:calc(96px + env(safe-area-inset-bottom));z-index:60;display:flex;align-items:center;gap:10px;padding:12px 14px;border-radius:14px;background:#171717;border:1px solid #ccff00;color:#fff;font-size:14px";
  el.innerHTML = `<span style="flex:1">تحديث جديد جاهز (${escapeHtml(ready.version)})</span>
    <button data-go style="padding:8px 16px;border-radius:10px;background:#ccff00;color:#000;font-weight:800">تثبيت</button>
    <button data-later style="padding:8px;color:#bdbdbd">لاحقاً</button>`;
  el.querySelector("[data-later]").onclick = () => el.remove();
  el.querySelector("[data-go]").onclick = async () => {
    const updater = updaterPlugin();
    try {
      if (await mayInstall(updater)) { await updater.installUpdate(); el.remove(); }
      else showToast("فعّل «السماح من هذا المصدر» ثم اضغط تثبيت", "err");
    } catch (e) {
      console.error("[AutoUpdater] install failed:", e);
      showToast("ما تثبّت التحديث، حاول مرة ثانية", "err");
    }
  };
  document.body.appendChild(el);
}

async function mayInstall(updater) {
  const perm = await updater.checkInstallPermission().catch(() => ({ canInstall: true }));
  if (!perm || perm.canInstall !== false) return true;
  await updater.openInstallSettings().catch(() => {});
  const again = await updater.checkInstallPermission().catch(() => ({ canInstall: false }));
  return !!again && again.canInstall !== false;
}

function updaterPlugin() {
  const plugins = (window.Capacitor && window.Capacitor.Plugins) || {};
  return plugins.AutoUpdater || null;
}

async function autoDownloadAndInstall(apkUrl) {
  const updater = updaterPlugin();
  if (!updater) {
    // Older build, or the native plugin is not registered: let the browser
    // handle the download instead of pretending we can install it.
    showUpdateOverlay(apkUrl);
    return;
  }

  try {
    if (!(await mayInstall(updater))) {
      showToast("فعّل «السماح من هذا المصدر» ثم أعد المحاولة", "err");
      return;
    }

    showDownloadingOverlay();
    await updater.addListener("downloadProgress", (d) => updateDownloadProgress(d)).catch(() => {});
    await updater.addListener("installResult", (d) => {
      if (d && d.status === "failed") showUpdateOverlay(apkUrl);
    }).catch(() => {});

    // Resolves once the installer has taken over (or a dialog is pending).
    await updater.downloadAndInstall({ url: apkUrl });
  } catch (e) {
    console.error("[AutoUpdater] Failed:", e);
    showUpdateOverlay(apkUrl);
  }
}

function updateOverlayShell(title, body) {
  const el = document.createElement("div");
  el.id = "dp-update-overlay";
  el.style.cssText = "position:fixed;inset:0;z-index:9999;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:24px;background:#000;color:#fff;text-align:center;padding:32px;font-family:sans-serif";
  el.innerHTML =
    '<div style="font-size:64px;color:#ccff00">⬇</div>' +
    '<h1 style="font-size:24px;margin:0;font-weight:800">' + title + '</h1>' +
    '<p id="dp-update-body" style="color:#bdbdbd;max-width:320px;margin:0;line-height:1.6;direction:rtl">' + body + '</p>' +
    '<div style="width:min(280px,80vw);height:6px;border-radius:999px;background:#222;overflow:hidden">' +
    '<div id="dp-update-bar" style="height:100%;width:0%;background:#ccff00;transition:width .2s"></div>' +
    '</div>' +
    '<p id="dp-update-pct" style="font-size:12px;color:#888;margin:0" dir="ltr">0%</p>';
  document.body.appendChild(el);
  return el;
}

function showDownloadingOverlay(title, body) {
  if (document.getElementById("dp-update-overlay")) return;
  updateOverlayShell(
    title || "جاري تحميل التحديث...",
    body || "يتم تحميل وتثبيت الإصدار الجديد داخل التطبيق. لا تسكّر التطبيق."
  );
}

function updateDownloadProgress(d) {
  const pct = d && typeof d.percent === "number" ? d.percent : null;
  const bar = document.getElementById("dp-update-bar");
  const label = document.getElementById("dp-update-pct");
  if (bar && pct !== null) bar.style.width = pct + "%";
  if (label) {
    const mb = d && d.bytes ? Math.round((d.bytes / 1048576) * 10) / 10 : 0;
    label.textContent = pct === null ? mb + " MB" : pct + "% (" + mb + " MB)";
  }
}

function sanitizeUrl(url) {
  if (!url) return "#";
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") return url;
  } catch {}
  return "#";
}

function showUpdateOverlay(apkUrl) {
  const safeUrl = sanitizeUrl(apkUrl);
  document.getElementById("dp-update-overlay")?.remove();
  const el = document.createElement("div");
  el.id = "dp-update-overlay";
  el.innerHTML = '<div style="position:fixed;inset:0;z-index:9999;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:24px;background:#000;color:#fff;text-align:center;padding:32px;font-family:sans-serif">' +
    '<div style="font-size:72px;color:#ccff00">⬇</div>' +
    '<h1 style="font-size:24px;margin:0;font-weight:800">تحديث جديد</h1>' +
    '<p style="color:#bdbdbd;max-width:300px;margin:0;line-height:1.6;direction:rtl">يتوفر إصدار أحدث من التطبيق. نزّله من هنا، وبياناتك تبقى كما هي.</p>' +
    '<a href="' + safeUrl + '" target="_blank" rel="noopener" style="margin-top:8px;padding:14px 28px;border-radius:14px;background:#ccff00;color:#000;font-weight:800;text-decoration:none">تحديث الآن</a>' +
    '<button style="padding:10px 24px;color:#bdbdbd">لاحقاً / Later</button>' +
    '</div>';
  // The gym keeps working on the old version: an update screen must never lock it out.
  el.querySelector("button").onclick = () => el.remove();
  document.body.appendChild(el);
}

// ---------- Guards ----------
// Supabase session, used for the cloud-sync entitlement. App access itself is
// gated separately by installAccess() in access.js: an expired trial or a
// missing licence drops to read-only instead of blocking the gym outright.
import { supabase } from "./supabase-client.js";

// Start multi-device sync when the license allows it.
// A Supabase session is NOT required: most gyms activate with a code and never
// sign in with an email, and this check used to sit inside the
// `if (session && session.user)` branch — so their periodic sync never started
// and a second device only ever saw the one-shot snapshot taken at activation.
// Supabase session initialization - runs with timeout, never blocks UI
(async function initAuth() {
  const TIMEOUT_MS = 8000;
  
  try {
    let session = null;
    if (supabase) {
      try {
        const { data: { session: s } } = await Promise.race([
          supabase.auth.getSession(),
          new Promise((_, reject) => setTimeout(() => reject(new Error('getSession timeout')), TIMEOUT_MS))
        ]);
        session = s;
      } catch (e) {
        console.warn('[initAuth] getSession timed out or failed:', e?.message || e);
      }
    }
    
    if (session && session.user) {
      localStorage.setItem('dp_user_email', session.user.email || '');
      const meta = session.user.user_metadata || {};
      if (meta.gym_name && !localStorage.getItem('dp_gym_name')) {
        localStorage.setItem('dp_gym_name', meta.gym_name);
      }
      if (!license.get() || isTrialSessionId(license.get().code)) {
        try { const { linkCloudIdentity } = await import("./cloud-link.js"); await linkCloudIdentity(supabase); } catch {}
      }
    } else {
      const demoUser = localStorage.getItem('dp_current_user');
      if (demoUser) {
        try {
          const user = JSON.parse(demoUser);
          localStorage.setItem('dp_user_email', user.email || '');
        } catch {}
      }
    }
    const lic = JSON.parse(localStorage.getItem('dp_license') || 'null');
    // Auto-enable cloud sync from the licence: no manual "enable cloud" step.
    if (lic && lic.data_enabled !== false && lic.sync_enabled !== false && localStorage.getItem('dp_cloud') !== '1') {
      localStorage.setItem('dp_cloud', '1');
    }
    if (lic && lic.data_enabled !== false && lic.sync_enabled !== false) store.startSync();
  } catch (e) {
    const demoUser = localStorage.getItem('dp_current_user');
    if (demoUser) {
      try {
        const user = JSON.parse(demoUser);
        localStorage.setItem('dp_user_email', user.email || '');
      } catch {}
    }
    try {
      const lic = JSON.parse(localStorage.getItem('dp_license') || 'null');
      if (lic && lic.data_enabled !== false && lic.sync_enabled !== false) store.startSync();
    } catch {}
    console.warn('[initAuth] skipped (no connection or auth error):', e?.message || e);
  }
  
  // Note: We do NOT redirect to login.html on expired trial here.
  // The access.js install() will show the read-only gate + activation link.
  // Redirecting would create a loop with login.js's checkExistingSession().
})();

// ---------- App Initialization Flow ----------
// Non-blocking: render UI immediately, then hydrate auth state in background.
async function initApp() {
  // Show UI immediately - don't block on auth
  installAccess();
  
  // Background auth hydration with timeout protection
  await hydrateAuth();
  
  // Admin-only button: visible only to the admin email (not in settings).
  try {
    const adminEmail = (appConfig?.adminEmail || '').toLowerCase();
    let userEmail = '';
    // Check Supabase session
    if (supabase) {
      const { data: { session } } = await supabase.auth.getSession();
      if (session?.user?.email) userEmail = session.user.email.toLowerCase();
    }
    // Check dp_current_user (email or code-based)
    if (!userEmail) {
      try {
        const u = JSON.parse(localStorage.getItem('dp_current_user') || 'null');
        if (u?.email) userEmail = String(u.email).toLowerCase();
      } catch {}
    }
    // Check license owner
    if (!userEmail) {
      try {
        const lic = JSON.parse(localStorage.getItem('dp_license') || 'null');
        if (lic?.owner && lic.owner.includes('@')) userEmail = String(lic.owner).toLowerCase();
      } catch {}
    }
    const isAdmin = adminEmail && userEmail && userEmail === adminEmail;
    const adminBtn = document.getElementById('adminPanelBtn');
    if (adminBtn) {
      if (isAdmin) {
        adminBtn.classList.remove('hidden');
        adminBtn.addEventListener('click', () => { window.location.href = 'admin.html'; });
      } else {
        adminBtn.classList.add('hidden');
      }
    }
  } catch (e) {
    console.warn('[initApp] admin check failed:', e?.message);
  }
  
  // Hide loading overlay after initialization
  const loadingOverlay = document.getElementById('loadingOverlay');
  if (loadingOverlay) {
    loadingOverlay.remove();
  }
}

async function hydrateAuth() {
  const TIMEOUT_MS = 8000;
  const TIMEOUT_ERROR = new Error('Auth hydration timed out');
  
  let hasSupabaseSession = false;
  let hasDemoSession = !!localStorage.getItem('dp_current_user');
  
  if (supabase) {
    try {
      const sessionPromise = supabase.auth.getSession();
      const timeoutPromise = new Promise((_, reject) => 
        setTimeout(() => reject(new Error('Auth session check timed out')), TIMEOUT_MS)
      );
      
      const { data: { session } } = await Promise.race([sessionPromise, timeoutPromise]);
      hasSupabaseSession = !!session?.user;
    } catch (e) {
      console.warn('[hydrateAuth] Supabase session check failed:', e?.message || e);
      // Don't block on auth failure - demo mode may still work
    }
  }
  
  // If user has demo session but no Supabase session, check once more (OAuth callback race)
  if (!hasSupabaseSession && hasDemoSession && supabase) {
    try {
      await new Promise(r => setTimeout(r, 200));
      const { data: { session: retrySession } } = await Promise.race([
        supabase.auth.getSession(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Retry session timed out')), TIMEOUT_MS))
      ]);
      hasSupabaseSession = !!retrySession?.user;
    } catch (e) {
      console.warn('[hydrateAuth] Retry session check failed:', e?.message || e);
    }
  }
  
  // No session at all — redirect to login
  if (!hasSupabaseSession && !hasDemoSession) {
    window.location.replace('login.html');
    return;
  }
  
  // Session exists — refresh access gate
  installAccess();
  
  // Prompt for gym name if missing (for Google OAuth users or any user without one)
  if (supabase && hasSupabaseSession) {
    try {
      const { data: { user } } = await Promise.race([
        supabase.auth.getUser(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('getUser timed out')), TIMEOUT_MS))
      ]);
      if (user) {
        const hasGymName = localStorage.getItem('dp_gym_name')?.trim();
        const isGoogle = user.app_metadata?.provider === 'google' || user.user_metadata?.provider === 'google';
        if (!hasGymName && (isGoogle || !user.user_metadata?.gym_name_prompted)) {
          await promptGymName(user);
        }
      }
    } catch (e) {
      console.warn('[gym-name] prompt check failed:', e?.message || e);
    }
  }
}

// Prompt user to enter their gym name
async function promptGymName(user) {
  return new Promise((resolve) => {
    const modal = document.createElement('div');
    modal.style.cssText = `
      position:fixed; inset:0; z-index:100000;
      display:flex; align-items:center; justify-content:center; padding:20px;
      background:rgba(0,0,0,.85); backdrop-filter:blur(8px);
      font-family:Inter,Tajawal,system-ui,sans-serif; color:#fff;
    `;
    modal.innerHTML = `
      <div style="width:100%; max-width:440px; background:#000; border:1px solid #444933; border-radius:16px; padding:28px 24px; box-shadow:0 24px 60px rgba(0,0,0,.9); position:relative; overflow:hidden">
        <div style="position:absolute; top:0; left:0; width:4px; height:100%; background:#CCFF00"></div>
        <div style="text-align:center; margin-bottom:24px">
          <div style="font-size:48px; line-height:1; margin-bottom:12px">🏋️</div>
          <h1 style="margin:0; font-size:20px; font-weight:800; letter-spacing:-.02em">Welcome to Digital Pulse</h1>
          <p style="margin:8px 0 0; font-size:16px; font-weight:700; color:#c4c9ac" dir="rtl">مرحباً بك في النبض الرقمي</p>
        </div>
        <p style="font-size:14px; line-height:1.7; color:#c4c9ac; text-align:center; margin:0 0 20px">
          What's your gym or club name? This will appear on member receipts, WhatsApp messages, and reports.
          <br /><span dir="rtl" style="color:#8b8f78">ما اسم الجيم أو النادي؟ سيظهر في إيصالات الأعضاء، رسائل الواتساب، والتقارير.</span>
        </p>
        <form id="gymNameForm" style="display:flex; flex-direction:column; gap:16px">
          <input
            id="gymNameInput"
            type="text"
            required
            maxlength="60"
            placeholder="e.g., Iron Paradise Gym / نادي آيرون باراديس"
            style="
              width:100%; padding:14px 16px; border-radius:12px;
              background:#171717; border:1px solid #333; color:#CCFF00;
              font-family:'Space Grotesk',sans-serif; font-size:16px; font-weight:600;
              outline:none; transition:border-color .2s, box-shadow .2s;
              box-sizing:border-box;
            "
            autocomplete="off"
          />
          <p id="gymNameMsg" style="font-size:13px; text-align:center; min-height:1.5em; color:#ff3366; margin:0"></p>
          <button
            type="submit"
            style="
              width:100%; padding:16px; border-radius:12px;
              background:#CCFF00; color:#000; font-weight:800; font-size:15px;
              text-transform:uppercase; letter-spacing:.08em; border:none;
              cursor:pointer; transition:background .2s, transform .1s;
              box-shadow:0 0 20px rgba(204,255,0,.5);
            "
          >
            Save & Continue / حفظ ومتابعة
          </button>
        </form>
        <p style="text-align:center; font-size:12px; color:#6b6f5a; margin:16px 0 0; line-height:1.6">
          You can change this later in Settings / Profile.
          <br /><span dir="rtl">يمكنك تغييره لاحقاً من الإعدادات / الحساب.</span>
        </p>
      </div>
    `;
    document.body.appendChild(modal);
    document.body.style.overflow = 'hidden';

    const input = modal.querySelector('#gymNameInput');
    const msg = modal.querySelector('#gymNameMsg');
    const form = modal.querySelector('#gymNameForm');

    // Focus input
    setTimeout(() => input?.focus(), 100);

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = input.value.trim();
      if (!name) {
        msg.textContent = 'Please enter a gym name / الرجاء إدخال اسم الجيم';
        return;
      }
      if (name.length < 2) {
        msg.textContent = 'Name too short / الاسم قصير جداً';
        return;
      }

      // Save to localStorage
      localStorage.setItem('dp_gym_name', name);

      // Also save to Supabase user_metadata so it persists across devices
      try {
        await supabase.auth.updateUser({
          data: { gym_name: name, gym_name_prompted: true }
        });
      } catch (err) {
        console.warn('[gym-name] failed to save to user_metadata:', err?.message || err);
      }

      // Mark as prompted so we don't ask again
      try {
        await supabase.auth.updateUser({
          data: { gym_name_prompted: true }
        });
      } catch {}

      // Update UI immediately
      applyGymName();
      modal.remove();
      document.body.style.overflow = '';
      resolve();
    });

    // Prevent closing without entering name (for Google users)
    // but allow Escape for non-Google users who might have skipped onboarding
    document.addEventListener('keydown', function onEsc(e) {
      if (e.key === 'Escape' && user.app_metadata?.provider !== 'google') {
        modal.remove();
        document.body.style.overflow = '';
        document.removeEventListener('keydown', onEsc);
        resolve();
      }
    });
  });
}

// ---------- Helpers ----------
const DAY = 86400000;

// Gym branding: the owner sets their gym name once in Profile; it replaces the
// defaults everywhere (sidebar, mobile card, WhatsApp texts, printed reports).
function gymName() {
  return (localStorage.getItem("dp_gym_name") || "").trim() || "DIGITAL PULSE";
}
// The gym name is shared between the gym's devices; this device's copy follows it.
function applySharedSettings() {
  const name = store.setting("gymName");
  if (typeof name === "string") {
    if (name) localStorage.setItem("dp_gym_name", name); else localStorage.removeItem("dp_gym_name");
  }
  applyGymName();
}
function applyGymName() {
  document.querySelectorAll("[data-gym-name]").forEach((el) => { el.textContent = gymName(); });
}

// WhatsApp helpers — wa.me needs international digits only; a leading 00 is
// folded away, other formats pass through untouched.
function waDigits(phone) {
  let d = String(phone || "").replace(/\D/g, "");
  if (d.startsWith("00")) d = d.slice(2);
  return d;
}
function waReminderLink(m) {
  const days = Math.max(0, Math.ceil((m.expiresAt - Date.now()) / DAY));
  const txt = `مرحباً ${m.name} 👋 اشتراكك في ${gymName()} ${days === 0 ? "انتهى اليوم" : `ينتهي خلال ${days} أيام`}. يسعدنا تجديد اشتراكك 💪`;
  return `https://wa.me/${waDigits(m.phone)}?text=${encodeURIComponent(txt)}`;
}
// Win-back message for members whose membership just lapsed.
function waWinbackLink(m) {
  const txt = `مرحباً ${m.name} 👋 وحشتنا في ${gymName()}! اشتراكك انتهى. جدد الآن وارجع لتمرينك 💪`;
  return `https://wa.me/${waDigits(m.phone)}?text=${encodeURIComponent(txt)}`;
}

// Auto-notify the bell about memberships expiring/expired within 3 days.
// One notification per member per expiry date (deduped by id), so opening the
// app surface the follow-up list without spamming.
function syncExpiryNotifications() {
  const list = store.all("notifications");
  const now = Date.now();
  let added = 0;
  store.all("members").forEach((m) => {
    if (added >= 10 || !m.expiresAt || m.status === "frozen") return;
    const left = m.expiresAt - now;
    const within3d = left > 0 && left <= 3 * DAY;
    const expired3d = left <= 0 && left >= -3 * DAY;
    if (!within3d && !expired3d) return;
    const nid = `exp_${m.id}_${new Date(m.expiresAt).toISOString().slice(0, 10)}`;
    if (list.some((n) => n.id === nid)) return;
    const days = Math.max(0, Math.ceil(left / DAY));
    const expired = left <= 0;
    if (store.insert("notifications", {
      id: nid, severity: expired ? "alert" : "info", time: now,
      titleEn: expired ? `${m.name} expired` : `${m.name} expiring in ${days}d`,
      titleAr: expired ? `اشتراك ${m.name} انتهى 🔴` : `اشتراك ${m.name} ينتهي خلال ${days} ${days === 1 ? "يوم" : "أيام"} ⏰`,
      subEn: "Send a WhatsApp reminder from the dashboard",
      subAr: "ابعتله تذكير واتساب من الرئيسية",
    })) added++;
  });
  if (added || store.all("notifications").length) {
    const dot = document.getElementById("notifDot");
    if (dot && store.all("notifications").length) dot.classList.remove("hidden");
  }
}

/** Alerts of this section: an expiry alert carries its member's id. */
function notificationsHere() {
  const s = section(), list = store.all("notifications");
  if (!s) return list;
  const other = store.all("members").filter((m) => SECTIONS[m.gender] && m.gender !== s).map((m) => `exp_${m.id}_`);
  return list.filter((n) => !other.some((p) => String(n.id).startsWith(p)));
}

// An account opened without a licence code has no dp_license record — describe
// its session instead so the dashboard & profile always render.
function effectiveLicense() {
  const lic = license.get();
  if (lic) return { lic, left: license.daysLeft() };
  let code = "—", owner = "", end = Date.now();
  try {
    const u = JSON.parse(localStorage.getItem("dp_current_user") || "null");
    if (u) {
      if (u.email) code = u.email.split("@")[0].toUpperCase();
      owner = u.name || u.email || "";
      if (u.subEnd) end = Number(u.subEnd);
    }
  } catch {}
  const left = Math.max(0, Math.ceil((end - Date.now()) / 86400000));
  return { lic: { code, tier: "trial", expiresAt: end, owner }, left };
}
const nf = new Intl.NumberFormat("en-US");

/* Who is this device right now? Email session first (Supabase or demo),
   then the activation code's owner identity, else a blunt "no account". */
function currentIdentity() {
  const email = (localStorage.getItem("dp_user_email") || "").trim();
  if (email) return email;
  try {
    const u = JSON.parse(localStorage.getItem("dp_current_user") || "null");
    if (u && u.email) return String(u.email);
  } catch {}
  const lic = license.get();
  if (lic && lic.code) {
    const owner = lic.owner ? ` — ${lic.owner}` : "";
    return `${lic.code}${owner}${lic.tier === "trial" ? " (trial)" : ""}`;
  }
  return "— no account / لا يوجد حساب";
}

function destroyCharts() { charts.forEach((c) => c.destroy()); charts = []; }
function trackChart(c) { charts.push(c); return c; }
let chartLoading = null;
function ensureChart() {
  if (window.Chart) return Promise.resolve();
  if (chartLoading) return chartLoading;
  chartLoading = new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "vendor/chart.umd.min.js";
    s.onload = resolve; s.onerror = reject;
    document.head.appendChild(s);
  });
  return chartLoading;
}
function rerender() { show(currentTab, true); }

store.subscribe("members", () => rerender());
store.subscribe("devices", () => rerender());
store.subscribe("ledger", () => rerender());
store.subscribe("trainers", () => rerender());
store.subscribe("bills", () => rerender());
store.subscribe("settings", () => { applySharedSettings(); rerender(); });
document.addEventListener("langchange", rerender);

// ---------- Router ----------
function show(tab, keepScroll = false) {
  if (!keepScroll) window.scrollTo({ top: 0 });
  const prevTab = currentTab;
  currentTab = tab;
  // Finance always opens on the CURRENT month (today) unless you are
  // already browsing inside it; chip filter / search / paging reset too
  if (tab === "statement" && prevTab !== "statement") Object.assign(stmt, { kind: "month", offset: 0, by: "source", open: new Set() });
  if (tab === "sheet" && prevTab !== "sheet") Object.assign(sheet, { kind: "month", offset: 0, section: section() });
  if (tab === "ledger" && prevTab !== "ledger") {
    ledgerOffset = 0;
    ledgerFilter = "all";
    ledgerQuery = "";
    ledgerShown = 15;
  }
  destroyCharts();
  const titles = {
    dashboard: ["DASHBOARD", "الرئيسية"],
    roster: ["MEMBER ROSTER", "قائمة الأعضاء"],
    hardware: ["HARDWARE STATUS", "حالة الأجهزة"],
    ledger: ["LEDGER", "المالية"],
    statement: ["FINANCIAL STATEMENT", "القائمة المالية"],
    sheet: ["FULL FINANCES", "المالية الكاملة"],
    reports: ["MONTHLY REPORTS", "التقارير الشهرية"],
    profile: ["PROFILE", "حسابي"],
  };
  paintSection();
  $("#fab").classList.toggle("!hidden", ["profile", "reports", "statement", "sheet"].includes(tab));
  $("#pageTitleEn").textContent = titles[tab][0];
  $("#pageTitleAr").textContent = titles[tab][1];

  // Bottom nav (mobile) — active tab per design: filled pill + volt text
  document.querySelectorAll(".nav-tab").forEach((btn) => {
    const active = btn.dataset.tab === tab;
    btn.classList.toggle("text-primary-fixed", active);
    btn.classList.toggle("bg-surface-container-highest", active);
    btn.classList.toggle("rounded-xl", active);
    btn.classList.toggle("px-3", active);
    btn.classList.toggle("py-1", active);
    btn.classList.toggle("drop-shadow-[0_0_8px_rgba(204,255,0,0.4)]", active);
    btn.classList.toggle("text-on-surface-variant", !active);
    const icon = btn.querySelector(".material-symbols-outlined");
    icon.style.fontVariationSettings = active ? "'FILL' 1" : "'FILL' 0";
  });

  // Desktop drawer — active item per roster design
  document.querySelectorAll("#sideNav [data-tab]").forEach((a) => {
    const active = a.dataset.tab === tab;
    a.classList.toggle("bg-primary-fixed", active);
    a.classList.toggle("text-black", active);
    a.classList.toggle("font-bold", active);
    a.classList.toggle("text-on-surface-variant", !active);
    a.classList.toggle("hover:bg-surface-container-high", !active);
    const icon = a.querySelector(".material-symbols-outlined");
    if (icon) icon.style.fontVariationSettings = active ? "'FILL' 1" : "'FILL' 0";
  });

  if ($("#pageActions")) $("#pageActions").innerHTML = "";
  screen.innerHTML = "";
  ({ dashboard: viewDashboard, roster: viewRoster, hardware: viewHardware, ledger: viewLedger, statement: viewStatement, sheet: viewSheet, reports: viewReports, profile: viewProfile }[tab] || viewDashboard)();
}

document.querySelectorAll(".nav-tab").forEach((b) => b.addEventListener("click", () => show(b.dataset.tab)));

// Sidebar nav built here (shared markup for all tabs)
(function buildSidebar() {
  const items = [
    ["dashboard", "dashboard", "Dashboard", "الرئيسية"],
    ["roster", "group", "Roster", "الأعضاء"],
    ["hardware", "settings_input_component", "Hardware", "الأجهزة"],
    ["ledger", "account_balance_wallet", "Ledger", "المالية"],
    ["reports", "insights", "Reports", "التقارير"],
    ["profile", "account_circle", "Profile", "حسابي"],
  ];
  $("#sideNav").innerHTML = items.map(([tab, icon, en, ar]) => `
    <a href="#/${tab}" data-tab="${tab}" class="flex items-center gap-3 px-4 py-3 rounded-full text-on-surface-variant hover:bg-surface-container-high transition-all active:scale-[0.98]">
      <span class="material-symbols-outlined text-[22px]">${icon}</span>
      <span class="flex flex-col leading-tight">
        <span class="font-headline uppercase tracking-tight text-sm">${en}</span>
        <span class="font-arabic text-[10px] opacity-60">${ar}</span>
      </span>
    </a>`).join("");
  document.querySelectorAll("#sideNav [data-tab]").forEach((a) =>
    a.addEventListener("click", (e) => { e.preventDefault(); show(a.dataset.tab); }));
})();

// ---------- Notifications dropdown ----------
$("#mNotifBtn").addEventListener("click", () => {
  const t = i18n.t;
  const list = notificationsHere();
  const sevStyle = (sev) => sev === "alert" ? "#ff3366" : sev === "info" ? "#ccff00" : "#d1e5f3";
  openModal(`
    <h3 class="font-headline font-bold uppercase tracking-tight mb-4">${t.systemFeed}</h3>
    ${list.length ? "" : `<p class="text-center text-muted py-8 text-sm" dir="rtl">ما في تنبيهات حالياً / No notifications</p>`}
    <div class="flex flex-col gap-2">
      ${list.map((n) => `
        <div class="rounded-2xl bg-surface-container p-3 flex justify-between items-center gap-2"
             style="border-inline-start:2px solid ${sevStyle(n.severity)}">
          <div>
            <p class="font-headline font-bold text-sm">${escapeHtml(currentLang() === "ar" ? n.titleAr : n.titleEn)}</p>
            <p class="text-xs text-muted mt-0.5">${escapeHtml(currentLang() === "ar" ? n.subAr : n.subEn)}</p>
          </div>
          <span class="text-[10px] text-muted whitespace-nowrap font-mono">${fmt.timeAgo(n.time, currentLang())}</span>
        </div>`).join("")}
    </div>`);
});

if (store.all("notifications").length) $("#notifDot").classList.remove("hidden");

$("#mProfileBtn").addEventListener("click", () => show("profile"));
$("#logoutBtnSide").addEventListener("click", deactivateLicense);

async function deactivateLicense() {
  const ok = await confirmDialog({
    titleEn: "Log out?",
    titleAr: "تسجيل الخروج؟",
    confirmText: "Logout",
  });
  if (!ok) return;
  // Sign out only — keep the account data so the next login shows it again.
  try { store.stopSync && store.stopSync(); } catch {}
  localStorage.removeItem('dp_current_user');
  localStorage.removeItem('dp_user_email');
  localStorage.removeItem('dp_user_id');
  localStorage.removeItem('dp_google_email');
  // Drop the device license so a *different* account signing in afterwards can
  // never inherit this code/cloud scope (cross-account leak guard).
  license.clear();
  // The client JWT now lives in localStorage (it must survive a tab close so
  // cloud backup keeps working), so sessionStorage.clear() below no longer
  // removes it. Without this the signed-out device keeps a valid token.
  try { clearJwt(); } catch {}
  Object.keys(localStorage).forEach(k => {
    if (k.startsWith('sb-') && (k.includes('auth-token') || k.includes('code-verifier'))) localStorage.removeItem(k);
  });
  sessionStorage.clear();
  window.location.href = 'login.html';
}

// ---------- FAB ----------
document.getElementById("fab").addEventListener("click", () => {
  if (!requireWrite("add")) return; // don't let them fill a form that can't save
  if (currentTab === "roster") openMemberModal();
  else if (currentTab === "hardware") openDeviceModal();
  else if (currentTab === "ledger") openTxModal();
  else openMemberModal();
});

/* ============================================================
   DASHBOARD  (docs/design/dashboard_unified)
   ============================================================ */
function viewDashboard() {
  const s = store.stats(section());
  const licInfo = effectiveLicense();
  const lic = licInfo.lic;

  // System feed derived from real data + notifications
  const feed = [];
  store.here("devices", { shared: true }).filter((d) => d.maintenanceStatus === "in-repair").slice(0, 1).forEach((d) =>
    feed.push({ sev: "alert",
      en: `${d.name} — in repair`, ar: `${d.name} قيد التصليح`,
      subEn: d.issue || "Maintenance required", subAr: d.issue || "يتطلب صيانة",
      time: d.updatedAt || Date.now() }));
  notificationsHere().slice(0, 1).forEach((n) =>
    feed.push({ sev: n.severity, en: n.titleEn, ar: n.titleAr, subEn: n.subEn, subAr: n.subAr, time: n.time }));

  const absTime = (ts) => new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

  // Members whose expiry lands within the next 7 days + those who lapsed in
  // the last 7 — the owner's daily follow-up list. Each row jumps straight
  // into a WhatsApp message. The full count feeds the stat card.
  const expiringAll = store.here("members")
    .filter((m) => { const left = m.expiresAt - Date.now(); return m.status !== "frozen" && left > 0 && left <= 7 * DAY; })
    .sort((a, b) => a.expiresAt - b.expiresAt);
  const expiring = expiringAll.slice(0, 6);
  const winback = store.here("members")
    .filter((m) => { const left = m.expiresAt - Date.now(); return m.status !== "frozen" && left <= 0 && left >= -7 * DAY; })
    .sort((a, b) => b.expiresAt - a.expiresAt)
    .slice(0, 6);
  syncExpiryNotifications();

  const noMembers = !store.all("members").length;
  screen.innerHTML = `
  ${noMembers ? `
  <div class="rounded-lg bg-primary/10 border border-primary/40 p-5 flex flex-col gap-3" dir="rtl">
    <div>
      <h2 class="font-headline font-bold text-lg">أهلاً بك في ${escapeHtml(gymName())} 👋</h2>
      <p class="text-sm text-muted mt-1">ابدأ بإضافة أول عضو، وبعدها رح تظهر هون الاشتراكات والتجديدات والأرباح.</p>
    </div>
    <button id="firstMemberBtn" class="btn-primary w-full">إضافة أول عضو / Add first member</button>
  </div>` : ""}
  <!-- Sync Status Bar -->
  <div id="syncStatusBar" class="mb-4 p-3 bg-surface border border-outline-variant rounded-lg flex items-center justify-between gap-4">
    <div class="flex items-center gap-3">
      <span id="syncStatusIcon" class="material-symbols-outlined text-2xl">cloud_sync</span>
      <div>
        <p id="syncStatusText" class="font-headline text-sm font-bold uppercase tracking-wider">✅ Synced</p>
        <p id="syncStatusDetail" class="text-xs text-muted">All data up to date</p>
      </div>
    </div>
    <div class="flex items-center gap-2">
      <span id="syncPendingCount" class="px-2 py-1 bg-primary/20 text-primary text-xs font-bold rounded-full hidden">0 pending</span>
      <button id="syncNowBtn" class="px-3 py-1.5 bg-primary text-black text-xs font-bold uppercase rounded-xl hover:bg-white active:scale-95 transition-all flex items-center gap-1" style="display:none;">
        <span class="material-symbols-outlined text-[16px]">sync</span> Sync
      </button>
    </div>
  </div>

  <!-- Metrics Grid -->
  <div class="grid grid-cols-2 gap-4">
    <!-- Active Members -->
    <div data-goto="roster:active" class="stat-card cursor-pointer bg-surface border border-outline-variant p-4 h-[130px] flex flex-col justify-between relative overflow-hidden group hover:bg-surface-hover transition-colors">
      <p class="font-body font-semibold text-xs text-muted uppercase tracking-[1px] leading-tight flex flex-col gap-0.5">
        <span>👥 Active Members</span><span dir="rtl" class="font-arabic">الأعضاء النشطين</span>
      </p>
      <div class="flex items-end justify-between">
        <p class="font-display font-bold text-5xl tabular-nums text-white mt-2">${nf.format(s.activeMembers)}</p>
        <span class="material-symbols-outlined text-white opacity-20 text-4xl absolute -bottom-2 -right-2 group-hover:opacity-40 transition-opacity">group</span>
      </div>
    </div>
    <!-- Ended Today -->
    <div data-goto="roster:expired" class="stat-card cursor-pointer bg-surface border border-outline-variant p-4 h-[130px] flex flex-col justify-between relative overflow-hidden group hover:bg-surface-hover transition-colors">
      <div class="flex items-start justify-between">
        <p class="font-body font-semibold text-xs text-muted uppercase tracking-[1px] leading-tight flex flex-col gap-0.5">
          <span>⏳ Ended Today</span><span dir="rtl" class="font-arabic">انتهت اليوم</span>
        </p>
        ${s.endedToday ? `<div class="w-2 h-2 rounded-full bg-alert shadow-neon-alert animate-pulse-fast mt-1"></div>` : ""}
      </div>
      <div class="flex items-end justify-between">
        <p class="font-display font-bold text-5xl tabular-nums ${s.endedToday ? "text-alert" : "text-white"} mt-2">${s.endedToday}</p>
        <span class="material-symbols-outlined text-alert opacity-20 text-4xl absolute -bottom-2 -right-2 group-hover:opacity-40 transition-opacity">event_busy</span>
      </div>
    </div>
    <!-- Expiring Soon counter -->
    <div class="stat-card cursor-pointer bg-surface border border-outline-variant p-4 h-[130px] flex flex-col justify-between relative overflow-hidden group hover:bg-surface-hover transition-colors" id="expiringSoonCard" onclick="document.getElementById('expiringSoon').scrollIntoView({behavior:'smooth'})">
      <div class="flex items-start justify-between">
        <p class="font-body font-semibold text-xs text-muted uppercase tracking-[1px] leading-tight flex flex-col gap-0.5">
          <span>⌛ Expiring ≤ 7D</span><span dir="rtl" class="font-arabic">أوشك على الانتهاء</span>
        </p>
      </div>
      <div class="flex items-end justify-between">
        <p class="font-display font-bold text-5xl tabular-nums text-frost mt-2">${expiringAll.length}</p>
        <span class="material-symbols-outlined text-frost opacity-20 text-4xl absolute -bottom-2 -right-2 group-hover:opacity-40 transition-opacity">notifications_active</span>
      </div>
    </div>
    <!-- Expired & not renewed — the ALL-TIME win-back pool (not just this week) -->
    <div data-goto="roster:expired" class="stat-card cursor-pointer ${s.totalExpired ? "bg-alert/10 border-alert/40 hover:bg-alert/15" : "bg-surface border-outline-variant hover:bg-surface-hover"} border p-4 h-[130px] flex flex-col justify-between relative overflow-hidden group transition-colors" id="expiredPoolCard">
      <div class="flex items-start justify-between">
        <p class="font-body font-semibold text-xs ${s.totalExpired ? "text-alert" : "text-muted"} uppercase tracking-[1px] leading-tight flex flex-col gap-0.5">
          <span>🔴 Expired Total</span><span dir="rtl" class="font-arabic">انتهى وما جددش</span>
        </p>
      </div>
      <div class="flex items-end justify-between">
        <p class="font-display font-bold text-5xl tabular-nums ${s.totalExpired ? "text-alert" : "text-white"} mt-2">${nf.format(s.totalExpired)}</p>
        <span class="material-symbols-outlined text-alert opacity-20 text-4xl absolute -bottom-2 -right-2 group-hover:opacity-40 transition-opacity">person_off</span>
      </div>
    </div>
    <!-- Total Profit -->
    <div data-goto="ledger" class="stat-card cursor-pointer bg-surface border border-outline-variant p-4 h-[100px] flex flex-col justify-between hover:bg-surface-hover transition-colors">
      <p class="font-body font-semibold text-xs text-muted uppercase tracking-[1px] leading-tight flex flex-col gap-0.5">
        <span>💰 Total Profit</span><span dir="rtl" class="font-arabic">اجمالي الارباح</span>
      </p>
      <p class="font-display font-bold text-3xl tabular-nums ${s.totalRevenue - s.totalExpenses < 0 ? "text-alert" : "text-white"} mt-1" dir="ltr">${fmt.money(s.totalRevenue - s.totalExpenses)}</p>
    </div>
    <!-- Maintenance Alert -->
    <div data-goto="hardware" class="stat-card cursor-pointer ${s.maintAlerts ? "bg-alert border-alert shadow-neon-alert" : "bg-surface border-outline-variant hover:bg-surface-hover"} border p-4 h-[100px] flex flex-col justify-between">
      <p class="font-body font-semibold text-xs ${s.maintAlerts ? "text-black" : "text-muted"} uppercase tracking-[1px] leading-tight flex flex-col gap-0.5">
        <span>🔧 Maint. Alert</span><span>تنبيه صيانة</span>
      </p>
      <p class="font-display font-bold text-3xl tabular-nums ${s.maintAlerts ? "text-black" : "text-white"} mt-1">${s.maintAlerts}</p>
    </div>
    <!-- License Status -->
    <div class="stat-card cursor-pointer bg-surface border border-outline-variant p-4 h-[100px] flex flex-col justify-between hover:bg-surface-hover transition-colors relative overflow-hidden group col-span-2" data-goto="profile">
      <div class="flex flex-col gap-0.5">
        <p class="font-body font-semibold text-xs text-muted uppercase tracking-[1px] leading-tight flex flex-col">
          <span>🔑 License Status</span><span class="text-[10px] opacity-70">حالة الترخيص</span>
        </p>
      </div>
      <div class="flex flex-col">
        <p class="font-mono text-white text-sm tracking-wider" dir="ltr">${license.get() ? `CODE: ${escapeHtml(lic.code)} ` : ""}${lic.tier ? `<span class="text-primary">${license.get() ? "· " : ""}${tierLabel(lic.tier)}</span>` : ""}</p>
        <p class="font-display font-bold text-xs text-white mt-1 uppercase flex gap-2 flex-wrap">
          <span dir="ltr">${licInfo.left === Infinity ? "♾️ LIFETIME" : licInfo.left === 0 ? "Expired" : licInfo.left + " Days Left"}</span><span dir="rtl" class="opacity-70">${licInfo.left === Infinity ? "دائم" : licInfo.left === 0 ? "منتهي" : `${licInfo.left} يوم متبقي`}</span>
        </p>
      </div>
      <span class="material-symbols-outlined text-white opacity-10 text-4xl absolute -bottom-2 -right-2 group-hover:opacity-20 transition-opacity">key</span>
    </div>
  </div>

  <!-- Renewals & follow-ups: expiring within 7 days + lapsed within 7 days -->
  <div class="mt-4" id="expiringSoon">
    <h2 class="font-display font-bold text-sm tracking-[-0.05em] uppercase text-muted mb-2 flex gap-1 items-center">
      <span>📞 Renewals</span><span>/</span><span>المتابعة والتجديد</span>
    </h2>
    ${expiring.length ? `
      <div class="flex flex-col gap-2">
        ${expiring.map((m) => {
          const days = Math.max(0, Math.ceil((m.expiresAt - Date.now()) / DAY));
          return `
          <div class="rounded-lg bg-surface border border-outline-variant p-3 flex items-center justify-between gap-3 fade-up">
            <div class="min-w-0">
              <p class="font-headline font-bold truncate">${escapeHtml(m.name)}</p>
              <p class="text-xs text-muted font-mono" dir="ltr">${escapeHtml(m.phone || "—")}</p>
            </div>
            <div class="flex items-center gap-2 shrink-0">
              <span class="badge ${days <= 2 ? "badge-alert" : "badge-frost"}">${days === 0 ? "ينتهي اليوم" : `${days} ${days <= 2 ? "يوم" : "أيام"}`}</span>
              ${waDigits(m.phone) ? `<a href="${waReminderLink(m)}" target="_blank" rel="noopener" class="px-3 py-2.5 rounded-lg bg-[#25D366] text-black font-headline font-bold uppercase text-[11px] tracking-wide active:scale-95 transition-transform" title="تذكير واتساب">💬 واتساب</a>` : ""}
            </div>
          </div>`;
        }).join("")}
      </div>` : ""}
    ${winback.length ? `
      <h3 class="font-display font-bold text-xs uppercase text-alert mt-3 mb-1 flex gap-1 items-center"><span>⛔ Lapsed this week</span><span>/</span><span>انتهى مؤخراً — رجّعهم</span></h3>
      <div class="flex flex-col gap-2">
        ${winback.map((m) => {
          const daysAgo = Math.max(1, Math.floor((Date.now() - m.expiresAt) / DAY));
          return `
          <div class="rounded-lg bg-alert/10 border border-alert/30 p-3 flex items-center justify-between gap-3 fade-up">
            <div class="min-w-0">
              <p class="font-headline font-bold truncate">${escapeHtml(m.name)}</p>
              <p class="text-xs text-muted font-mono" dir="ltr">${escapeHtml(m.phone || "—")}</p>
            </div>
            <div class="flex items-center gap-2 shrink-0">
              <span class="badge badge-alert">${daysAgo === 1 ? "انتهى أمس" : `منتهي منذ ${daysAgo} أيام`}</span>
              ${waDigits(m.phone) ? `<a href="${waWinbackLink(m)}" target="_blank" rel="noopener" class="px-3 py-2.5 rounded-lg bg-[#25D366] text-black font-headline font-bold uppercase text-[11px] tracking-wide active:scale-95 transition-transform" title="رسالة استرجاع واتساب">💬 رجّعه</a>` : ""}
            </div>
          </div>`;
        }).join("")}
      </div>` : ""}
    ${!expiring.length && !winback.length ? `
      <p class="rounded-lg bg-surface border border-outline-variant p-3 text-muted text-xs font-headline">All memberships healthy — nothing expiring soon / كل الاشتراكات بخير ✅</p>` : ""}
  </div>

  <!-- Growth Chart Section -->
  <div class="mt-4 flex-1 flex flex-col">
    <div class="flex items-start justify-between mb-2">
      <h2 class="font-display font-bold text-lg tracking-[-0.05em] uppercase leading-tight flex flex-col">
        <span id="checkinsTitleEn">Check-ins (7D)</span>
        <span id="checkinsTitleAr" class="text-sm opacity-70">تسجيلات الدخول (7 أيام)</span>
      </h2>
      <div class="flex gap-2" id="rangeBtns">
        <button data-range="7" class="chart-range rounded-2xl font-arabic font-bold text-xs px-3 min-h-[40px] bg-surface-hover border border-outline-variant text-white">
          7 أيام
        </button>
        <button data-range="30" class="chart-range rounded-2xl font-arabic font-bold text-xs px-3 min-h-[40px] border border-outline-variant text-muted">
          30 يوم
        </button>
      </div>
    </div>
    <div class="rounded-lg overflow-hidden bg-surface border border-outline-variant p-4 flex-1 min-h-[220px] relative">
      <p id="checkinsEmpty" class="hidden absolute inset-0 z-10 flex items-center justify-center text-center text-muted text-sm px-6" dir="rtl">لسا ما في زيارات. افتح ملف العضو واضغط "تسجيل دخول".</p>
      <canvas id="growthChart" class="absolute inset-0 p-4"></canvas>
      <div class="absolute inset-x-4 bottom-4 top-4 pointer-events-none flex items-end">
        <div class="w-full h-full bg-gradient-to-t from-[rgba(204,255,0,0.1)] to-transparent border-b border-primary relative">
          <div class="absolute inset-0 flex flex-col justify-between opacity-10">
            <div class="border-t border-white w-full"></div>
            <div class="border-t border-white w-full"></div>
            <div class="border-t border-white w-full"></div>
            <div class="border-t border-white w-full"></div>
          </div>
        </div>
      </div>
    </div>
  </div>

  <!-- Recent Alerts Feed -->
  <div class="mt-4 flex flex-col gap-2 ${feed.length ? "" : "hidden"}">
    <h2 class="font-display font-bold text-sm tracking-[-0.05em] uppercase text-muted mb-1 flex gap-1 items-center">
      <span>🗂️ System Feed</span><span>/</span><span>سجل النظام</span>
    </h2>
    ${feed.slice(0, 4).map((f) => `
      <div class="rounded-lg bg-surface p-3 flex justify-between items-center text-sm fade-up" style="border-inline-start:2px solid ${f.sev === "alert" ? "#ff3366" : f.sev === "info" ? "#ccff00" : "#d1e5f3"}">
        <div class="flex flex-col gap-1">
          <div class="flex flex-col leading-tight">
            <span class="font-display font-bold text-text-main">${escapeHtml(f.en)}</span>
            <span class="font-display font-bold text-text-main text-xs opacity-80">${escapeHtml(f.ar)}</span>
          </div>
          <div class="flex flex-col leading-tight mt-1">
            <span class="text-muted text-xs font-display">${escapeHtml(f.subEn)}</span>
            <span class="text-muted text-[10px] font-display">${escapeHtml(f.subAr)}</span>
          </div>
        </div>
        <span class="text-muted text-xs font-mono">${absTime(f.time)}</span>
      </div>`).join("")}
  </div>`;

  $("#firstMemberBtn")?.addEventListener("click", () => openMemberModal());
  screen.querySelectorAll("[data-goto]").forEach((card) => card.addEventListener("click", () => {
    const [tab, filter] = card.dataset.goto.split(":");
    if (filter) rosterFilter = filter;
    show(tab);
  }));
  drawCheckinsChart(7);
  document.querySelectorAll(".chart-range").forEach((b) =>
    b.addEventListener("click", () => drawCheckinsChart(Number(b.dataset.range))));
}

async function drawCheckinsChart(days) {
  const canvas = $("#growthChart");
  if (!canvas) return;
  await ensureChart();
  if (!window.Chart || !canvas.isConnected) return; // left the page while it loaded
  const data = days === 7 ? store.stats(section()).checkins7 : store.stats(section()).checkins30;
  $("#checkinsTitleEn").textContent = `Check-ins (${days}D)`;
  $("#checkinsTitleAr").textContent = days === 7 ? "تسجيلات الدخول (7 أيام)" : "تسجيلات الدخول (30 يوم)";
  $("#checkinsEmpty").classList.toggle("hidden", data.some(Boolean));

  document.querySelectorAll(".chart-range").forEach((b) => {
    const active = Number(b.dataset.range) === days;
    b.classList.toggle("bg-surface-hover", active);
    b.classList.toggle("border-outline-variant", !active);
    b.classList.toggle("text-white", active);
    b.classList.toggle("text-muted", !active);
  });

  const ctx = canvas.getContext("2d");
  const gradient = ctx.createLinearGradient(0, 0, 0, 200);
  gradient.addColorStop(0, "rgba(204, 255, 0, 0.4)");
  gradient.addColorStop(1, "rgba(204, 255, 0, 0.0)");

  trackChart(new Chart(ctx, {
    type: "line",
    data: {
      labels: data.map((_, i) => String(i + 1)),
      datasets: [{
        data,
        borderColor: "#CCFF00",
        backgroundColor: gradient,
        borderWidth: 2,
        pointBackgroundColor: "#0A0A0A",
        pointBorderColor: "#CCFF00",
        pointBorderWidth: 2,
        pointRadius: days === 7 ? 4 : 0,
        pointHoverRadius: 6,
        fill: true,
        tension: 0.3,
      }],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { display: false },
        tooltip: {
          backgroundColor: "#171717",
          titleFont: { family: "Space Grotesk", size: 14 },
          bodyFont: { family: "Space Grotesk", size: 16, weight: "bold" },
          padding: 10,
          borderColor: "#333333",
          borderWidth: 1,
          displayColors: false,
          callbacks: { label: (c) => c.parsed.y + " check-ins" },
        },
      },
      scales: {
        x: { display: false },
        y: { display: false, min: Math.max(0, Math.min(...data) - 20) },
      },
      interaction: { intersect: false, mode: "index" },
    },
  }));
}

/* ============================================================
   ROSTER  (docs/design/roster_v2)
   ============================================================ */
// Split on = two gyms in one app: every screen shows the chosen section only.
function splitOn() { return store.setting("splitGender") === true; }
const section = () => store.section();
const sectionTitle = () => (section() ? `قسم ${section() === "male" ? "الشباب" : "البنات"}` : "");
const unsorted = () => (splitOn() ? store.all("members").filter((m) => inSection(m, "none")) : []);
function setSplit(on) {
  if (!store.saveSetting("splitGender", on)) return false; // access gate opened
  const waiting = unsorted().length;
  showToast(!on ? "رجع الكل مع بعض — تصنيف الأعضاء محفوظ" : waiting ? `انفصلت الأقسام — باقي ${waiting} عضو بدون قسم، صنّفهم من صفحة الأعضاء` : "انفصل قسم الشباب عن قسم البنات");
  return true;
}
function setSection(s) {
  localStorage.setItem(SECTION_KEY, s);
  rosterQuery = ""; ledgerQuery = "";
  if (currentTab === "sheet") sheet.section = s;
  show(currentTab === "profile" ? "dashboard" : currentTab);
  showToast(s ? `إنت هلأ بـ${sectionTitle()}` : "إنت هلأ بالقسمين مع بعض");
}
const SECTION_TABS = [["male", "👨 شباب"], ["female", "👩 بنات"], ["", "👥 الكل"]];
function sectionBar() {
  const cur = section();
  return `
  <div class="flex gap-2 bg-surface-container cyber-border rounded-2xl p-1.5" dir="rtl" role="group" aria-label="القسم">
    ${SECTION_TABS.map(([s, name]) => `
      <button type="button" data-section="${s}" aria-pressed="${s === cur}" class="flex-1 min-h-[52px] rounded-xl font-arabic font-bold text-base transition-colors ${s === cur ? "bg-primary text-black" : "text-muted hover:text-white"}">${name} <span class="text-[11px] opacity-70">${store.here("members", { section: s }).length}</span></button>`).join("")}
  </div>`;
}
function wireSectionBar(root, done = () => {}) {
  root.querySelectorAll("[data-section]").forEach((b) => { b.onclick = () => { done(); setSection(b.dataset.section); }; });
}
// The colour and the name in the header say which section this is, on every screen.
function paintSection() {
  document.body.dataset.section = section();
  $("#notifDot").classList.toggle("hidden", !notificationsHere().length);
  document.querySelectorAll("[data-section-badge]").forEach((b) => {
    b.classList.toggle("hidden", !splitOn());
    b.textContent = `${SECTION_TABS.find(([s]) => s === section())[1]} ▾`;
    b.onclick = () => {
      const mod = openModal(`<h3 class="font-arabic font-bold text-lg mb-4" dir="rtl">انتقل لقسم</h3>${sectionBar()}`);
      wireSectionBar(mod.el, mod.close);
    };
  });
}
/** The section field of a form. `shared` offers "both" for what belongs to the whole gym. */
const sectionField = (cur, shared = "مشترك للقسمين") => (splitOn() ? `
  <div><label class="${FIELD_LABEL}">القسم</label>
    <select name="gender" class="dp-field mt-1"><option value="">${shared}</option>
      ${Object.entries(SECTIONS).map(([k, n]) => `<option value="${k}" ${k === cur ? "selected" : ""}>${n}</option>`).join("")}</select></div>` : "");
const sectionOf = (fd) => (fd.has("gender") ? { gender: fd.get("gender") } : {});
/** In one section's finance: where the whole gym's money is. */
const sharedNote = () => (section() ? `
  <div class="bg-surface-container cyber-border rounded-lg p-4 flex flex-wrap items-center justify-between gap-3 font-arabic" dir="rtl">
    <p class="text-sm text-muted min-w-0">هذه مالية <b class="text-white">${sectionTitle()}</b> بس. المشترك (مثل الإيجار) ومجموع القسمين بصفحة «الكل».</p>
    <button type="button" data-section="" class="btn-secondary text-xs px-4 min-h-[44px]">افتح مجموع القسمين</button>
  </div>` : "");
// Members from before the split, each with one tap to sort them.
const sortRow = (m) => `
  <div class="bg-surface cyber-border rounded-lg p-4 flex items-center justify-between gap-3" dir="rtl">
    <p class="font-bold truncate min-w-0">${escapeHtml(m.name)}</p>
    <div class="flex gap-2 shrink-0">${Object.entries(SECTIONS).map(([k, n]) =>
      `<button type="button" data-sort="${escapeHtml(m.id)}" data-to="${k}" class="btn-secondary text-xs px-4 min-h-[44px]">${n}</button>`).join("")}</div>
  </div>`;

let rosterFilter = "active";
let rosterQuery = "";

function viewRoster() {
  const waiting = unsorted().length;
  if (rosterFilter === "unsorted" && !waiting) rosterFilter = "active";

  screen.innerHTML = `
    <!-- Search & Filters (all screens) -->
    <div class="flex flex-col gap-4">
      <div class="relative">
        <span class="material-symbols-outlined absolute left-3 top-1/2 -translate-y-1/2 text-muted">search</span>
        <input id="rosterSearch" placeholder="ابحث بالاسم أو الرقم / Search" class="w-full bg-surface-container border border-outline-variant rounded-full pl-10 pr-4 py-3 text-sm font-label focus:outline-none focus:border-primary focus:ring-1 focus:ring-primary transition-all placeholder:text-muted/50"/>
      </div>
      <div class="flex gap-2 overflow-x-auto pb-2 no-scrollbar -mx-4 px-4">
        ${[...(waiting ? ["unsorted"] : []), "all", "active", "expired", "trainers", "trial", "frozen"].map((f) => `
          <button data-filter="${f}" class="roster-filter whitespace-nowrap px-5 py-3 rounded-full border font-label tracking-wider active:scale-95 transition-transform flex flex-col items-center gap-0.5 min-w-[92px]
            ${((rosterFilter === "" && f === "all") || f === rosterFilter)
              ? "border-primary bg-primary/10 text-primary shadow-neon"
              : "border-outline-variant bg-surface-container text-muted hover:text-white"}">
            <span class="font-arabic font-bold text-[15px]">${FILTER_EMOJI[f] || ""} ${i18n.t.statuses[f] || (f === "all" ? "الكل" : f === "trainers" ? "مدربون" : f === "unsorted" ? `بدون قسم (${waiting})` : f)}</span>
            <span class="text-[11px] uppercase opacity-70">${f.toUpperCase()}</span>
          </button>`).join("")}
      </div>
    </div>

    ${rosterFilter === "trainers" ? `
    <!-- Trainer actions live ONLY on the trainers tab -->
    <div class="flex flex-wrap gap-2">
      <button id="addSalaryBtn" class="flex-1 min-w-[150px] bg-surface-container-high border border-outline-variant text-on-surface font-headline font-bold uppercase tracking-widest text-xs px-4 py-3 rounded-xl hover:border-primary hover:text-primary active:scale-95 transition-all flex items-center justify-center gap-2">
        <span class="material-symbols-outlined text-[18px]">badge</span> SALARY / <span class="font-arabic normal-case">تسجيل راتب يدوي</span>
      </button>
      <button id="addTrainerBtn" class="flex-1 min-w-[150px] bg-primary text-black font-headline font-bold uppercase tracking-widest text-xs px-4 py-3 rounded-xl shadow-neon hover:bg-white active:scale-95 transition-all flex items-center justify-center gap-2">
        <span class="material-symbols-outlined text-[18px]" style="font-variation-settings:'FILL' 1;">person_add</span> ADD TRAINER / <span class="font-arabic normal-case">إضافة مدرب</span>
      </button>
    </div>` : ""}

    <!-- Roster List (members or trainers by filter) -->
    <div id="rosterGrid" class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4"></div>`;

  const renderList = () => {
    const grid = $("#rosterGrid");

    // ── TRAINERS view ──
    if (rosterFilter === "trainers") {
      const trainers = store.here("trainers", { shared: true });
      grid.innerHTML = trainers.length ? trainers.map(trainerCard).join("")
        : `<div class="col-span-full text-center text-muted py-12 text-sm">📭 ما في مدربين — ضيف من NEW فوق</div>`;
      grid.querySelectorAll("[data-trainer]").forEach((c) =>
        c.addEventListener("click", () => openTrainerDetails(c.dataset.trainer)));
      grid.querySelectorAll("[data-pay]").forEach((b) =>
        b.addEventListener("click", (e) => {
          e.stopPropagation();
          payTrainer(store.get("trainers", b.dataset.pay));
        }));
      grid.querySelectorAll("[data-edit-t]").forEach((b) =>
        b.addEventListener("click", (e) => { e.stopPropagation(); openTrainerForm(b.dataset.editT); }));
      grid.querySelectorAll("[data-del-t]").forEach((b) =>
        b.addEventListener("click", async (e) => {
          e.stopPropagation();
          const t = store.get("trainers", b.dataset.delT);
          if (!t) return;
          const ok = await confirmDialog({
            titleEn: `Delete ${t.name}?`,
            titleAr: "حذف المدرب؟ سجلاته المالية ستبقى محفوظة في السجل",
            confirmText: "Delete",
            danger: true,
          });
          if (ok) { store.remove("trainers", t.id); showToast("Trainer deleted — finance kept / انحذف المدرب وحُفظت رواتبها بالسجل"); }
        }));
      return;
    }

    // ── NOT SORTED YET — every status, a tap each ──
    if (rosterFilter === "unsorted") {
      const qNone = rosterQuery.trim().toLowerCase();
      grid.innerHTML = store.sortMembers(unsorted())
        .filter((mm) => !qNone || mm.name.toLowerCase().includes(qNone) || String(mm.phone).includes(qNone)).map(sortRow).join("");
      grid.querySelectorAll("[data-sort]").forEach((b) => {
        b.onclick = () => store.update("members", b.dataset.sort, { gender: b.dataset.to });
      });
      return;
    }

    // ── ALL — notebook register book (one row per member, every status) ──
    if (rosterFilter === "all") {
      const qAll = rosterQuery.trim().toLowerCase();
      const rows = store.sortMembers(store.here("members"))
        .filter((mm) => !qAll || mm.name.toLowerCase().includes(qAll) || String(mm.phone).includes(qAll));
      grid.innerHTML = registerBook(rows);
      grid.querySelectorAll("[data-member]").forEach((card) =>
        card.addEventListener("click", () => openMemberDetail(card.dataset.member)));
      return;
    }

    // ── MEMBERS view ──
    const q = rosterQuery.trim().toLowerCase();
    let members = store.sortMembers(store.here("members"));
    if (rosterFilter) members = members.filter((m) => effStatus(m) === rosterFilter);
    if (q) members = members.filter((m) => m.name.toLowerCase().includes(q) || String(m.phone).includes(q));

    grid.innerHTML = members.length ? members.map((m, i) => memberCard(m, i)).join("")
      : `<div class="empty-state col-span-full"><div class="icon material-symbols-outlined">group_off</div><h3>لا يوجد أعضاء</h3><p>ابدأ بإضافة أول عضو للنادي</p><button type="button" data-empty-add class="btn-primary mt-4">إضافة عضو / Add member</button></div>`;
    $("[data-empty-add]")?.addEventListener("click", () => openMemberModal());

    grid.querySelectorAll("[data-member]").forEach((card) =>
      card.addEventListener("click", () => openMemberDetail(card.dataset.member)));
  };

  const searchEl = $("#rosterSearch");
  if (searchEl) {
    searchEl.value = rosterQuery;
    searchEl.addEventListener("input", (e) => { rosterQuery = e.target.value; renderList(); });
  }
  document.querySelectorAll(".roster-filter").forEach((b) =>
    b.addEventListener("click", () => {
      rosterFilter = rosterFilter === b.dataset.filter ? "" : b.dataset.filter;
      viewRoster();
    }));

  renderList();

  // Desktop header actions (add only — search & filter are in the screen)
  $("#pageActions").innerHTML = `
    <button id="addMemberBtn" class="btn-primary flex items-center gap-2">
      <span class="material-symbols-outlined text-[20px]">person_add</span> ADD MEMBER
    </button>`;
  $("#addMemberBtn").onclick = () => openMemberModal();
  $("#addSalaryBtn")?.addEventListener("click", openSalaryModal);
  $("#addTrainerBtn")?.addEventListener("click", () => openTrainerForm());
  $("#newTrainerBtn")?.addEventListener("click", () => openTrainerForm());
}

// Trainer cards — same visual language as member cards
// Salary coverage: each renewal covers exactly one month.
// Never-paid trainers are covered from their START date (first month free-flow),
// so they stay green until the first salary due-date actually arrives.
function trainerStatus(t) {
  if (t.contractEnd && Date.now() > t.contractEnd) return { active: false, ended: true, until: t.contractEnd };
  const base = t.lastPaidAt ?? t.startedAt ?? Date.now();
  const d = new Date(base); d.setMonth(d.getMonth() + 1);
  const until = d.getTime();
  return { active: Date.now() < until, ended: false, until };
}
function trainerCard(t) {
  const st = trainerStatus(t);
  const paid = st.active;
  const contractOver = t.contractEnd && Date.now() > t.contractEnd;
  const signups = trainerPortalOn() ? trainerStats(t.id, store.all("members"), []) : null;
  return `
  <div data-trainer="${t.id}" class="bg-surface cyber-border ${(!paid || contractOver) ? "border-s-2 !border-s-alert" : ""} rounded-lg p-4 flex items-center gap-4 hover:bg-surface-hover transition-colors cursor-pointer group active:scale-[0.98]">
    <div class="relative shrink-0">
      <div class="w-14 h-14 rounded-full bg-surface-container-high border ${(paid && !contractOver) ? "border-primary/50" : "border-alert/50"} flex items-center justify-center font-headline text-lg ${(paid && !contractOver) ? "text-primary" : "text-alert"}">${initials(t.name)}</div>
      <div class="absolute bottom-0 right-0 w-3 h-3 rounded-full border-2 border-surface ${(paid && !contractOver) ? "bg-primary shadow-neon" : "bg-alert"}"></div>
    </div>
    <div class="flex-1 min-w-0">
      <div class="flex flex-wrap justify-between items-start gap-2">
        <h3 class="font-headline font-bold text-on-surface uppercase">${escapeHtml(t.name)}</h3>
        <span class="font-label text-xs tracking-widest shrink-0 px-2 py-0.5 rounded border font-bold ${(paid && !contractOver) ? "bg-primary/10 text-primary border-primary/30" : "bg-alert/10 text-alert border-alert/30"}">${(paid && !contractOver) ? "🟢 فعّال ACTIVE" : contractOver ? "⚫ انتهى العقد ENDED" : "⏰ موعد الراتب DUE"}</span>
      </div>
      <p class="font-body text-xs mt-1 ${(paid && !contractOver) ? "text-primary" : "text-alert"}">
        ${contractOver
          ? `📄 انتهى العقد بتاريخ ${fmt.date(t.contractEnd, currentLang())}`
          : st.active
            ? `🟢 الاشتراك فعّال — التجديد القادم: ${fmt.date(st.until, currentLang())}`
            : `🔴 انتهت باقة الراتب${st.until ? ` بتاريخ ${fmt.date(st.until, currentLang())}` : ""} — يتطلب تجديد`}
      </p>
      <p class="font-body text-[11px] text-muted mt-0.5" dir="ltr">${fmt.money(t.salary)}/mo</p>
      ${signups ? `<p class="font-body text-xs mt-0.5" dir="rtl">🆕 سجّل هذا الشهر: <b class="text-primary">${signups.month}</b> · المجموع: <b>${signups.total}</b></p>` : ""}
      <div class="flex gap-2 mt-2 flex-wrap">
        <span class="px-2 py-0.5 rounded bg-surface-container-highest text-muted text-[10px] font-label tracking-wider uppercase border border-outline-variant">📅 بدأ: ${t.startedAt ? fmt.date(t.startedAt, currentLang()) : "—"}</span>
        ${t.contractEnd ? `<span class="px-2 py-0.5 rounded bg-surface-container-highest ${contractOver ? "text-alert border-alert/30" : "text-muted"} text-[10px] font-label tracking-wider uppercase border border-outline-variant">⏳ ينتهي: ${fmt.date(t.contractEnd, currentLang())}</span>` : ""}
        ${t.phone ? `<span class="px-2 py-0.5 rounded bg-surface-container-highest text-muted text-[10px] font-label tracking-wider uppercase border border-outline-variant" dir="ltr">📞 ${escapeHtml(t.phone)}</span>` : ""}
      </div>
    </div>
    <div class="shrink-0 flex flex-col gap-1">
      <button data-info-btn title="File / الملف" aria-label="File / الملف" class="w-10 h-10 flex items-center justify-center text-muted hover:text-primary transition-colors"><span class="material-symbols-outlined text-lg">receipt_long</span></button>
      <button data-edit-t="${t.id}" title="Edit / تعديل" aria-label="Edit / تعديل" class="w-10 h-10 flex items-center justify-center text-muted hover:text-primary transition-colors"><span class="material-symbols-outlined text-lg">edit</span></button>
      <button data-del-t="${t.id}" title="Delete / حذف" aria-label="Delete / حذف" class="w-10 h-10 flex items-center justify-center text-muted hover:text-alert transition-colors"><span class="material-symbols-outlined text-lg">delete</span></button>
      <button data-pay="${t.id}" title="Renew / تجديد" aria-label="Renew / تجديد" class="${paid ? "hidden" : "flex"} w-10 h-10 items-center justify-center bg-primary text-black rounded-xl hover:bg-white active:scale-90 transition-all"><span class="material-symbols-outlined text-[18px]" style="font-variation-settings:'FILL' 1;">autorenew</span></button>
    </div>
  </div>`;
}

const TIER_LABEL = { regular: "REGULAR TIER", pro: "PRO TIER", half: "HALF PASS",
  elite: "ELITE TIER", standard: "STANDARD TIER", trial: "GUEST" };
// License tier labels (activation-code packages)
const LICENSE_TIER = {
  monthly: ["📅", "MONTHLY", "شهرية"],
  yearly:  ["🗓️", "YEARLY", "سنوية"],
  lifetime:["♾️", "LIFETIME", "دائمة"],
  standard:["🔑", "STANDARD", "عادية"],
  vip:     ["💎", "VIP", "مميزة"],
  guest:   ["👤", "GUEST", "زائر"],
  trial:   ["🎁", "TRIAL", "تجربة"],
};
const tierLabel = (tier) => {
  const m = LICENSE_TIER[tier];
  return m ? `${m[0]} ${m[1]} / ${m[2]}` : `${tier}`;
};
const FILTER_EMOJI = {
  all: "\u{1F4DA}", // 📚
  active: "\u{1F7E2}", // 🟢
  expired: "\u26A0\uFE0F", // ⚠️
  trial: "\u{1F9EA}", // 🧪
  frozen: "\u2744\uFE0F", // ❄️
  trainers: "\u{1F3CB}\uFE0F", // 🏋️
  unsorted: "\u2754", // ❔
};

function memberAvatar(m, st) {
  const borderClass = st === "expired" ? "avatar-alert" : st === "trial" ? "avatar-frost" : "avatar-volt";
  if (m.photo) {
    return `<img class="avatar ${borderClass}" src="${escapeHtml(m.photo)}" alt="${escapeHtml(m.name)}"/>`;
  }
  const textClass = st === "trial" ? "text-frost" : st === "expired" ? "text-alert" : "text-volt";
  return `<div class="avatar ${borderClass} ${textClass}">${initials(m.name)}</div>`;
}

function memberCard(m, index = 0) {
  const st = effStatus(m);
  const daysLeft = Math.ceil((m.expiresAt - Date.now()) / DAY);

  let statusBadge;
  if (st === "expired") statusBadge = `<span class="badge badge-alert">منتهي — ${Math.abs(daysLeft)} يوم</span>`;
  else if (st === "trial") statusBadge = `<span class="badge badge-frost">تجريبي — يوم ${daysLeft}</span>`;
  else if (st === "frozen") statusBadge = `<span class="badge badge-muted">مجمد</span>`;
  else statusBadge = `<span class="badge badge-volt">${TIER_LABEL[m.plan] || "عضو"}</span>`;

  const cardClass = `member-card stagger-in ${st === "expired" ? "expired" : st === "trial" ? "trial" : st === "frozen" ? "frozen" : ""}`;
  const style = `style="animation-delay: ${index * 50}ms"`;

  return `
  <div data-member="${m.id}" class="${cardClass}" ${style}>
    <div class="flex items-center gap-4">
      <div class="relative shrink-0">
        ${memberAvatar(m, st)}
      </div>
      <div class="flex-1 min-w-0">
        <div class="flex flex-wrap items-start justify-between gap-2">
          <h3 class="font-headline font-bold uppercase truncate">${escapeHtml(m.name)}</h3>
          <span class="font-label text-xs tracking-widest text-muted opacity-70 shrink-0">#${m.id.slice(-4)}</span>
        </div>
        <div class="flex items-center gap-2 mt-1 flex-wrap">
          ${statusBadge}
          ${m.tag ? `<span class="badge badge-muted">${escapeHtml(m.tag)}</span>` : ""}
        </div>
        <p class="text-xs text-muted mt-1 font-mono" dir="ltr">${escapeHtml(m.phone) || "—"}</p>
      </div>
      <span class="material-symbols-outlined text-muted ltr:block rtl:hidden">chevron_right</span>
      <span class="material-symbols-outlined text-muted hidden rtl:block">chevron_left</span>
    </div>
  </div>`;
}

// ---- ALL tab: notebook register book (docs/design/register_book) ----
function registerRow(m) {
  const st = effStatus(m);
  const cls = st === "expired" ? "is-expired" : st === "frozen" ? "is-frozen" : "is-active";
  return `
    <div class="dp-register-row ${cls}" data-member="${m.id}">
      <div class="min-w-0">
        <div class="dp-register-name">${escapeHtml(m.name)}</div>
        <div class="dp-register-sub">${escapeHtml(i18n.t.plans[m.plan] || m.plan)}${m.phone ? ` · <span dir="ltr">${escapeHtml(m.phone)}</span>` : ""}</div>
      </div>
      <div class="dp-register-date">${fmt.date(m.expiresAt, currentLang())}</div>
      <div class="dp-register-paid">+$${Number(m.paidAmount) || 0}</div>
    </div>`;
}

function registerBook(rows) {
  if (!rows.length) {
    return `<div class="empty-state col-span-full"><div class="icon material-symbols-outlined">menu_book</div><h3>الدفتر فاضي</h3><p>ضيف أول عضو / Register is empty — add your first member</p></div>`;
  }
  const totalPaid = rows.reduce((s, mm) => s + (Number(mm.paidAmount) || 0), 0);
  const nActive = rows.filter((mm) => { const st = effStatus(mm); return st === "active" || st === "trial"; }).length;
  const nExpired = rows.filter((mm) => effStatus(mm) === "expired").length;
  return `
    <div class="dp-register col-span-full">
      <div class="dp-register-head">
        <span>\u{1F4DA} دفتر الأعضاء / MEMBERS REGISTER</span>
        <span>${rows.length} عضو / MEMBERS</span>
      </div>
      ${rows.map(registerRow).join("")}
      <div class="dp-register-total">
        <span>إجمالي المدفوع: <b dir="ltr">$${totalPaid}</b> / Total paid: $${totalPaid}</span>
        <span class="flex items-center gap-3">
          <span><span class="dot volt"></span>نشط ${nActive}</span>
          <span><span class="dot alert"></span>منتهي ${nExpired}</span>
        </span>
      </div>
    </div>`;
}

// ---- Custom dp-select dropdowns: ONE document-level closer for outside clicks
// + Escape. The module flag guarantees multiple modals never stack duplicates. ----
let dpSelectCloserWired = false;
function wireDpSelectOutsideClose() {
  if (dpSelectCloserWired) return;
  dpSelectCloserWired = true;
  const closeOpen = (wrap) => {
    wrap.classList.remove("open");
    const b = $(".dp-select-btn", wrap);
    if (b) b.setAttribute("aria-expanded", "false");
  };
  document.addEventListener("click", (e) => {
    document.querySelectorAll(".dp-select-wrap.open").forEach((w) => {
      if (!w.contains(e.target)) closeOpen(w);
    });
  });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    document.querySelectorAll(".dp-select-wrap.open").forEach(closeOpen);
  });
}

function openMemberModal(id = null) {
  const t = i18n.t;
  const m = id ? store.get("members", id) : null;
  const prices = planPrices();
  const planOptions = PLANS.map((p) =>
    `<option value="${p.key}" ${m?.plan === p.key ? "selected" : ""}>${p.en} / ${p.ar} — $${prices[p.key]}</option>`).join("");
  // Legacy plan (no longer in PLANS) — keep it selectable in the native select
  const legacyKey = m && !PLANS.some((p) => p.key === m.plan) ? m.plan : null;
  const legacyOpt = legacyKey
    ? `<option value="${escapeHtml(legacyKey)}" selected data-legacy="1">${escapeHtml(legacyKey)}</option>` : "";

  const mod = openModal(`
    <div class="flex items-center gap-3 mb-6">
      <div class="w-11 h-11 rounded-2xl bg-volt/10 border border-volt/30 flex items-center justify-center shrink-0">
        <span class="material-symbols-outlined text-volt text-[22px]" style="font-variation-settings:'FILL' 1;">${m ? "manage_accounts" : "person_add"}</span>
      </div>
      <div class="min-w-0">
        <h3 class="font-headline font-bold uppercase tracking-tight text-lg leading-tight">${m ? t.editMember : t.addMember}</h3>
        <p class="font-arabic text-muted text-xs mt-0.5" dir="rtl">${m ? "تعديل بيانات العضو" : "سجّل عضو جديد — باقة ومدة ودفعة"}</p>
      </div>
    </div>
    <form id="memberForm" class="flex flex-col gap-5">
      <div class="field-wrapper">
        <input name="name" required class="dp-field" value="${m ? escapeHtml(m.name) : ""}" placeholder=" " />
        <label>${t.memberName}</label>
      </div>
      <div class="field-wrapper">
        <input name="phone" dir="ltr" class="dp-field" value="${m ? escapeHtml(m.phone || "") : ""}" placeholder=" " />
        <label>${t.phone}</label>
      </div>
      <div class="field-wrapper">
        <div class="dp-select-wrap w-full">
          <select name="plan" class="dp-field hidden">${planOptions}${legacyOpt}</select>
          <button type="button" id="planDDBtn" class="dp-field dp-select-btn" style="padding-inline-end: 2.75rem;" aria-haspopup="listbox" aria-expanded="false">
            <span class="dp-select-btn-label" data-plan-label></span>
            <span class="dp-price-chip" data-plan-price></span>
            <span class="material-symbols-outlined chev">expand_more</span>
          </button>
          <div id="planDDPop" class="dp-select-pop" role="listbox"></div>
        </div>
        <label>${t.plan}</label>
        <button type="button" id="editPricesBtn" title="Edit plan prices / تعديل أسعار الباقات" class="field-action btn-ghost">
          <span class="material-symbols-outlined text-[16px]">settings_suggest</span>
        </button>
      </div>
      ${m ? "" : `
      <div class="flex flex-col gap-2">
        <p class="text-[10px] uppercase tracking-widest text-muted font-headline">المدة / DURATION</p>
        <div class="flex flex-wrap gap-2" id="durChips">
          <button type="button" data-dur="30" class="dp-chip dp-chip-active">1 شهر / 1 Month</button>
          <button type="button" data-dur="60" class="dp-chip">شهرين / 2 Months</button>
          <button type="button" data-dur="custom" class="dp-chip">تاريخ محدد / Custom date</button>
        </div>
      </div>
      <div id="customEndWrap" class="dp-reveal">
        <div class="field-wrapper">
          <input name="customEnd" type="date" class="dp-field" placeholder=" " />
          <label>تاريخ الانتهاء / End date</label>
        </div>
      </div>`}
      ${m && effStatus(m) !== "expired" ? `
      <div class="card p-4 gradient-border">
        <div class="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p class="text-[10px] uppercase tracking-widest text-muted font-headline mb-1">Subscription / الاشتراك</p>
            <p class="font-headline text-sm uppercase ${m.status === "frozen" ? "text-frost" : "text-volt"}">
              ${m.status === "frozen"
                ? `❄️ Frozen / مجمد${m.remainingDays != null ? ` <span class="normal-case text-xs text-muted">— ${m.remainingDays} يوم متوقف</span>` : ""}`
                : "✅ Active / فعال"}
            </p>
          </div>
          <div class="flex shrink-0 items-center gap-2">
            <button type="button" data-edit-prices title="Edit plan prices / تعديل أسعار الباقات" class="btn-secondary text-xs px-3 py-2">
              🏷️ ${prices[m?.plan] != null ? "$" + prices[m.plan] : "Prices"}
            </button>
            <button type="button" data-toggle-freeze class="btn-frost text-xs px-3 py-2">
              ${m.status === "frozen" ? "▶ Resume / استئناف" : "❄️ Freeze / تجميد"}
            </button>
          </div>
        </div>
      </div>` : ""}
      ${m ? "" : `<div class="field-wrapper">
        <input name="startDate" type="date" value="${new Date().toLocaleDateString("en-CA")}" max="${new Date().toLocaleDateString("en-CA")}" class="dp-field" placeholder=" " />
        <label>Start Date / تاريخ البداية</label>
      </div>`}
      <div class="field-wrapper">
        <input name="dueAmount" type="number" min="0" step="any" value="${Number(m?.dueAmount) || 0}" class="dp-field" placeholder=" " />
        <label>المتبقي عليه — دين ($)</label>
      </div>
      ${m ? "" : `<div class="grid grid-cols-2 gap-3">
        <div class="field-wrapper">
          <input name="paidAmount" type="number" min="0" step="any" value="${prices[PLANS[0].key]}" class="dp-field" placeholder=" " />
          <label>${t.paidAmount} ($)</label>
        </div>
        <div class="field-wrapper">
          <select name="method" class="dp-field">${methodOptions()}</select>
          <label>طريقة الدفع</label>
        </div>
      </div>`}
      ${splitOn() ? `<div class="field-wrapper">
        <select name="gender" required class="dp-field">
          <option value="">اختر القسم</option>
          ${Object.entries(SECTIONS).map(([k, n]) => `<option value="${k}" ${k === (m ? m.gender : section()) ? "selected" : ""}>${n}</option>`).join("")}
        </select>
        <label>القسم</label>
      </div>` : ""}
      ${trainerPortalOn() && store.all("trainers").length ? `<div class="field-wrapper">
        <select name="trainerId" class="dp-field">
          <option value="">بدون / None</option>
          ${store.here("trainers", { shared: true, section: m ? "" : section() }).map((tr) => `<option value="${escapeHtml(tr.id)}" ${tr.id === m?.trainerId ? "selected" : ""}>${escapeHtml(tr.name)}</option>`).join("")}
        </select>
        <label>سجّل عن طريق المدرب</label>
      </div>` : ""}
      <div class="flex gap-3 pt-2">
        <button type="button" data-close class="btn-secondary flex-1">${t.cancel}</button>
        <button type="submit" class="btn-primary flex-1">${t.save}</button>
      </div>
    </form>`);

  mod.el.querySelector("[data-close]").onclick = mod.close;

  // Auto-fill paid amount from the selected plan price (add mode only)
  if (!m) {
    $('select[name="plan"]', mod.el).addEventListener("change", (e) => {
      const p = planPrices()[e.target.value];
      if (p != null) $('[name="paidAmount"]', mod.el).value = p;
    });
  }

  // ---- Duration control (add mode): 1 month / 2 months / custom end-date.
  // `days` is computed in the submit handler from durSel — no hidden input. ----
  let durSel = "30";
  const startInput = $('input[name="startDate"]', mod.el);
  const endWrap = $("#customEndWrap", mod.el);
  const endInput = $('input[name="customEnd"]', mod.el);
  const syncEndMin = () => { if (endInput) endInput.min = startInput?.value || ""; };
  if (!m) {
    $("#durChips", mod.el).addEventListener("click", (e) => {
      const chip = e.target.closest("[data-dur]");
      if (!chip) return;
      durSel = chip.dataset.dur;
      mod.el.querySelectorAll("[data-dur]").forEach((c) => c.classList.toggle("dp-chip-active", c === chip));
      if (endWrap) endWrap.classList.toggle("open", durSel === "custom");
      syncEndMin();
    });
    startInput?.addEventListener("change", syncEndMin);
  }

  // ---- Custom plan dropdown (visual only) — the native <select> stays in the
  // DOM (hidden) so FormData + the paidAmount auto-fill listener keep working ----
  const planWrap = $(".dp-select-wrap", mod.el);
  const planBtn = $("#planDDBtn", mod.el);
  const planPop = $("#planDDPop", mod.el);
  const planSel = $('select[name="plan"]', mod.el);

  // "Regular / عادي" — legacy plans have no translation, show the raw key
  const planDisplayName = (key) => {
    const p = PLANS.find((x) => x.key === key);
    return p ? `${p.en} / ${p.ar}` : key;
  };

  // Rebuild the popup rows from PLANS + live prices (+ any legacy plan)
  const buildPlanPop = () => {
    const fresh = planPrices();
    const key = planSel.value;
    const row = (k, nameHtml) => {
      const on = k === key;
      const price = fresh[k];
      return `<button type="button" class="dp-select-opt${on ? " dp-select-opt-selected" : ""}" role="option" aria-selected="${on}" data-plan-key="${escapeHtml(k)}">
          <span class="dp-select-opt-name">${nameHtml}</span>
          <span class="flex items-center gap-1.5 shrink-0">
            ${on ? `<span class="material-symbols-outlined text-[16px]">check_circle</span>` : ""}
            <span class="dp-price-chip">$${price != null ? price : "—"}</span>
          </span>
        </button>`;
    };
    let rows = PLANS.map((p) => row(p.key, `${p.en} / <span class="font-arabic">${p.ar}</span>`)).join("");
    if (legacyKey) rows += row(legacyKey, escapeHtml(legacyKey));
    planPop.innerHTML = rows;
  };

  // Keep the trigger button in sync with the hidden select's value
  const syncPlanUI = () => {
    const key = planSel.value;
    const price = planPrices()[key];
    const labelEl = $("[data-plan-label]", mod.el);
    if (labelEl) labelEl.textContent = planDisplayName(key);
    const priceEl = $("[data-plan-price]", mod.el);
    if (priceEl) priceEl.textContent = price != null ? `$${price}` : "$—";
    planBtn.setAttribute("aria-expanded", planWrap.classList.contains("open") ? "true" : "false");
  };

  planBtn.addEventListener("click", () => {
    if (planWrap.classList.contains("open")) {
      planWrap.classList.remove("open");
    } else {
      buildPlanPop(); // fresh prices on every open
      planWrap.classList.add("open");
    }
    syncPlanUI();
  });

  planPop.addEventListener("click", (e) => {
    const opt = e.target.closest(".dp-select-opt");
    if (!opt) return;
    const key = opt.dataset.planKey;
    if (planSel.value !== key) {
      planSel.value = key;
      // Re-fire the native change so the paidAmount auto-fill above keeps working
      planSel.dispatchEvent(new Event("change"));
    }
    syncPlanUI();
    planWrap.classList.remove("open");
  });

  syncPlanUI();
  wireDpSelectOutsideClose();
  // Inline price editor (gear icon + 🏷️ button both use this)
  const refreshPlanOptions = () => {
    const sel = $('select[name="plan"]', mod.el);
    if (!sel) return;
    const current = sel.value;
    const fresh = planPrices();
    sel.innerHTML = PLANS.map((p) =>
      `<option value="${p.key}" ${p.key === current ? "selected" : ""}>${p.en} / ${p.ar} — $${fresh[p.key]}</option>`).join("");
    // keep the legacy plan selectable after the rewrite (edit mode only)
    if (legacyKey) sel.insertAdjacentHTML("beforeend",
      `<option value="${escapeHtml(legacyKey)}" data-legacy="1" ${current === legacyKey ? "selected" : ""}>${escapeHtml(legacyKey)}</option>`);
    // re-sync the custom plan dropdown (trigger label + price chip)
    syncPlanUI();
    // also refresh the 🏷️ price chip next to Freeze
    const chip = mod.el.querySelector("[data-edit-prices]");
    if (chip && m) {
      const v = fresh[current];
      chip.innerHTML = `🏷️ ${v != null ? "$" + v : "Prices"}`;
    }
  };
  $("#editPricesBtn", mod.el).addEventListener("click", () => openPlanPrices(refreshPlanOptions));
  mod.el.querySelector("[data-edit-prices]")?.addEventListener("click", () => openPlanPrices(refreshPlanOptions));

  // Freeze / resume subscription (days pause while frozen)
  const freezeBtn = mod.el.querySelector("[data-toggle-freeze]");
  if (freezeBtn) freezeBtn.onclick = () => {
    const cur = store.get("members", id);
    if (cur.status === "frozen") {
      const rem = Number(cur.remainingDays || 0);
      store.update("members", id, {
        status: cur.plan === "trial" ? "trial" : "active",
        expiresAt: Date.now() + rem * DAY,
        remainingDays: null,
        frozenAt: null,
      });
      showToast(`▶ Resumed — ${rem} days restored / تم الاستئناف`);
    } else {
      const rem = Math.max(0, Math.ceil((cur.expiresAt - Date.now()) / DAY));
      store.update("members", id, { status: "frozen", frozenAt: Date.now(), remainingDays: rem });
      showToast(`❄️ Frozen — ${rem} days paused / تم التجميد وعدم احتساب الأيام`);
    }
    mod.close();
  };

  $("#memberForm", mod.el).addEventListener("submit", (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const cleanName = sanitizeName(fd.get("name"));
    if (!cleanName) { showToast("Invalid name / اسم غير صالح", "err"); return; }
    const strip = (v) => String(v || "").replace(/[\u0000-\u001F\u007F<>]/g, "").trim().slice(0, 20);
    const data = {
      name: cleanName,
      phone: strip(fd.get("phone")),
      tag: m ? (m.tag || "") : "", // tag field removed from the form — never wipe an existing tag on edit
      plan: fd.get("plan"),
      dueAmount: Math.max(0, Number(fd.get("dueAmount")) || 0),
      ...(fd.has("trainerId") ? { trainerId: fd.get("trainerId") } : {}),
      ...(fd.get("gender") ? { gender: fd.get("gender") } : {}),
    };
    if (m) {
      const res = store.update("members", id, data);
      if (!res) return; // access gate opened — don't claim it saved
    } else {
      const startVal = fd.get("startDate");
      const joinTs = startVal ? new Date(`${startVal}T00:00:00`).getTime() : Date.now();
      let days = Number(durSel) || 30;
      if (durSel === "custom") {
        const endVal = String(fd.get("customEnd") || "").trim();
        const endTs = endVal ? new Date(`${endVal}T00:00:00`).getTime() : NaN;
        if (!Number.isFinite(endTs) || endTs < joinTs) {
          showToast("Pick a valid end date / اختر تاريخ انتهاء صالح", "err");
          return;
        }
        days = Math.max(1, Math.round((endTs - joinTs) / DAY));
      }
      const res = store.insert("members", {
        ...data,
        paidAmount: Number(fd.get("paidAmount")) || 0,
        photo: "",
        status: data.plan === "trial" ? "trial" : "active",
        joinDate: joinTs,
        expiresAt: joinTs + days * DAY,
        checkins: 0,
      }, { method: fd.get("method") });
      if (!res) return; // access gate opened — don't claim it saved
    }
    mod.close();
    showToast(m ? "Saved / تم الحفظ" : "Member added / تمت إضافة العضو");
  });
}

function openMemberDetail(id) {
  const m = store.get("members", id);
  const t = i18n.t;
  const st = effStatus(m);
  const coach = store.get("trainers", m.trainerId);
  const avatarClass = st === "expired" ? "avatar-alert" : st === "trial" ? "avatar-frost" : "avatar-volt";
  const statusBadge = st === "expired" ? `<span class="badge badge-alert">منتهي</span>` : st === "trial" ? `<span class="badge badge-frost">تجريبي</span>` : st === "frozen" ? `<span class="badge badge-muted">مجمد</span>` : `<span class="badge badge-volt">نشط</span>`;
  
  const mod = openModal(`
    <div class="flex items-center gap-4 mb-6">
      <div class="avatar ${avatarClass} text-xl">${initials(m.name)}</div>
      <div class="flex-1 min-w-0">
        <h3 class="font-headline font-bold uppercase text-lg truncate">${escapeHtml(m.name)}</h3>
        <div class="flex items-center gap-2 mt-1">
          ${statusBadge}
          <span class="text-sm text-muted font-mono" dir="ltr">#${m.id.slice(-4)}</span>
        </div>
        <p class="text-xs text-muted mt-0.5" dir="ltr">${escapeHtml(m.phone || "—")}</p>
      </div>
    </div>
    <div class="card p-4 mb-6">
      <div class="grid grid-cols-2 gap-3 text-sm">
        <div class="p-3 bg-bg rounded-xl"><p class="text-[10px] uppercase tracking-widest text-muted mb-1">${t.joinDate}</p><p class="font-headline">${fmt.date(m.joinDate)}</p></div>
        <div class="p-3 bg-bg rounded-xl"><p class="text-[10px] uppercase tracking-widest text-muted mb-1">${t.expiresOn}</p><p class="font-headline ${st === "expired" ? "text-alert" : ""}">${fmt.date(m.expiresAt)}</p></div>
        <div class="p-3 bg-bg rounded-xl"><p class="text-[10px] uppercase tracking-widest text-muted mb-1">${t.plan}</p><p class="font-headline uppercase">${t.plans[m.plan] || m.plan}</p></div>
        <div class="p-3 bg-bg rounded-xl"><p class="text-[10px] uppercase tracking-widest text-muted mb-1">${t.checkins}</p><p class="font-headline">${m.checkins || 0}</p></div>
      </div>
      ${m.tag ? `<div class="mt-3"><span class="badge badge-muted">${escapeHtml(m.tag)}</span></div>` : ""}
      ${splitOn() ? `<p class="text-xs text-muted mt-3" dir="rtl">القسم: ${SECTIONS[m.gender] || "غير محدد"}</p>` : ""}
      ${coach ? `<p class="text-xs text-muted mt-3" dir="rtl">🏋️ المدرب: ${escapeHtml(coach.name)}${m.addedBy === "trainer" ? " (سجّله بنفسه)" : ""}</p>` : ""}
      ${Number(m.dueAmount) > 0 ? `<div class="flex items-center justify-between gap-3 mt-3" dir="rtl"><p class="text-sm text-accent">المتبقي عليه: <b dir="ltr">${fmt.money(m.dueAmount)}</b></p><button data-collect class="btn-secondary text-xs px-4 py-2">تحصيل</button></div>` : ""}
    </div>
    <div class="flex gap-3">
      <button data-renew class="btn-primary flex-1">${t.renew}</button>
      <button data-checkin class="btn-secondary flex-1">تسجيل دخول</button>
    </div>
    <div class="flex gap-3 mt-3">
      ${waDigits(m.phone) ? `<a href="${waReminderLink(m)}" target="_blank" rel="noopener" class="btn-secondary flex-1 text-center">💬 واتساب</a>` : ""}
      <button data-card class="btn-secondary flex-1">🖨️ طباعة كارت</button>
    </div>
    <div class="flex gap-3 mt-3">
      <button data-edit class="btn-secondary flex-1">${t.edit}</button>
      <button data-del class="btn-alert flex-1">${t.delete}</button>
    </div>`);

  mod.el.querySelector("[data-edit]").onclick = () => { mod.close(); openMemberModal(id); };
  mod.el.querySelector("[data-collect]")?.addEventListener("click", () => { mod.close(); openCollectModal(id); });
  mod.el.querySelector("[data-del]").onclick = async () => {
    mod.close();
    const ok = await confirmDialog({
      titleEn: "Delete this member?",
      titleAr: "حذف هذا العضو؟ ⚠️ حركاته المالية ستبقى محفوظة في السجل ولا تُحذف",
      confirmText: "Delete",
      danger: true,
    });
    if (ok) { store.remove("members", id); showToast("Member deleted — finance kept / انحذف العضو وحُفظت أمواله بالسجل"); }
  };
  mod.el.querySelector("[data-checkin]").onclick = () => {
    if (!store.recordCheckin(id)) return; // access gate opened
    mod.close();
    showToast(st === "expired" ? `${m.name}: تم تسجيل الدخول — الاشتراك منتهي` : `${m.name}: تم تسجيل الدخول / Checked in`, st === "expired" ? "err" : "ok");
  };
  mod.el.querySelector("[data-renew]").onclick = () => { mod.close(); openRenewModal(id); };
  mod.el.querySelector("[data-card]").onclick = () => printMemberCard(m);
}

// ---------- Printing (member card + monthly report) ----------
// Both build a standalone, print-first page in a popup — no print CSS needed,
// and the OS "Save as PDF" covers PDF export. The member card QR is loaded
// from the (free) qrserver image API and hidden silently when offline.
function openPrintWindow(title, bodyHtml, width) {
  const w = window.open("", "_blank", `width=${width || 480},height=720`);
  if (!w) { showToast("Popup blocked / اسمح بالنوافذ المنبثقة", "err"); return; }
  w.document.write(`<!DOCTYPE html><html dir="rtl" lang="ar"><head><meta charset="utf-8"><title>${title}</title>
  <style>
    body{font-family:'Segoe UI',Tahoma,Arial,sans-serif;background:#fff;color:#111;margin:0;padding:24px;}
    h1{font-size:18px;margin:0 0 2px;text-align:center}
    .sub{text-align:center;color:#555;font-size:12px;margin-bottom:16px}
    .card{border:2px solid #000;border-radius:16px;padding:20px;width:320px;margin:0 auto;text-align:center}
    .card .name{font-size:22px;font-weight:800;margin:10px 0 2px}
    .muted{color:#555;font-size:12px}
    table{width:100%;border-collapse:collapse;font-size:12px}
    th,td{border-bottom:1px solid #ddd;padding:6px 4px;text-align:start}
    .tot{font-weight:800;font-size:14px}
    @media print{body{padding:0}}
  </style></head><body>${bodyHtml}<script>window.onload=function(){setTimeout(window.print,300)};</script></body></html>`);
  w.document.close();
}

function printMemberCard(m) {
  const qr = `https://api.qrserver.com/v1/create-qr-code/?size=160x160&data=${encodeURIComponent("DP-MEMBER:" + m.id)}`;
  openPrintWindow("Member Card / كارت عضو", `<div class="card">
    <div class="muted" style="letter-spacing:2px;font-weight:700">${escapeHtml(gymName())}</div>
    <div class="name">${escapeHtml(m.name)}</div>
    <div class="muted" dir="ltr">#${escapeHtml(String(m.id))}</div>
    <img src="${qr}" width="160" height="160" alt="QR" onerror="this.style.display='none'" style="margin:12px auto;display:block"/>
    <div class="muted">${escapeHtml(String(i18n.t.plans[m.plan] || m.plan))} · ${fmt.date(m.expiresAt)}</div>
  </div>`);
}

function printMonthlyReport(offset = reportOffset) {
  const base = reportMonth(offset);
  const s = monthSummary(store.here("ledger"), offset);
  const rows = s.rows.sort((a, b) => a.date - b.date);
  const money = (n) => `${n < 0 ? "-" : ""}$${Math.abs(Number(n)).toFixed(2)}`;
  const line = (name, x) => `<div class="sub">${name}إيرادات: ${money(x.revenue)} · مصروفات: ${money(x.expenses)} · صافي: ${money(x.net)}</div>`;
  const groups = (title, list) => `<table><thead><tr><th>${title}</th><th></th></tr></thead><tbody>${list.map(([key, amount]) =>
    `<tr><td>${escapeHtml(categoryName(key)[1])}</td><td dir="ltr">${money(amount)}</td></tr>`).join("") || `<tr><td colspan="2">لا يوجد</td></tr>`}</tbody></table><br>`;
  openPrintWindow(`تقرير ${gymName()}`, `
    <h1>${escapeHtml(gymName())} — ${section() ? `${sectionTitle()} — ` : ""}تقرير ${base.getMonth() + 1}/${base.getFullYear()}</h1>
    ${line("", s)}${line("الشهر السابق — ", s.previous)}
    ${groups("الإيرادات حسب التصنيف", s.revenueBy)}${groups("المصروفات حسب التصنيف", s.expenseBy)}
    <table><thead><tr><th>التاريخ</th><th>البيان</th><th>التصنيف</th><th>الدفع</th><th>المبلغ</th></tr></thead><tbody>
      ${rows.map((l) => `<tr><td>${fmt.date(l.date)}</td><td>${escapeHtml(l.description || "—")}</td><td>${escapeHtml(categoryName(l.category)[1])}</td><td>${METHODS[l.method] || "—"}</td><td dir="ltr">${money(l.type === "expense" ? -l.amount : l.amount)}</td></tr>`).join("") || `<tr><td colspan="5" style="text-align:center;color:#888">لا حركات هذا الشهر</td></tr>`}
      <tr class="tot"><td colspan="4">الصافي</td><td dir="ltr">${money(s.net)}</td></tr>
    </tbody></table>`, 720);
}

// ---------- Gym name (branding) ----------
function openGymNameModal() {
  const t = i18n.t;
  const cur = localStorage.getItem("dp_gym_name") || "";
  const mod = openModal(`
    <h3 class="font-headline font-bold uppercase tracking-tight text-lg mb-1">🏷️ Gym Name / اسم النادي</h3>
    <p class="font-arabic text-muted text-sm mb-4" dir="rtl">بيظهر في القائمة الجانبية، رسائل الواتساب، والتقارير المطبوعة</p>
    <form id="gymNameForm" class="flex flex-col gap-3">
      <input name="gname" class="dp-field" value="${escapeHtml(cur)}" placeholder="اسم النادي…" maxlength="40" />
      <div class="flex gap-3 pt-1">
        <button type="button" data-close class="btn-secondary flex-1">${t.cancel}</button>
        <button type="submit" class="btn-primary flex-1">${t.save}</button>
      </div>
    </form>`);
  mod.el.querySelector("[data-close]").onclick = mod.close;
  $("#gymNameForm", mod.el).addEventListener("submit", (e) => {
    e.preventDefault();
    const v = String(new FormData(e.target).get("gname") || "").replace(/[<>]/g, "").trim().slice(0, 40);
    if (!store.saveSetting("gymName", v)) return; // access gate opened
    applySharedSettings();
    mod.close();
    showToast("Saved / تم الحفظ");
    viewProfile();
  });
}

// ---------- CSV export members + ledger ----------
function downloadCSV(filename, headers, rows) {
  // BOM first so Excel reads the Arabic text as UTF-8 instead of mojibake.
  const csv = "﻿" + [headers.map(csvCell).join(","), ...rows.map((r) => r.map(csvCell).join(","))].join("\r\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

function exportCSVs() {
  const today = new Date().toISOString().slice(0, 10);
  const plans = i18n.t.plans;
  const members = store.here("members");
  downloadCSV(`members-${today}.csv`,
    ["id", "name", "phone", "plan", "joinDate", "expiresAt", "status", "due", "trainer", ...(splitOn() ? ["section"] : [])],
    members.map((m) => [m.id, m.name, m.phone || "", String(plans[m.plan] || m.plan),
      m.joinDate ? new Date(m.joinDate).toISOString().slice(0, 10) : "",
      m.expiresAt ? new Date(m.expiresAt).toISOString().slice(0, 10) : "", effStatus(m),
      Number(m.dueAmount) || 0, store.get("trainers", m.trainerId)?.name || "", ...(splitOn() ? [SECTIONS[m.gender] || ""] : [])]));
  const ledger = store.here("ledger"), sectionOfRow = store.ledgerSections();
  // A second instant download can be swallowed by the browser — stagger it.
  setTimeout(() => downloadCSV(`ledger-${today}.csv`,
    ["id", "date", "type", "category", "method", "amount", "description", ...(splitOn() ? ["section"] : [])],
    ledger.map((l) => [l.id, l.date ? new Date(l.date).toISOString().slice(0, 10) : "",
      l.type, categoryName(l.category)[1], METHODS[l.method] || "", Number(l.amount) || 0, l.description || "", ...(splitOn() ? [SECTIONS[sectionOfRow(l)] || ""] : [])])), 350);
  showToast("CSV exported / تم تصدير جداول الأعضاء والمالية");
}

// ---------- Plan prices editor ----------
function openPlanPrices(onSaved) {
  const t = i18n.t;
  const prices = planPrices();
  const mod = openModal(`
    <div class="modal-header mb-6">
      <h3 class="font-headline font-bold uppercase tracking-tight text-lg mb-1">💲 Plan Prices / أسعار الباقات</h3>
      <p class="font-arabic text-muted text-sm" dir="rtl">حدّد السعر الافتراضي لكل باقة — يُستخدم تلقائياً عند إضافة عضو</p>
    </div>
    <form id="pricesForm" class="flex flex-col gap-4">
      ${PLANS.map((p) => `
        <div class="field-wrapper">
          <input name="${p.key}" type="number" min="0" step="0.5" value="${prices[p.key] ?? 0}" class="dp-field" dir="ltr" placeholder=" " />
          <label>${p.en} / ${p.ar}</label>
        </div>`).join("")}
      <div class="flex gap-3 pt-2">
        <button type="button" data-close class="btn-secondary flex-1">${t.cancel}</button>
        <button type="submit" class="btn-primary flex-1">${t.save}</button>
      </div>
    </form>`);
  mod.el.querySelector("[data-close]").onclick = mod.close;
  $("#pricesForm", mod.el).addEventListener("submit", (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const next = {};
    PLANS.forEach((p) => { next[p.key] = Number(fd.get(p.key)) || 0; });
    if (!savePlanPrices(next)) return; // access gate opened
    mod.close();
    showToast("Prices saved / تم حفظ الأسعار");
    onSaved && onSaved();
  });
}

function openRenewModal(id) {  const m = store.get("members", id);
  const t = i18n.t;
  const mod = openModal(`
    <h3 class="font-headline font-bold uppercase tracking-tight text-lg mb-1">${t.renew} — ${escapeHtml(m.name)}</h3>
    <p class="font-arabic text-muted text-sm mb-5" dir="rtl">تجديد اشتراك العضو</p>
    <form id="renewForm" class="flex flex-col gap-3">
      <div class="grid grid-cols-2 gap-3">
        <div><label class="text-[10px] uppercase tracking-widest text-muted font-headline">Days / أيام</label>
          <input name="days" type="number" min="1" max="1095" value="30" class="dp-field mt-1" /></div>
        <div><label class="text-[10px] uppercase tracking-widest text-muted font-headline">${t.amount} ($)</label>
          <input name="amount" type="number" min="0" step="0.5" value="${planPrices()[m.plan] ?? m.paidAmount ?? 0}" class="dp-field mt-1" /></div>
        <div><label class="${FIELD_LABEL}">المتبقي عليه ($)</label>
          <input name="due" type="number" min="0" step="any" value="${Number(m.dueAmount) || 0}" class="dp-field mt-1" /></div>
        <div><label class="${FIELD_LABEL}">طريقة الدفع</label><select name="method" class="dp-field mt-1">${methodOptions()}</select></div>
      </div>
      <p class="text-[11px] text-muted font-headline uppercase tracking-widest">${t.renew} — Basis / أساس التجديد</p>
      <div class="flex flex-col gap-2">
        ${paidUntil(m) > Date.now() ? `<button type="button" data-base="expiry" class="py-3 rounded-xl bg-primary-fixed text-black font-headline font-bold uppercase text-sm pressable">${t.renew} — من تاريخ الانتهاء (From expiry)</button>` : ""}
        <button type="button" data-base="today" class="py-3 rounded-xl ${paidUntil(m) > Date.now() ? "border border-primary-fixed text-primary-fixed" : "bg-primary-fixed text-black"} font-headline font-bold uppercase text-sm pressable">${t.renew} — من اليوم (From today)</button>
      </div>
      <div class="flex gap-3 pt-1">
        <button type="button" data-close class="flex-1 py-3 rounded-xl border border-outline-variant text-muted font-bold uppercase text-sm pressable">${t.cancel}</button>
      </div>
    </form>`);
  mod.el.querySelector("[data-close]").onclick = mod.close;
  $("#renewForm", mod.el).addEventListener("click", (e) => {
    const btn = e.target.closest("[data-base]");
    if (!btn) return;
    e.preventDefault();
    const fd = new FormData($("#renewForm", mod.el));
    const days = Number(fd.get("days")) || 30;
    const amount = Number(fd.get("amount")) || 0;
    const base = btn.dataset.base === "today" ? Date.now() : paidUntil(m);
    const saved = store.update("members", id, {
      expiresAt: base + days * DAY, status: m.plan === "trial" ? "trial" : "active", remainingDays: null, frozenAt: null,
      dueAmount: Math.max(0, Number(fd.get("due")) || 0),
    });
    if (!saved) return; // access gate opened — don't claim it renewed
    if (amount > 0) {
      store.insert("ledger", { type: "revenue", amount, description: `Renewal: ${m.name}`, category: "subscriptions",
        method: fd.get("method"), memberId: id, ...(m.trainerId ? { trainerId: m.trainerId } : {}), date: Date.now() });
    }
    mod.close();
    showToast("Renewed / تم التجديد");
  });
}

/* ============================================================
   HARDWARE — simple repair tracker (same theme)
   Flow: add device + repair price -> when fixed press DONE ->
   invoice is auto-deducted and moved to the Ledger.
   ============================================================ */
function viewHardware() {
  const devices = store.here("devices", { shared: true });
  const pending = devices.filter((d) => d.maintenanceStatus !== "completed");
  const done = devices.filter((d) => d.maintenanceStatus === "completed");
  const invoiced = done.reduce((s, d) => s + Number(d.cost || 0), 0);

  screen.innerHTML = `
    <div class="flex items-start justify-between">
      <div>
        <h1 class="font-headline text-3xl tracking-tighter text-on-surface uppercase mb-1">Hardware Status</h1>
        <p class="arabic-sub text-muted text-sm" dir="rtl">حالة الأجهزة والتصليح</p>
      </div>
    </div>

    <!-- slim counters -->
    <div class="grid grid-cols-3 gap-3">
      <div class="bg-surface cyber-border rounded-lg p-4 text-center">
        <p class="text-[10px] uppercase tracking-widest text-muted font-headline">🔧 In Repair</p>
        <p class="font-display font-bold text-3xl text-alert tabular-nums mt-1">${pending.length}</p>
        <p class="arabic-sub text-[10px]" dir="rtl">قيد التصليح</p>
      </div>
      <div class="bg-surface cyber-border rounded-lg p-4 text-center">
        <p class="text-[10px] uppercase tracking-widest text-muted font-headline">✅ Repaired</p>
        <p class="font-display font-bold text-3xl text-primary tabular-nums mt-1">${done.length}</p>
        <p class="arabic-sub text-[10px]" dir="rtl">تم التصليح</p>
      </div>
      <div class="bg-surface cyber-border rounded-lg p-4 text-center">
        <p class="text-[10px] uppercase tracking-widest text-muted font-headline">💵 Total Invoices</p>
        <p class="font-display font-bold text-3xl text-frost-fixed tabular-nums mt-1" dir="ltr">${fmt.money(invoiced)}</p>
      </div>
    </div>

    <button id="addDeviceBtn" class="btn-primary w-full">
      <span class="material-symbols-outlined text-[20px]">add</span> إضافة جهاز للتصليح / Add device
    </button>

    <!-- device list -->
    <div class="bg-surface cyber-border rounded-xl p-4 fade-up">
      <div class="flex items-center justify-between mb-3">
        <h2 class="font-headline font-bold uppercase tracking-tight">Devices / الأجهزة</h2>
        <span class="text-[10px] uppercase tracking-widest text-muted font-headline">${pending.length} in repair / قيد التصليح</span>
      </div>
      ${devices.length ? `
        <div class="flex flex-col gap-2">
          ${devices.map((d) => `
            <div class="flex items-center justify-between gap-3 border border-outline-variant rounded-lg px-4 py-3">
              <div class="min-w-0 flex-1">
                <p class="font-headline font-bold truncate">${escapeHtml(d.name)}</p>
                ${d.issue ? `<p class="text-xs text-muted truncate">${escapeHtml(d.issue)}</p>` : ""}
                <p class="text-xs text-muted font-mono" dir="ltr">${fmt.money(Number(d.cost) || 0)}</p>
              </div>
              <button data-dev-edit="${d.id}" aria-label="تعديل / Edit" title="تعديل / Edit" class="w-10 h-10 shrink-0 flex items-center justify-center text-muted hover:text-primary"><span class="material-symbols-outlined text-lg">edit</span></button>
              ${d.maintenanceStatus === "completed"
                ? `<span class="text-[10px] font-headline uppercase tracking-widest text-primary whitespace-nowrap">✓ Repaired / تم</span>`
                : `<button data-done="${d.id}" class="px-3 py-2.5 rounded-lg bg-primary-fixed text-black font-headline font-bold uppercase text-[11px] tracking-wide neon-shadow pressable whitespace-nowrap">DONE / تم</button>`}
            </div>`).join("")}
        </div>` : `<p class="text-center text-muted py-6" dir="rtl">ما في أجهزة قيد التصليح. لما يتعطل جهاز، ضيفه هون وسجل تكلفة تصليحه.</p>`}
    </div>`;
  $("#addDeviceBtn").onclick = () => openDeviceModal();
  screen.querySelectorAll("[data-dev-edit]").forEach((btn) => {
    btn.onclick = () => openDeviceModal(btn.dataset.devEdit);
  });
  screen.querySelectorAll("[data-done]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const d = store.get("devices", btn.dataset.done);
      if (!d) return;
      const ok = await confirmDialog({
        titleEn: "Mark as repaired?",
        titleAr: "تأكيد إنهاء التصليح — تُخصم الفاتورة من المالية",
        confirmText: "DONE",
      });
      if (ok) markRepaired(d);
    });
  });
}

function openDeviceModal(id = null) {
  const d = id ? store.get("devices", id) : null;
  const t = i18n.t;
  const mod = openModal(`
    <h3 class="font-headline font-bold uppercase tracking-tight text-lg mb-1">${d ? "تعديل جهاز / Edit device" : "إضافة جهاز / Add device"}</h3>
    <p class="font-arabic text-muted text-sm mb-5" dir="rtl">لما تخلص التصليح، اضغط "تم" وبتنخصم التكلفة من المالية تلقائياً.</p>
    <form id="deviceForm" class="flex flex-col gap-3">
      <div><label class="text-[10px] uppercase tracking-widest text-muted font-headline">اسم الجهاز / Device</label>
        <input name="name" required maxlength="80" value="${escapeHtml(d?.name || "")}" class="dp-field mt-1" placeholder="جهاز مشي 2" /></div>
      <div><label class="text-[10px] uppercase tracking-widest text-muted font-headline">العطل / Issue</label>
        <input name="issue" maxlength="160" value="${escapeHtml(d?.issue || "")}" class="dp-field mt-1" placeholder="السير بده تغيير" /></div>
      <div><label class="text-[10px] uppercase tracking-widest text-muted font-headline">تكلفة التصليح ($) / Repair cost</label>
        <input name="cost" type="number" min="0" step="0.5" value="${d ? Number(d.cost) || 0 : ""}" class="dp-field mt-1" placeholder="0" /></div>
      ${sectionField(d ? d.gender : section())}
      <div class="flex gap-3 pt-1">
        ${d ? `<button type="button" data-del class="btn-alert flex-1">${t.delete}</button>` : ""}
        <button type="submit" class="btn-primary flex-1">${t.save}</button>
      </div>
    </form>`);
  $("#deviceForm", mod.el).addEventListener("submit", (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const data = { name: sanitizeName(String(fd.get("name") || "")), issue: String(fd.get("issue") || "").trim(), cost: Number(fd.get("cost")) || 0, ...sectionOf(fd) };
    if (!data.name) { showToast("اكتب اسم الجهاز / Enter a device name", "err"); return; }
    const saved = d ? store.update("devices", id, data) : store.insert("devices", { ...data, maintenanceStatus: "in-repair" });
    if (!saved) return; // access gate opened
    mod.close();
    showToast("تم الحفظ / Saved");
  });
  mod.el.querySelector("[data-del]")?.addEventListener("click", async () => {
    mod.close();
    const ok = await confirmDialog({ titleEn: "Delete this device?", titleAr: "حذف هذا الجهاز؟", confirmText: "Delete", danger: true });
    if (ok) { store.remove("devices", id); showToast("تم الحذف / Deleted"); }
  });
}

// Completes a repair: marks device + pushes its invoice to the Ledger as an expense
function markRepaired(d) {
  const cost = Number(d.cost || 0);
  let ledgerId = d.ledgerId || null;
  if (cost > 0 && !ledgerId) {
    const tx = store.insert("ledger", {
      type: "expense",
      amount: cost,
      description: `Repair: ${d.name}`,
      category: "maintenance",
      method: "cash",
      ...(splitOn() ? { gender: d.gender || "" } : {}),
      date: Date.now(),
    });
    // null = the access gate refused the write (read-only / locked)
    ledgerId = tx ? tx.id : null;
  }
  const saved = store.update("devices", d.id, {
    maintenanceStatus: "completed",
    repairedAt: Date.now(),
    ...(ledgerId ? { ledgerId } : {}),
  });
  if (saved) showToast("✅ Repaired — invoice added to Ledger / تم التصليح وأُضيفت الفاتورة للمالية");
}

/* ============================================================
   LEDGER  (docs/design/ledger_v2) — month-filtered finance
   ============================================================ */
let ledgerOffset = 0;
// Ledger v2 table state — chip filter, description search, visible rows
let ledgerFilter = "all"; // "all" | "revenue" | "expense"
let ledgerQuery = "";     // case-insensitive match on l.description
let ledgerShown = 15;     // rows visible; "Show more" adds 15

function viewLedger() {
  // Selected month (offset from current month)
  const base = new Date(); base.setDate(1); base.setHours(0, 0, 0, 0); base.setMonth(base.getMonth() + (ledgerOffset || 0));
  const everyRow = store.all("ledger"); // what a trainer or a bill was already paid
  const ledgerAll = store.here("ledger");
  const s = monthSummary(ledgerAll, ledgerOffset || 0);
  const ledger = s.rows;

  // Ledger v2: apply the chip filter + description search to the month's rows
  const q = ledgerQuery.trim().toLowerCase();
  const filtered = ledger.filter((l) =>
    (ledgerFilter === "all" || l.type === ledgerFilter) &&
    (!q || `${l.description || ""} ${categoryName(l.category).join(" ")}`.toLowerCase().includes(q)))
    .sort((a, b) => b.date - a.date);
  const f = totals(filtered); // for the table footer

  // Quick-jump options: last 12 months (numbered)
  let jumpOptions = "";
  for (let o = 0; o >= Math.min(-11, ledgerOffset || 0); o--) {
    const d = new Date(); d.setDate(1); d.setMonth(d.getMonth() + o);
    jumpOptions += `<option value="${o}" ${o === (ledgerOffset || 0) ? "selected" : ""}>${d.getMonth() + 1} · ${d.getFullYear()}</option>`;
  }

  // ---- What has to be paid now: salaries and fixed bills (current real month) ----
  const due = store.here("trainers").filter((t) => !trainerStatus(t).active && !trainerStatus(t).ended);
  const dueTotal = due.reduce((sum, t) => sum + salaryOwed(t, everyRow).amount, 0);
  const dueBanner = due.length ? `
    <div class="bg-alert/10 border border-alert/40 rounded-lg p-4 flex flex-wrap items-center justify-between gap-3">
      <div class="min-w-0">
        <p class="font-headline text-sm text-alert uppercase tracking-wide">⏰ Salaries due / رواتب مستحقة</p>
        <p class="text-xs text-muted mt-1" dir="rtl">${due.map((t) => `${escapeHtml(t.name)} (${fmt.money(salaryOwed(t, everyRow).amount)})`).join(" · ")} — الإجمالي بعد خصم السلف: ${fmt.money(dueTotal)}</p>
      </div>
      <button id="payAllBtn" class="shrink-0 bg-primary text-black font-headline font-bold uppercase tracking-widest text-xs px-4 py-2.5 rounded-xl hover:bg-white active:scale-95 transition-all">دفع الكل / Pay all</button>
    </div>` : "";

  const unpaid = unpaidBills(store.here("bills"), everyRow);
  const owing = debtors(store.here("members"));
  const debtTotal = owing.reduce((sum, m) => sum + Number(m.dueAmount), 0);
  const balance = totals(ledgerAll).net;

  // Change against the month before. For expenses, going up is the bad direction.
  const change = (now, before, upIsGood) => {
    const pct = changePct(now, before);
    if (pct === null) return "";
    const good = pct === 0 || (pct > 0) === upIsGood;
    return `<p class="text-[11px] mt-1 ${good ? "text-primary" : "text-alert"}" dir="rtl"><span dir="ltr">${pct > 0 ? "+" : ""}${pct}%</span> عن الشهر السابق</p>`;
  };
  const bigBox = (icon, en, ar, value, border, color, note) => `
    <div class="bg-surface cyber-border rounded-lg p-4 md:p-5 hover:bg-surface-hover transition-colors border-t-2 ${border}">
      <p class="font-body font-semibold text-xs text-muted uppercase tracking-[1px] leading-tight flex flex-col gap-0.5">
        <span class="flex items-center gap-1.5"><span class="material-symbols-outlined text-[15px]" style="font-variation-settings:'FILL' 1;">${icon}</span>${en}</span><span dir="rtl" class="font-arabic">${ar}</span>
      </p>
      <p class="font-display font-bold text-3xl md:text-4xl tabular-nums ${color} mt-2"><span dir="ltr">${fmt.money(value)}</span></p>
      ${note}
    </div>`;
  const smallBox = (en, ar, value, color) => `
    <div class="bg-surface-container rounded-lg p-3">
      <p class="text-[10px] text-muted uppercase tracking-widest leading-tight">${en}<br/><span class="font-arabic normal-case">${ar}</span></p>
      <p class="font-headline font-bold text-lg tabular-nums mt-1 ${color}"><span dir="ltr">${fmt.money(value)}</span></p>
    </div>`;
  const breakdown = (rows, total, bar) => rows.map(([key, amount]) => {
    const pct = total > 0 ? Math.round((amount / total) * 100) : 0;
    return `
      <div>
        <div class="flex justify-between gap-2 text-xs">
          <span class="font-arabic">${escapeHtml(categoryName(key)[1])}</span>
          <span class="tabular-nums" dir="ltr">${fmt.money(amount)} · ${pct}%</span>
        </div>
        <div class="h-1.5 rounded-full bg-surface-container-highest mt-1 overflow-hidden"><div class="h-full rounded-full ${bar}" style="width:${pct}%"></div></div>
      </div>`;
  }).join("") || `<p class="text-xs text-muted">لا يوجد هذا الشهر</p>`;

  const fridge = fridgeAccount(ledger);
  const history = monthlyHistory(ledgerAll, 6, ledgerOffset || 0);
  const top = Math.max(1, ...history.flatMap((h) => [h.revenue, h.expenses]));
  const column = (value, cls) => `<div class="w-3 rounded-t ${cls}" style="height:${value > 0 ? Math.max(2, (value / top) * 100) : 0}%"></div>`;
  const action = (id, icon, label) => `
    <button id="${id}" class="bg-surface-container-high border border-outline-variant text-muted hover:text-primary hover:border-primary px-4 min-h-[44px] rounded-xl transition-all active:scale-95 flex items-center gap-1.5 text-xs font-bold">
      <span class="material-symbols-outlined">${icon}</span> ${label}
    </button>`;

  screen.innerHTML = `
  ${sharedNote()}
  ${dueBanner}

  <!-- Month selector -->
  <div class="bg-surface-container cyber-border rounded-lg p-3 flex justify-between items-center gap-2">
    <button id="ledPrev" aria-label="الشهر السابق / Previous month" class="p-2 text-muted hover:text-primary transition-colors active:scale-95"><span class="material-symbols-outlined">chevron_left</span></button>
    <div class="flex items-center gap-2 min-w-0">
      <span class="material-symbols-outlined text-primary">calendar_month</span>
      <select id="ledJump" aria-label="الشهر / Month" class="bg-transparent border-none text-center font-headline font-bold tracking-widest focus:outline-none cursor-pointer max-w-[240px]">
        ${jumpOptions}
      </select>
    </div>
    <button id="ledNext" aria-label="الشهر التالي / Next month" class="p-2 text-muted hover:text-primary transition-colors active:scale-95 ${(ledgerOffset || 0) >= 0 ? "invisible" : ""}"><span class="material-symbols-outlined">chevron_right</span></button>
  </div>

  <!-- The three big boxes -->
  <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
    ${bigBox("trending_up", "Revenue", "الإيرادات", s.revenue, "border-t-primary/70", "text-primary", change(s.revenue, s.previous.revenue, true))}
    ${bigBox("trending_down", "Expenses", "المصروفات", s.expenses, "border-t-alert/70", "text-alert", change(s.expenses, s.previous.expenses, false))}
    ${bigBox("savings", "Net profit", "صافي الربح", s.net, "border-t-white/70", s.net >= 0 ? "text-white" : "text-alert", change(s.net, s.previous.net, true))}
  </div>
  <div class="grid grid-cols-3 gap-3">
    ${smallBox("Balance", "رصيد كل الحركات", balance, balance >= 0 ? "text-white" : "text-alert")}
    ${smallBox("Debts", "ديون على الأعضاء", debtTotal, debtTotal > 0 ? "text-accent" : "text-white")}
    ${smallBox("Year net", `صافي ${base.getFullYear()}`, s.year.net, s.year.net >= 0 ? "text-white" : "text-alert")}
  </div>

  <!-- Quick actions -->
  <div class="flex flex-wrap gap-3">
    <button id="addTxBtn" class="flex-1 min-w-[140px] bg-primary text-black font-headline font-bold uppercase tracking-widest text-sm px-5 py-3 rounded-xl hover:bg-white active:scale-95 transition-all flex items-center justify-center gap-2">
      <span class="material-symbols-outlined text-[20px]" style="font-variation-settings:'FILL' 1;">add_card</span> NEW / <span class="font-arabic normal-case">حركة جديدة</span>
    </button>
    <button id="statementBtn" class="flex-1 min-w-[200px] bg-surface-container-high border border-primary text-primary font-bold text-sm px-5 py-3 rounded-xl active:scale-95 transition-all flex items-center justify-center gap-2" dir="rtl">
      <span class="material-symbols-outlined text-[20px]">receipt_long</span> القائمة المالية الكاملة
    </button>
    ${action("billsBtn", "event_repeat", "مصاريف ثابتة")}
    ${action("pricesBtn", "sell", "الأسعار")}
    ${action("reportsBtn", "insights", "التقارير")}
    ${action("printMonthBtn", "print", "طباعة")}
  </div>

  ${unpaid.length ? `
  <section class="bg-surface cyber-border rounded-lg p-4 flex flex-col gap-2" dir="rtl">
    <h3 class="font-headline font-bold text-sm">🧾 مصاريف ثابتة لم تُدفع هذا الشهر</h3>
    ${unpaid.map((b) => `
      <div class="flex items-center justify-between gap-3 border-t border-outline-variant/50 pt-2">
        <div class="min-w-0">
          <p class="text-sm truncate">${escapeHtml(b.name)} — <span class="tabular-nums" dir="ltr">${fmt.money(b.amount)}</span></p>
          <p class="text-[11px] ${b.overdue ? "text-alert" : "text-muted"}">${b.overdue ? "متأخر منذ" : "يستحق"} ${fmt.date(b.dueAt)}</p>
        </div>
        <button data-pay-bill="${escapeHtml(b.id)}" class="btn-secondary text-xs px-4 py-2 shrink-0">دفع</button>
      </div>`).join("")}
  </section>` : ""}

  ${owing.length ? `
  <section class="bg-surface cyber-border rounded-lg p-4 flex flex-col gap-2" dir="rtl">
    <h3 class="font-headline font-bold text-sm">💳 ديون على الأعضاء (${owing.length})</h3>
    <div class="flex flex-col gap-2 max-h-[260px] overflow-y-auto">
    ${owing.map((m) => `
      <div class="flex items-center justify-between gap-3 border-t border-outline-variant/50 pt-2">
        <div class="min-w-0">
          <p class="text-sm truncate">${escapeHtml(m.name)}</p>
          <p class="text-[11px] text-accent tabular-nums"><span dir="ltr">${fmt.money(m.dueAmount)}</span></p>
        </div>
        <button data-collect="${escapeHtml(m.id)}" class="btn-secondary text-xs px-4 py-2 shrink-0">تحصيل</button>
      </div>`).join("")}
    </div>
  </section>` : ""}

  <!-- Last six months -->
  <section class="bg-surface cyber-border rounded-lg p-4" dir="rtl">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <h3 class="font-headline font-bold text-sm">مقارنة آخر 6 شهور</h3>
      <p class="text-[11px] text-muted flex gap-3"><span><span class="inline-block w-2 h-2 rounded-sm bg-primary"></span> إيرادات</span><span><span class="inline-block w-2 h-2 rounded-sm bg-alert"></span> مصروفات</span><span>الرقم = الصافي</span></p>
    </div>
    <div class="grid grid-cols-6 gap-2 mt-4" dir="ltr">
      ${history.map((h) => `
        <div class="text-center min-w-0" title="+${fmt.money(h.revenue)} / -${fmt.money(h.expenses)}">
          <div class="h-24 flex items-end justify-center gap-1">${column(h.revenue, "bg-primary")}${column(h.expenses, "bg-alert")}</div>
          <p class="text-[10px] text-muted mt-1">${new Date(h.start).getMonth() + 1}/${String(new Date(h.start).getFullYear()).slice(2)}</p>
          <p class="text-[10px] tabular-nums truncate ${h.net >= 0 ? "text-white" : "text-alert"}">${fmt.money(Math.round(h.net))}</p>
        </div>`).join("")}
    </div>
  </section>

  <!-- Where the money comes from and goes -->
  <div class="grid grid-cols-1 md:grid-cols-3 gap-3" dir="rtl">
    <section class="bg-surface cyber-border rounded-lg p-4 flex flex-col gap-3">
      <h3 class="font-headline font-bold text-sm">مصادر الإيرادات</h3>${breakdown(s.revenueBy, s.revenue, "bg-primary")}
    </section>
    <section class="bg-surface cyber-border rounded-lg p-4 flex flex-col gap-3">
      <h3 class="font-headline font-bold text-sm">توزيع المصاريف</h3>${breakdown(s.expenseBy, s.expenses, "bg-alert")}
    </section>
    <section class="bg-surface cyber-border rounded-lg p-4 flex flex-col gap-2">
      <h3 class="font-headline font-bold text-sm">الصافي حسب طريقة الدفع</h3>
      ${s.methodBy.map(([key, amount]) => `
        <div class="flex justify-between text-xs"><span class="font-arabic">${METHODS[key] || "غير محدد"}</span><span class="tabular-nums" dir="ltr">${fmt.money(amount)}</span></div>`).join("") || `<p class="text-xs text-muted">لا يوجد هذا الشهر</p>`}
    </section>
  </div>

  <!-- The fridge: drinks sold, stock bought, what is left -->
  <section id="fridgeBox" class="bg-surface cyber-border rounded-lg p-4 font-arabic" dir="rtl">
    <div class="flex items-center justify-between gap-3">
      <h3 class="font-headline font-bold text-lg">🥤 حساب الثلاجة والمشاريب</h3>
      <p class="text-xs text-muted">شهر ${base.getMonth() + 1}/${base.getFullYear()}</p>
    </div>
    <div class="grid grid-cols-3 gap-2 my-4 text-center">
      ${[["البيع", fridge.sold, ""], ["شراء البضاعة", fridge.stock, "text-alert"], [fridge.profit >= 0 ? "الربح" : "خسارة", fridge.profit, fridge.profit >= 0 ? "" : "text-alert"]].map(([name, value, cls]) => `
        <div class="bg-surface-container rounded-lg p-3"><p class="text-[11px] text-muted">${name}</p><p class="font-headline font-bold text-lg tabular-nums mt-1 ${cls}"><span dir="ltr">${fmt.money(value)}</span></p></div>`).join("")}
    </div>
    ${ledgerOffset ? "" : `<p class="text-xs text-muted mb-3">بيع اليوم: <b dir="ltr" class="text-white">${fmt.money(fridge.today)}</b></p>`}
    <div class="grid grid-cols-2 gap-2">
      <button id="fridgeSell" class="btn-primary min-h-[48px]">+ بيع مشاريب</button>
      <button id="fridgeBuy" class="btn-secondary min-h-[48px]">+ شراء بضاعة</button>
    </div>
  </section>

  <!-- Transactions -->
  <section class="flex flex-col gap-2">
    <h3 class="font-headline font-bold uppercase tracking-tight text-sm px-1">Live Ledger <br/><span class="arabic-sub text-muted inline-block">حركات الشهر المحدد — اضغط أي حركة لتعديلها أو حذفها</span></h3>

    <!-- Filter chips + search (Ledger v2) -->
    <div class="flex flex-wrap items-center gap-2">
      <button type="button" class="dp-chip ${ledgerFilter === "all" ? "dp-chip-active" : ""}" data-ledger-filter="all">All / الكل</button>
      <button type="button" class="dp-chip ${ledgerFilter === "revenue" ? "dp-chip-active" : ""}" data-ledger-filter="revenue">Income / إيرادات</button>
      <button type="button" class="dp-chip ${ledgerFilter === "expense" ? "dp-chip-active" : ""}" data-ledger-filter="expense">Expenses / مصاريف</button>
      <input id="ledSearch" class="dp-field flex-1 min-w-[170px]" placeholder="🔍 بحث بالبيان أو التصنيف / Search…" value="${escapeHtml(ledgerQuery)}" />
    </div>

    <!-- Transactions table (filtered) -->
    <div class="glass-card rounded-2xl overflow-hidden">
      ${filtered.length ? `
      <div class="overflow-x-auto">
        <table class="dp-table">
          <thead>
            <tr>
              <th>البيان / Description</th>
              <th class="dp-hide-sm">التصنيف / Category</th>
              <th class="dp-hide-sm">التاريخ / Date</th>
              <th class="dp-hide-sm">النوع / Type</th>
              <th class="num">المبلغ / Amount</th>
            </tr>
          </thead>
          <tbody>${filtered.slice(0, ledgerShown).map(txRowTable).join("")}</tbody>
        </table>
      </div>
      <div class="dp-total-row" dir="rtl">
        <span><span class="text-primary font-bold" dir="ltr">+${fmt.money(f.revenue)}</span> <span class="font-arabic">داخلة</span> / In</span>
        <span><span class="text-alert font-bold" dir="ltr">-${fmt.money(f.expenses)}</span> <span class="font-arabic">خارجة</span> / Out</span>
        <span><span class="${f.net >= 0 ? "text-white" : "text-alert"} font-bold" dir="ltr">${f.net >= 0 ? "+" : ""}${fmt.money(f.net)}</span> <span class="font-arabic">الصافي</span> / Net</span>
      </div>
      <div class="border-t border-outline-variant/50 px-4 py-2.5 flex flex-col items-center gap-2">
        <p class="text-[11px] text-muted font-label tracking-wide">${filtered.length} من ${ledger.length} حركة / ${filtered.length} of ${ledger.length} entries</p>
        ${filtered.length > ledgerShown ? `<button id="ledMore" class="w-full py-2.5 rounded-xl border border-outline-variant bg-surface-container-high text-muted hover:text-primary hover:border-primary text-xs font-headline font-bold uppercase tracking-widest transition-all active:scale-95">عرض المزيد (+15) / Show more</button>` : ""}
      </div>` : `<p class="text-center text-muted py-8 text-sm">${ledger.length ? "ما في حركات مطابقة بهالشهر / No matching transactions this month" : "📭 ما في حركات بهالشهر / No transactions this month"}</p>`}
    </div>
  </section>

  ${sectionSummary(ledger, `شهر ${base.getMonth() + 1}/${base.getFullYear()}`)}`;

  wireSectionBar(screen);
  $("#ledPrev").onclick = () => { ledgerOffset = (ledgerOffset || 0) - 1; ledgerShown = 15; viewLedger(); };
  $("#ledNext").onclick = () => { ledgerOffset = Math.min(0, (ledgerOffset || 0) + 1); ledgerShown = 15; viewLedger(); };
  $("#ledJump").onchange = (e) => { ledgerOffset = Number(e.target.value); ledgerShown = 15; viewLedger(); };
  $("#addTxBtn").onclick = () => openTxModal();
  // Everything but the amount is filled in already.
  const fridgeTx = (preset) => { openTxModal(null, preset); $("#txForm")?.elements.amount.focus(); };
  $("#fridgeSell").onclick = () => fridgeTx({ type: "revenue", category: "fridge", description: "بيع مشاريب" });
  $("#fridgeBuy").onclick = () => fridgeTx({ type: "expense", category: "fridge-stock", description: "بضاعة للثلاجة" });
  $("#statementBtn").onclick = () => show("statement");
  $("#billsBtn").onclick = openBillsModal;
  $("#pricesBtn").onclick = () => openPlanPrices();
  $("#reportsBtn").onclick = () => show("reports");
  $("#printMonthBtn").onclick = () => printMonthlyReport(ledgerOffset || 0);
  $("#payAllBtn")?.addEventListener("click", async () => {
    const ok = await confirmDialog({
      titleEn: `Pay ${due.length} salaries — ${fmt.money(dueTotal)}?`,
      titleAr: `تسجيل دفع ${due.length} راتب بقيمة ${fmt.money(dueTotal)}؟`,
    });
    if (ok && due.filter((t) => payTrainer(t, { silent: true })).length) {
      showToast(`Paid ${due.length} salaries — ${fmt.money(dueTotal)} / تم دفع الرواتب`);
    }
  });
  screen.querySelectorAll("[data-pay-bill]").forEach((b) => {
    b.onclick = () => {
      const bill = store.get("bills", b.dataset.payBill);
      if (bill) openTxModal(null, { type: "expense", amount: bill.amount, description: bill.name, category: bill.category, billId: bill.id, gender: bill.gender || "" });
    };
  });
  screen.querySelectorAll("[data-collect]").forEach((b) => { b.onclick = () => openCollectModal(b.dataset.collect); });
  screen.querySelectorAll("[data-tx]").forEach((r) => { r.onclick = () => openTxModal(r.dataset.tx); });

  // Filter chips / search / show-more (Ledger v2 table)
  screen.querySelectorAll("[data-ledger-filter]").forEach((b) => {
    b.onclick = () => { ledgerFilter = b.dataset.ledgerFilter; ledgerShown = 15; viewLedger(); };
  });
  $("#ledSearch").oninput = (e) => {
    ledgerQuery = e.target.value;
    viewLedger();
    // The re-render replaced the input — restore focus + caret so typing flows
    const again = $("#ledSearch");
    again.focus();
    again.setSelectionRange(again.value.length, again.value.length);
  };
  const ledMore = $("#ledMore");
  if (ledMore) ledMore.onclick = () => { ledgerShown += 15; viewLedger(); };
}

const FIELD_LABEL = "text-[10px] uppercase tracking-widest text-muted font-headline";
const roundMoney = (n) => Math.round(n * 100) / 100;
const isoDay = (ts) => new Date(ts).toLocaleDateString("en-CA");
// A row dated today keeps the time of day; any other day gets noon.
const dayToTs = (day) => (day === isoDay(Date.now()) ? Date.now() : new Date(`${day}T12:00:00`).getTime());
function methodOptions(selected = "cash") {
  return Object.entries(METHODS)
    .map(([key, ar]) => `<option value="${key}" ${key === selected ? "selected" : ""}>${ar}</option>`).join("");
}

// A member pays (part of) what they owe.
function openCollectModal(memberId) {
  const m = store.get("members", memberId);
  if (!m) return;
  const owed = Number(m.dueAmount) || 0;
  const mod = openModal(`
    <h3 class="font-headline font-bold text-lg mb-1">💳 تحصيل دين — ${escapeHtml(m.name)}</h3>
    <p class="text-muted text-sm mb-5" dir="rtl">المتبقي عليه: <b class="text-accent" dir="ltr">${fmt.money(owed)}</b></p>
    <form id="collectForm" class="flex flex-col gap-3">
      <div class="grid grid-cols-2 gap-3">
        <div><label class="${FIELD_LABEL}">المبلغ المدفوع ($)</label>
          <input name="amount" type="number" min="0.01" max="${owed}" step="any" value="${owed}" required class="dp-field mt-1" dir="ltr"/></div>
        <div><label class="${FIELD_LABEL}">طريقة الدفع</label><select name="method" class="dp-field mt-1">${methodOptions()}</select></div>
      </div>
      <button type="submit" class="btn-primary">تسجيل الدفعة / Save</button>
    </form>`);
  $("#collectForm", mod.el).addEventListener("submit", (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const amount = Number(fd.get("amount"));
    if (!(amount > 0) || amount > owed) return;
    if (!store.update("members", memberId, { dueAmount: roundMoney(owed - amount) })) return; // access gate opened
    store.insert("ledger", {
      type: "revenue", amount, description: `Debt payment: ${m.name} / سداد دين: ${m.name}`, category: "subscriptions",
      method: fd.get("method"), memberId, debt: true, ...(m.trainerId ? { trainerId: m.trainerId } : {}), date: Date.now(),
    });
    mod.close();
    showToast("Payment saved / تم تسجيل الدفعة");
  });
}

// Rent, electricity, internet… The page reminds the owner until each is paid.
function openBillsModal() {
  const bills = store.here("bills");
  const cats = Object.keys(CATEGORIES.expense).filter((c) => !AUTO_CATEGORIES.includes(c));
  const mod = openModal(`
    <h3 class="font-headline font-bold text-lg mb-1">🧾 مصاريف ثابتة كل شهر</h3>
    <p class="text-muted text-sm mb-5" dir="rtl">مثل الإيجار والكهرباء. التطبيق يذكّرك فيها كل شهر حتى تدفعها.</p>
    <div class="flex flex-col gap-2 mb-5" dir="rtl">
      ${bills.length ? bills.map((b) => `
        <div class="flex items-center justify-between gap-3 bg-surface-container rounded-xl p-3">
          <div class="min-w-0"><p class="text-sm truncate">${escapeHtml(b.name)}</p>
            <p class="text-[11px] text-muted"><span dir="ltr">${fmt.money(b.amount)}</span> · ${escapeHtml(categoryName(b.category)[1])} · يوم ${Number(b.day) || 1}</p></div>
          <button data-del-bill="${escapeHtml(b.id)}" aria-label="حذف / Delete" class="w-10 h-10 shrink-0 flex items-center justify-center text-muted hover:text-alert"><span class="material-symbols-outlined text-lg">delete</span></button>
        </div>`).join("") : `<p class="text-xs text-muted text-center py-2">ما في مصاريف ثابتة بعد</p>`}
    </div>
    <form id="billForm" class="flex flex-col gap-3" dir="rtl">
      <div><label class="${FIELD_LABEL}">الاسم</label><input name="name" required maxlength="60" class="dp-field mt-1" placeholder="إيجار النادي" /></div>
      <div class="grid grid-cols-2 gap-3">
        <div><label class="${FIELD_LABEL}">المبلغ ($)</label><input name="amount" type="number" min="0.01" step="any" required class="dp-field mt-1" dir="ltr"/></div>
        <div><label class="${FIELD_LABEL}">يوم الدفع</label><input name="day" type="number" min="1" max="31" value="1" required class="dp-field mt-1" dir="ltr"/></div>
      </div>
      <div><label class="${FIELD_LABEL}">التصنيف</label><select name="category" class="dp-field mt-1">${cats.map((c) => `<option value="${c}">${categoryName(c)[1]}</option>`).join("")}</select></div>
      ${sectionField(section())}
      <button type="submit" class="btn-primary">إضافة / Add</button>
    </form>`);
  $("#billForm", mod.el).addEventListener("submit", (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const name = String(fd.get("name")).trim();
    if (!name) return;
    if (!store.insert("bills", { name, amount: Number(fd.get("amount")), day: Number(fd.get("day")) || 1, category: fd.get("category"), ...sectionOf(fd) })) return;
    mod.close();
    openBillsModal();
  });
  mod.el.querySelectorAll("[data-del-bill]").forEach((b) => {
    b.onclick = async () => {
      mod.close();
      const ok = await confirmDialog({ titleEn: "Delete this monthly bill?", titleAr: "حذف المصروف الثابت؟ الدفعات المسجلة سابقاً تبقى في السجل", confirmText: "Delete", danger: true });
      if (ok) store.remove("bills", b.dataset.delBill);
      openBillsModal();
    };
  });
}

// ---- Trainers: pay / CRUD / monthly reminders ----
function payTrainer(t, { silent = false } = {}) {
  if (t.contractEnd && Date.now() > t.contractEnd) {
    showToast("Contract ended — extend it first via Edit / انتهى عقده، عدّل تاريخ النهاية أولاً", "err");
    return false;
  }
  // Advances were already paid out, so they come off the salary.
  const { amount, advances, carry } = salaryOwed(t, store.all("ledger"));
  const now = Date.now();
  if (!store.update("trainers", t.id, { lastPaidAt: now, advanceCarry: carry })) return false; // access gate opened
  if (amount > 0) {
    store.insert("ledger", {
      type: "expense",
      amount,
      description: `Salary: ${t.name} / راتب: ${t.name}`,
      category: "salary",
      method: "cash",
      trainerId: t.id,
      date: now,
      paidAt: now, prevPaidAt: t.lastPaidAt ?? null, prevCarry: Number(t.advanceCarry) || 0, // to undo it on delete
    });
  }
  if (!silent) showToast(`${t.name}: ${fmt.money(amount)} — تم دفع الراتب${advances > 0 ? " بعد خصم السلف" : ""}`);
  return true;
}

// Full trainer file: work dates + dedicated payment history + advances (سلف)
function openTrainerDetails(id) {
  const t = store.get("trainers", id);
  if (!t) return;
  const ledger = store.all("ledger");
  const mine = (l) => l && (l.trainerId === id || (!l.trainerId && typeof l.description === "string" && l.description.includes(t.name)));
  const money = ledger.filter((l) => l.type === "expense" && (l.category === "salary" || l.category === "advance") && mine(l)).sort((a, b) => b.date - a.date);
  const salaries = money.filter((l) => l.category === "salary");
  const advances = money.filter((l) => l.category === "advance");
  const totalPaid = money.reduce((s, p) => s + Number(p.amount || 0), 0);

  // This month: how much he already took (salary + advances)
  const mStart = new Date(); mStart.setDate(1); mStart.setHours(0, 0, 0, 0);
  const thisMonth = money.filter((l) => l.date >= mStart.getTime());
  const tookThisMonth = thisMonth.reduce((s, p) => s + Number(p.amount || 0), 0);
  const st = trainerStatus(t);
  const paidThisMonth = thisMonth.some((l) => l.category === "salary") || (t.lastPaidAt && t.lastPaidAt >= mStart.getTime());
  const owed = salaryOwed(t, ledger); // the next payment, advances taken off
  const lastAdvance = advances[0] || null;
  const lastSalary = salaries[0] || null;

  const mod = openModal(`
    <div class="flex items-center justify-between mb-1">
      <h3 class="font-headline font-bold uppercase tracking-tight text-lg">👤 ${escapeHtml(t.name)}</h3>
      <span class="text-primary font-headline font-bold" dir="ltr">${fmt.money(t.salary)}/mo</span>
    </div>
    <p class="font-arabic text-muted text-sm mb-5" dir="rtl">الملف المالي الكامل — رواتب وسلف</p>

    <!-- This month status -->
    <div class="rounded-xl p-4 mb-4 ${paidThisMonth ? "bg-primary/10 border border-primary/30" : "bg-alert/10 border border-alert/40"}">
      <div class="flex items-center justify-between gap-3">
        <div>
          <p class="font-headline font-bold text-sm ${paidThisMonth ? "text-primary" : "text-alert"}">${paidThisMonth ? "✅ اتدفع له هذا الشهر" : "⏰ لسا ما اتدفع له هذا الشهر"}</p>
          <p class="text-xs text-muted mt-1">أخد هذا الشهر: <b class="text-on-surface" dir="ltr">${fmt.money(tookThisMonth)}</b> ${st.until ? ` • الدفعة الجاية: ${fmt.date(st.until, currentLang())}` : ""}</p>
          <p class="text-xs mt-1 ${owed.carry > 0 ? "text-accent" : "text-muted"}">${owed.carry > 0
            ? `⚠️ سلفه أكثر من راتبه بـ <b dir="ltr">${fmt.money(owed.carry)}</b> — تُخصم من الراتب اللي بعده`
            : `الراتب الجاي بعد خصم السلف: <b class="text-primary" dir="ltr">${fmt.money(owed.amount)}</b>`}</p>
        </div>
        ${!paidThisMonth ? `<button id="payNowBtn" class="bg-primary text-black text-xs font-bold px-3 py-2 rounded-lg active:scale-95">ادفع الآن 💵</button>` : ""}
      </div>
    </div>

    <div class="grid grid-cols-2 gap-3 text-sm mb-5">
      <div class="bg-surface-container rounded-xl p-3">
        <p class="text-[10px] uppercase tracking-widest text-muted mb-1">Last salary / آخر دفعة</p>
        <p class="font-headline">${lastSalary ? `${fmt.date(lastSalary.date, currentLang())} (${fmt.money(lastSalary.amount)})` : "لم يُدفع بعد"}</p>
      </div>
      <div class="bg-surface-container rounded-xl p-3">
        <p class="text-[10px] uppercase tracking-widest text-muted mb-1">Last advance / آخر سلفة</p>
        <p class="font-headline">${lastAdvance ? `${fmt.date(lastAdvance.date, currentLang())} (${fmt.money(lastAdvance.amount)})` : "لا يوجد"}</p>
      </div>
      <div class="bg-surface-container rounded-xl p-3">
        <p class="text-[10px] uppercase tracking-widest text-muted mb-1">Started / بدأ العمل</p>
        <p class="font-headline">${t.startedAt ? fmt.date(t.startedAt, currentLang()) : "—"}</p>
      </div>
      <div class="bg-surface-container rounded-xl p-3">
        <p class="text-[10px] uppercase tracking-widest text-muted mb-1">Total paid / إجمالي المصروف</p>
        <p class="font-headline text-alert" dir="ltr">${fmt.money(totalPaid)}</p>
      </div>
    </div>

    ${trainerPortalOn() ? trainerPortalBox(t, trainerStats(id, store.all("members"), ledger)) : ""}

    <!-- Record an advance -->
    <form id="advanceForm" class="flex gap-2 mb-6">
      <div class="field-wrapper flex-1">
        <input name="amount" type="number" min="1" step="0.5" required class="dp-field" placeholder=" " />
        <label>Advance amount / مبلغ السلفة ($)</label>
      </div>
      <button type="submit" class="bg-accent text-black text-xs font-bold px-4 rounded-xl active:scale-95 shrink-0">➕ سلفة</button>
    </form>

    <h4 class="font-headline font-bold uppercase tracking-tight text-sm mb-2">🧾 History / سجل الحركات</h4>
    <div class="glass-card rounded-lg flex flex-col divide-y divide-outline-variant/50 max-h-[220px] overflow-y-auto">
      ${money.length ? money.map((p) => `
        <div class="p-3 flex items-center justify-between text-sm">
          <div class="flex items-center gap-2 min-w-0">
            <span class="material-symbols-outlined ${p.category === "advance" ? "text-accent" : "text-alert"} text-[18px]">${p.category === "advance" ? "payments" : "south"}</span>
            <div class="min-w-0">
              <p class="truncate">${p.category === "advance" ? "سلفة / Advance" : "راتب / Salary"}</p>
              <p class="text-xs text-muted">${fmt.date(p.date, currentLang())}${p.trainerId ? "" : " (legacy)"}</p>
            </div>
          </div>
          <p class="font-headline font-bold ${p.category === "advance" ? "text-accent" : "text-alert"} tabular-nums" dir="ltr">-${fmt.money(p.amount)}</p>
        </div>`).join("") : `<p class="text-center text-muted py-5 text-sm">📭 لا توجد حركات مسجلة بعد</p>`}
    </div>

    ${t.phone ? `<p class="text-xs text-muted mt-4" dir="ltr">📞 ${escapeHtml(t.phone)}</p>` : ""}`);

  mod.el.querySelectorAll("[data-portal]").forEach((b) => {
    b.onclick = async () => { await trainerLinkAction(b.dataset.portal, id, b); mod.close(); };
  });
  mod.el.querySelector("#payNowBtn")?.addEventListener("click", () => { payTrainer(t); mod.close(); });
  mod.el.querySelector("#advanceForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const amount = Number(new FormData(e.target).get("amount"));
    if (!amount || amount <= 0) return;
    store.insert("ledger", {
      type: "expense",
      amount,
      description: `Advance: ${t.name} / سلفة: ${t.name}`,
      category: "advance",
      method: "cash",
      trainerId: t.id,
      date: Date.now(),
    });
    showToast(`➕ Advance recorded — ${fmt.money(amount)} / اتسجلت السلفة`);
    mod.close();
    openTrainerDetails(id); // reopen with fresh numbers
  });
}

// ---- Trainers' page (trainer.html): optional, off until the owner turns it on ----
// Inside the installed app the page address is https://localhost, useless to a trainer.
const TRAINER_PAGE = "https://digitalpulsegym.pages.dev/trainer.html";
function trainerPortalOn() { return store.setting("trainerPortal") === true; }

function setTrainerPortal(on) {
  if (on && !store.syncStatus().enabled) {
    showToast("فعّل المزامنة السحابية أولاً — صفحة المدربين بتشتغل من خلالها", "err");
    return false;
  }
  // The trainers' page needs the prices and the name, which may so far be on this device only.
  if (on && !store.setting("prices") && !savePlanPrices(planPrices())) return false; // access gate opened
  if (on && store.setting("gymName") == null) store.saveSetting("gymName", (localStorage.getItem("dp_gym_name") || "").trim());
  if (!store.saveSetting("trainerPortal", on)) return false; // access gate opened
  showToast(on ? "صفحة المدربين شغّالة — افتح ملف أي مدرب وابعتله رابطه" : "توقفت صفحة المدربين — كل الروابط ما عادت تفتح");
  return true;
}

function trainerPortalBox(t, stats) {
  return `
    <div class="bg-surface-container rounded-xl p-4 mb-6" dir="rtl">
      <div class="grid grid-cols-3 gap-2 text-center">
        <div><p class="font-display text-2xl font-bold text-primary">${stats.month}</p><p class="text-[11px] text-muted">سجّل هذا الشهر</p></div>
        <div><p class="font-display text-2xl font-bold">${stats.total}</p><p class="text-[11px] text-muted">كل متدربيه</p></div>
        <div><p class="font-display text-2xl font-bold" dir="ltr">${fmt.money(stats.revenueMonth)}</p><p class="text-[11px] text-muted">دخل الشهر منهم</p></div>
      </div>
      ${stats.members.length ? `<div class="mt-3 max-h-[140px] overflow-y-auto flex flex-col gap-1">${stats.members.map((m) => `
        <p class="text-xs flex justify-between gap-2"><span class="truncate">${escapeHtml(m.name)}</span><span class="text-muted shrink-0">${i18n.t.statuses[effStatus(m)] || ""} · ${fmt.date(m.createdAt)}</span></p>`).join("")}</div>` : ""}
      <div class="flex flex-wrap gap-2 mt-4">
        <button type="button" data-portal="copy" class="btn-primary text-xs px-3 py-2 flex-1">📋 نسخ رابطه</button>
        ${waDigits(t.phone) ? `<button type="button" data-portal="whatsapp" class="btn-secondary text-xs px-3 py-2 flex-1">💬 إرسال واتساب</button>` : ""}
        ${t.portalKey ? `<button type="button" data-portal="revoke" class="btn-alert text-xs px-3 py-2 flex-1">إيقاف رابطه</button>` : ""}
      </div>
    </div>`;
}

async function trainerLinkAction(action, id, btn) {
  if (action === "revoke") {
    const ok = await confirmDialog({ titleEn: "Stop this trainer's link?", titleAr: "إيقاف رابط المدرب؟ ما رح يفتح عنده بعد الآن، وبتقدر تعمل رابط جديد بأي وقت", danger: true });
    if (ok && store.update("trainers", id, { portalKey: null })) showToast("توقف الرابط");
    return;
  }
  const t = store.get("trainers", id);
  if (!t) return;
  // Opened now, while the click still counts; a window opened after the wait is blocked.
  const wa = action === "whatsapp" ? window.open("", "_blank") : null;
  btn.disabled = true;
  try {
    if (!t.portalKey && !store.update("trainers", id, { portalKey: `${uid("k")}${uid("k")}` })) { wa?.close(); return; }
    await store.syncNow(); // the server can only make a link for a trainer it knows
    const { codesDb } = await import("./db.js");
    const res = await codesDb.trainerLink(id);
    if (!res.ok) {
      wa?.close();
      showToast(res.error === "SYNC_REQUIRED" ? "المزامنة متوقفة لهذا الحساب — تواصل مع الدعم لتفعيلها"
        : "ما قدرنا نجهّز الرابط — تأكد من الإنترنت وحاول مرة ثانية", "err", 4500);
      return;
    }
    const page = isNativeApp() || !location.protocol.startsWith("http") ? TRAINER_PAGE : new URL("trainer.html", location.href.split(/[?#]/)[0]).href;
    const link = `${page}#${res.token}`;
    if (wa) {
      const text = `مرحباً ${t.name}، هذا رابطك الخاص في ${gymName()}. لا تشاركه مع حدا:\n${link}`;
      wa.location.href = `https://wa.me/${waDigits(t.phone)}?text=${encodeURIComponent(text)}`;
      return;
    }
    try { await navigator.clipboard.writeText(link); showToast("تم نسخ الرابط — ابعته للمدرب"); }
    catch { window.prompt("انسخ الرابط / Copy the link", link); }
  } finally { btn.disabled = false; }
}

function openTrainerForm(id = null) {
  const t = i18n.t;
  const cur = id ? store.get("trainers", id) : null;
  const iso = (ts) => ts ? new Date(ts).toLocaleDateString("en-CA") : new Date().toLocaleDateString("en-CA");
  const mod = openModal(`
    <h3 class="font-headline font-bold uppercase tracking-tight text-lg mb-1">${cur ? "✏️ Edit Trainer / تعديل مدرب" : "➕ Add Trainer / إضافة مدرب"}</h3>
    <p class="font-arabic text-muted text-sm mb-5" dir="rtl">${cur ? "تحديث بيانات المدرب" : "رح يذكّرك النظام كل شهر بدفع راتبه"}</p>
    <form id="trainerForm" class="flex flex-col gap-3">
      <div><label class="text-[10px] uppercase tracking-widest text-muted font-headline">Name / الاسم</label>
        <input name="name" required maxlength="40" value="${cur ? escapeHtml(cur.name) : ""}" class="dp-field mt-1" placeholder="Coach Ahmad..." /></div>
      <div class="grid grid-cols-2 gap-3">
        <div><label class="text-[10px] uppercase tracking-widest text-muted font-headline">Monthly salary ($)</label>
          <input name="salary" type="number" min="0" step="10" value="${cur ? cur.salary : 300}" class="dp-field mt-1" dir="ltr"/></div>
        <div><label class="text-[10px] uppercase tracking-widest text-muted font-headline">Started / بدأ العمل</label>
          <input name="startedAt" type="date" value="${iso(cur?.startedAt)}" max="${new Date().toLocaleDateString("en-CA")}" class="dp-field mt-1"/></div>
      </div>
      <div><label class="text-[10px] uppercase tracking-widest text-muted font-headline">Contract end / تاريخ انتهاء العقد (شهر من اليوم — قابل للتعديل)</label>
        <input name="contractEnd" type="date" value="${cur?.contractEnd ? iso(cur.contractEnd) : iso(Date.now() + 30 * 86400000)}" class="dp-field mt-1"/></div>
      <div><label class="text-[10px] uppercase tracking-widest text-muted font-headline">Phone (optional)</label>
        <input name="phone" dir="ltr" value="${cur ? escapeHtml(cur.phone || "") : ""}" class="dp-field mt-1" /></div>
      ${sectionField(cur ? cur.gender : section(), "القسمين")}
      <div class="flex gap-3 pt-2">
        <button type="button" data-close class="flex-1 py-3 rounded-xl border border-outline-variant text-muted font-bold uppercase text-sm pressable">${t.cancel}</button>
        <button type="submit" class="flex-1 py-3 rounded-xl bg-primary-fixed text-black font-headline font-bold uppercase text-sm pressable">${t.save}</button>
      </div>
    </form>`);
  mod.el.querySelector("[data-close]").onclick = mod.close;
  $("#trainerForm", mod.el).addEventListener("submit", (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const name = sanitizeName(fd.get("name"));
    if (!name) { showToast("Invalid name / اسم غير صالح", "err"); return; }
    const data = {
      name,
      salary: sanitizeAmount(fd.get("salary")),
      phone: sanitizePhone(fd.get("phone")),
      ...sectionOf(fd),
    };
    const sd = fd.get("startedAt");
    if (sd) data.startedAt = new Date(`${sd}T00:00:00`).getTime();
    const ce = fd.get("contractEnd");
    data.contractEnd = ce ? new Date(`${ce}T23:59:59`).getTime() : null;
    if (cur) {
      store.update("trainers", id, data);
      mod.close();
      showToast("Saved / تم الحفظ");
    } else {
      store.insert("trainers", {
        ...data,
        startedAt: sd ? new Date(`${sd}T00:00:00`).getTime() : Date.now(),
        lastPaidAt: null,
      });
      mod.close();
      showToast("👥 Trainer added — monthly reminder active / انضاف المدرب والتذكير مفعّل");
    }
  });
}

// Trainer salary quick-expense
function openSalaryModal() {
  const t = i18n.t;
  const mod = openModal(`
    <h3 class="font-headline font-bold uppercase tracking-tight text-lg mb-1">💼 Trainer Salary / راتب مدرب</h3>
    <p class="font-arabic text-muted text-sm mb-5" dir="rtl">تسجيل راتب كأحد المصروفات</p>
    <form id="salaryForm" class="flex flex-col gap-3">
      <div><label class="text-[10px] uppercase tracking-widest text-muted font-headline">Trainer name / اسم المدرب</label>
        <input name="trainer" required class="dp-field mt-1" placeholder="Coach Ahmad..." /></div>
      <div><label class="text-[10px] uppercase tracking-widest text-muted font-headline">${t.amount} ($)</label>
        <input name="amount" type="number" min="0.5" step="0.5" required class="dp-field mt-1" dir="ltr" /></div>
      <div class="flex gap-3 pt-2">
        <button type="button" data-close class="flex-1 py-3 rounded-xl border border-outline-variant text-muted font-bold uppercase text-sm pressable">${t.cancel}</button>
        <button type="submit" class="flex-1 py-3 rounded-xl bg-primary-fixed text-black font-headline font-bold uppercase text-sm pressable">${t.save}</button>
      </div>
    </form>`);
  mod.el.querySelector("[data-close]").onclick = mod.close;
  $("#salaryForm", mod.el).addEventListener("submit", (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const name = fd.get("trainer").trim();
    store.insert("ledger", {
      type: "expense",
      amount: Number(fd.get("amount")),
      description: `Salary: ${name} / راتب: ${name}`,
      category: "salary",
      method: "cash",
      date: Date.now(),
    });
    mod.close();
    showToast("Salary logged / تم تسجيل الراتب");
  });
}
function txRowTable(l) {
  const isIn = l.type === "revenue";
  const isPOS = isIn && ["pos", "fridge", "other-income"].includes(l.category);
  // POS sales + failed payments read as neutral (muted), not income/expense
  const muted = ["pos", "fridge"].includes(l.category) || l.category === "failed";
  const badgeCls = muted ? "badge-muted" : isIn ? "badge-volt" : "badge-alert";

  // Type pill: volt pip = in, alert pip = out, frost pip = POS sale
  const pipCls = isPOS ? "bg-frost" : isIn ? "bg-primary" : "bg-alert";
  const txtCls = isPOS ? "text-frost" : isIn ? "text-primary" : "text-alert";
  const typeLabel = isPOS ? "بيع / POS" : isIn ? "داخلة / In" : "خارجة / Out";

  return `
  <tr data-tx="${escapeHtml(l.id)}" class="cursor-pointer">
    <td>
      <p class="font-headline text-sm text-on-surface uppercase tracking-wide truncate max-w-[220px]" title="${escapeHtml(l.description)}">${escapeHtml(l.description)}</p>
      <p class="sm:hidden text-[11px] text-muted mt-0.5" dir="ltr" style="text-align:start">${fmt.date(l.date, currentLang())}</p>
    </td>
    <td class="dp-hide-sm"><span class="badge ${badgeCls}">${escapeHtml(categoryName(l.category)[1])}</span></td>
    <td class="dp-hide-sm whitespace-nowrap">
      <p class="text-xs text-on-surface/80">${fmt.date(l.date, currentLang())}</p>
      <p class="text-[10px] text-muted mt-0.5">${fmt.timeAgo(l.date, currentLang())}</p>
    </td>
    <td class="dp-hide-sm whitespace-nowrap">
      <span class="inline-flex items-center gap-1.5 text-[11px] font-headline uppercase tracking-wider ${txtCls}"><span class="w-1.5 h-1.5 rounded-full shrink-0 ${pipCls}"></span>${typeLabel}</span>
    </td>
    <td class="num ${isIn ? "text-primary" : "text-alert"}" dir="ltr">${isIn ? "+" : "-"}$${nf.format(Math.abs(Number(l.amount || 0)))}</td>
  </tr>`;
}

// Add a transaction, or edit/delete the one with this id. `preset` fills a new one.
function openTxModal(id = null, preset = {}) {
  const t = i18n.t;
  const row = id ? store.get("ledger", id) : null;
  if (id && !row) return;
  const cur = row || { type: "revenue", method: "cash", date: Date.now(), ...preset };
  // These amounts also live on the trainer or the member; changing only this side
  // would leave the two disagreeing. Deleting undoes both, then record it again.
  const linked = !!row && (row.debt || (row.trainerId && AUTO_CATEGORIES.includes(row.category)));
  const catOptions = (type) => {
    const keys = Object.keys(CATEGORIES[type]).filter((c) => !AUTO_CATEGORIES.includes(c) || c === cur.category);
    if (cur.type === type && cur.category && !keys.includes(cur.category)) keys.push(cur.category);
    return keys.map((c) => `<option value="${escapeHtml(c)}" ${c === cur.category ? "selected" : ""}>${escapeHtml(categoryName(c)[1])}</option>`).join("");
  };
  const mod = openModal(`
    <h3 class="font-headline font-bold uppercase tracking-tight text-lg mb-1">${row ? "تعديل حركة / Edit" : t.addTransaction}</h3>
    <p class="font-arabic text-muted text-sm mb-5" dir="rtl">${linked ? "المبلغ مرتبط بحساب المدرب أو العضو: لتغييره احذف الحركة وسجّلها من جديد" : "تسجيل إيراد أو مصروف"}</p>
    <form id="txForm" class="flex flex-col gap-3">
      <div class="grid grid-cols-2 gap-3">
        <div><label class="${FIELD_LABEL}">${t.type}</label>
          <select name="type" class="dp-field mt-1" ${linked || cur.billId ? "disabled" : ""}>
            <option value="revenue" ${cur.type === "revenue" ? "selected" : ""}>${t.revenue}</option>
            <option value="expense" ${cur.type === "expense" ? "selected" : ""}>${t.expense}</option>
          </select></div>
        <div><label class="${FIELD_LABEL}">${t.amount} ($)</label>
          <input name="amount" type="number" min="0.01" step="any" required value="${cur.amount ?? ""}" ${linked ? "disabled" : ""} class="dp-field mt-1" dir="ltr" /></div>
        <div><label class="${FIELD_LABEL}">التصنيف / Category</label>
          <select name="category" class="dp-field mt-1" ${linked ? "disabled" : ""}>${catOptions(cur.type)}</select></div>
        <div><label class="${FIELD_LABEL}">طريقة الدفع / Method</label>
          <select name="method" class="dp-field mt-1">${cur.method ? "" : `<option value="">غير محدد</option>`}${methodOptions(cur.method || "")}</select></div>
      </div>
      <div><label class="${FIELD_LABEL}">التاريخ / Date</label>
        <input name="date" type="date" required value="${isoDay(cur.date)}" max="${isoDay(Date.now())}" class="dp-field mt-1" /></div>
      <div><label class="${FIELD_LABEL}">${t.description}</label>
        <input name="description" required maxlength="160" value="${escapeHtml(cur.description || "")}" class="dp-field mt-1" placeholder="بيع مكملات…" /></div>
      ${cur.memberId || cur.trainerId ? "" : sectionField("gender" in cur ? cur.gender : row ? "" : section())}
      <div class="flex gap-3 pt-2">
        ${row ? `<button type="button" data-del class="btn-alert flex-1">${t.delete}</button>` : `<button type="button" data-close class="btn-secondary flex-1">${t.cancel}</button>`}
        <button type="submit" class="btn-primary flex-1">${t.save}</button>
      </div>
    </form>`);
  mod.el.querySelector("[data-close]")?.addEventListener("click", mod.close);
  const form = $("#txForm", mod.el);
  form.elements.type.onchange = () => { form.elements.category.innerHTML = catOptions(form.elements.type.value); };
  mod.el.querySelector("[data-del]")?.addEventListener("click", async () => {
    mod.close();
    const ok = await confirmDialog({
      titleEn: `Delete ${fmt.money(row.amount)}?`,
      titleAr: `حذف الحركة «${escapeHtml(row.description || "")}» من المالية؟`,
      confirmText: "Delete", danger: true,
    });
    if (ok && deleteTx(row)) showToast("Deleted / تم الحذف");
  });
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const el = form.elements;
    const description = el.description.value.trim();
    if (!description) return;
    const day = el.date.value;
    const data = {
      type: el.type.value, amount: Number(el.amount.value), category: el.category.value, method: el.method.value, description,
      date: row && day === isoDay(row.date) ? row.date : dayToTs(day),
      ...(el.gender ? { gender: el.gender.value } : {}),
    };
    const saved = row ? store.update("ledger", id, data) : store.insert("ledger", { ...data, ...(preset.billId ? { billId: preset.billId } : {}) });
    if (!saved) return; // access gate opened
    mod.close();
    showToast("Saved / تم الحفظ");
  });
}

// Deleting a payment also undoes what recording it changed elsewhere.
function deleteTx(row) {
  if (!store.remove("ledger", row.id)) return false;
  const trainer = row.category === "salary" && row.trainerId ? store.get("trainers", row.trainerId) : null;
  // Only the latest salary: an older one no longer decides when the next is due.
  if (trainer && "prevPaidAt" in row && trainer.lastPaidAt === row.paidAt) {
    store.update("trainers", trainer.id, { lastPaidAt: row.prevPaidAt, advanceCarry: row.prevCarry });
  }
  const member = row.debt ? store.get("members", row.memberId) : null;
  if (member) store.update("members", member.id, { dueAmount: roundMoney((Number(member.dueAmount) || 0) + Number(row.amount)) });
  return true;
}

/* ============================================================
   STATEMENT — the full financial statement of any period
   ============================================================ */
const stmt = { kind: "month", offset: 0, from: Date.now(), to: Date.now(), by: "source", open: new Set() };
const SOURCE_NAMES = { new: "اشتراكات جديدة", renewal: "تجديد اشتراكات", debt: "سداد ديون", subscriptions: "اشتراكات أخرى" };
const STMT_BY = {
  source: ["البند", null, (k) => SOURCE_NAMES[k] || categoryName(k)[1]],
  method: ["طريقة الدفع", (l) => l.method, (k) => METHODS[k] || "غير محدد"],
  trainer: ["المدرب", (l) => l.trainerId, (k) => (k ? store.get("trainers", k)?.name || "مدرب محذوف" : "بدون مدرب")],
  member: ["العضو", (l) => l.memberId, (k) => (k ? store.get("members", k)?.name || "عضو محذوف" : "بدون عضو")],
  section: ["القسم", null, (k) => SECTIONS[k] || "بدون قسم"],
  day: ["اليوم", (l) => isoDay(l.date), (k) => k],
};
/** What each section brought in, then the whole gym's total, expenses and profit. */
function sectionSummary(rows, title) {
  if (!splitOn() || section()) return "";
  const of = store.ledgerSections(), t = totals(rows);
  const income = (s) => totals(rows.filter((l) => of(l) === s)).revenue;
  const line = (name, value, cls = "") => `
    <div class="flex justify-between items-center gap-3 py-3 border-t border-outline-variant/50 ${cls}"><span>${name}</span><b dir="ltr" class="tabular-nums">${fmt.money(value)}</b></div>`;
  const rest = income("");
  return `
  <section id="sectionSummary" class="bg-surface cyber-border rounded-lg p-4 font-arabic" dir="rtl">
    <h3 class="font-headline font-bold text-lg mb-2">👨👩 ملخّص الشباب والبنات — ${title}</h3>
    ${line("إيرادات الشباب", income("male"))}
    ${line("إيرادات البنات", income("female"))}
    ${rest ? line("إيرادات مشتركة أو بدون قسم", rest, "text-muted") : ""}
    ${line("مجموع الإيرادات", t.revenue, "text-base")}
    ${line("المصاريف", -t.expenses, "text-alert")}
    ${line(t.net >= 0 ? "صافي الربح" : "خسارة", t.net, `text-xl ${t.net >= 0 ? "" : "text-alert"}`)}
  </section>`;
}

const stmtChip = (attr, key, name, active) => `<button type="button" class="dp-chip shrink-0 ${active ? "dp-chip-active" : ""}" data-${attr}="${key}">${name}</button>`;
function periodBar(st, label) {
  return `
    <div class="bg-surface-container cyber-border rounded-lg p-3 flex flex-col gap-3">
      <div class="flex flex-wrap gap-2">${Object.entries(PERIODS).map(([k, n]) => stmtChip("period", k, n, st.kind === k)).join("")}</div>
      ${st.kind === "custom" ? `
      <div class="grid grid-cols-2 gap-3">
        <label class="text-xs text-muted">من <input id="stmtFrom" type="date" class="dp-field mt-1" value="${isoDay(st.from)}"/></label>
        <label class="text-xs text-muted">إلى <input id="stmtTo" type="date" class="dp-field mt-1" value="${isoDay(st.to)}"/></label>
      </div>` : `
      <div class="flex items-center justify-between">
        <button id="stmtPrev" aria-label="الفترة السابقة" class="p-2 min-w-[44px] text-muted hover:text-primary"><span class="material-symbols-outlined">chevron_right</span></button>
        <b id="stmtLabel" class="text-center">${label}</b>
        <button id="stmtNext" aria-label="الفترة التالية" class="p-2 min-w-[44px] text-muted hover:text-primary ${st.offset >= 0 ? "invisible" : ""}"><span class="material-symbols-outlined">chevron_left</span></button>
      </div>`}
    </div>`;
}
function wirePeriodBar(st, go) {
  screen.querySelectorAll("[data-period]").forEach((b) => {
    b.onclick = () => {
      if (b.dataset.period === "custom") { // start from the days on screen
        const now = periodBounds(st.kind, st.offset, Date.now(), st.from, st.to);
        Object.assign(stmt, { from: now.start, to: now.end - 1 });
      }
      go({ kind: b.dataset.period, offset: 0, open: new Set() });
    };
  });
  if ($("#stmtPrev")) {
    $("#stmtPrev").onclick = () => go({ offset: st.offset - 1 });
    $("#stmtNext").onclick = () => go({ offset: Math.min(0, st.offset + 1) });
  } else {
    $("#stmtFrom").onchange = (e) => { if (e.target.value) go({ from: new Date(`${e.target.value}T12:00:00`).getTime() }); };
    $("#stmtTo").onchange = (e) => { if (e.target.value) go({ to: new Date(`${e.target.value}T12:00:00`).getTime() }); };
  }
}

function stmtData() {
  const now = Date.now();
  const period = periodBounds(stmt.kind, stmt.offset, now, stmt.from, stmt.to);
  const days = Math.round((period.end - period.start) / 86400000);
  const back = (n) => { const d = new Date(period.start); d.setDate(d.getDate() - n); return d.getTime(); };
  const previous = stmt.kind === "custom" ? { start: back(days), end: period.start } : periodBounds(stmt.kind, stmt.offset - 1, now);
  if (stmt.by === "section" && (!splitOn() || section())) stmt.by = "source"; // one section, or turned off on another device
  const [, ownKey, nameOf] = STMT_BY[stmt.by];
  const keyOf = stmt.by === "section" ? store.ledgerSections() : ownKey;
  const s = statement(store.here("ledger"), period, previous, now, keyOf || undefined);
  if (stmt.by === "day") { // a calendar: newest day first, and only this period's days
    for (const k of ["revenueLines", "expenseLines"]) s[k] = s[k].filter((x) => x.rows.length).sort((x, y) => (x.key < y.key ? 1 : -1));
  }
  const last = period.end - 1;
  const label = days === 1 ? fmt.date(period.start) : `${fmt.date(period.start)} – ${fmt.date(last)}`;
  return { s, label, nameOf };
}

function viewStatement() {
  const { s, label, nameOf } = stmtData();
  const money = (n) => `<span dir="ltr" class="tabular-nums">${fmt.money(n)}</span>`;
  const change = (now, before, upIsGood) => {
    const pct = changePct(now, before);
    if (!pct) return "";
    return `<span dir="ltr" class="text-[11px] ${(pct > 0) === upIsGood ? "text-primary" : "text-alert"}">${pct > 0 ? "▲" : "▼"} ${Math.abs(pct)}%</span>`;
  };
  const side = (type, title, icon, total, before, lines, color, bar) => `
    <section class="bg-surface cyber-border rounded-lg overflow-hidden">
      <div class="p-4 flex items-center justify-between gap-3 bg-surface-container">
        <h3 class="font-headline font-bold text-lg">${icon} ${title}</h3>
        <p class="font-headline font-bold text-2xl ${color}">${money(total)}</p>
      </div>
      ${lines.map((x) => {
        const id = `${type}:${x.key}`, pct = total > 0 ? Math.round((x.amount / total) * 100) : 0;
        return `
        <details data-line="${escapeHtml(id)}" ${stmt.open.has(id) ? "open" : ""} class="border-t border-outline-variant/50">
          <summary class="p-4 min-h-[56px] cursor-pointer hover:bg-surface-hover list-none">
            <div class="flex items-center justify-between gap-3">
              <span class="text-base truncate min-w-0">${escapeHtml(nameOf(x.key))} <span class="text-[11px] text-muted">(${x.rows.length})</span></span>
              <span class="shrink-0 flex items-center gap-2">${change(x.amount, x.before, type === "revenue")}<b class="text-base">${money(x.amount)}</b><span class="material-symbols-outlined text-muted text-[18px]">expand_more</span></span>
            </div>
            <div class="flex items-center gap-2 mt-2"><div class="flex-1 h-1.5 rounded-full bg-surface-container-highest overflow-hidden"><div class="h-full ${bar}" style="width:${pct}%"></div></div><span class="text-[11px] text-muted w-9">${pct}%</span></div>
          </summary>
          <div class="bg-black/30 px-4">
            ${x.rows.map((l) => `
              <button type="button" data-tx="${escapeHtml(l.id)}" class="w-full min-h-[48px] py-2 flex items-center justify-between gap-3 text-start border-t border-outline-variant/30">
                <span class="min-w-0"><span class="block text-sm truncate">${escapeHtml(l.description || "—")}</span><span class="block text-[11px] text-muted">${fmt.date(l.date)} · ${METHODS[l.method] || "غير محدد"}</span></span>
                <span class="text-sm shrink-0 ${color}">${money(l.amount)}</span>
              </button>`).join("") || `<p class="text-xs text-muted py-3">لا حركات بهالفترة — من قبل ${money(x.before)}</p>`}
          </div>
        </details>`;
      }).join("") || `<p class="text-sm text-muted p-4">لا يوجد بهالفترة</p>`}
      <p class="px-4 py-2.5 border-t border-outline-variant/50 text-[11px] text-muted">نفس المدة من الفترة السابقة: ${money(before)}</p>
    </section>`;

  const ledger = store.all("ledger");
  const debts = debtors(store.here("members")).reduce((t, m) => t + Number(m.dueAmount), 0);
  const salaries = store.here("trainers").filter((t) => !trainerStatus(t).active && !trainerStatus(t).ended)
    .reduce((t, x) => t + salaryOwed(x, ledger).amount, 0);
  const bills = unpaidBills(store.here("bills"), ledger).reduce((t, b) => t + (Number(b.amount) || 0), 0);
  const row = (name, value, cls = "") => `<div class="flex justify-between gap-3 py-2.5 border-t border-outline-variant/50 ${cls}"><span>${name}</span>${money(value)}</div>`;

  screen.innerHTML = `
  <div dir="rtl" class="flex flex-col gap-4 font-arabic">
    <button id="stmtBack" class="self-start text-muted hover:text-primary text-sm flex items-center gap-1 min-h-[44px]"><span class="material-symbols-outlined">arrow_forward</span> المالية</button>
    ${sharedNote()}

    ${periodBar(stmt, label)}

    <section class="bg-surface cyber-border rounded-lg p-5 text-center border-t-2 ${s.net >= 0 ? "border-t-primary" : "border-t-alert"}">
      <p class="text-sm text-muted">${s.net >= 0 ? "صافي الربح" : "خسارة"}</p>
      <p id="stmtNet" class="font-display font-bold text-4xl md:text-5xl my-1 ${s.net >= 0 ? "text-primary" : "text-alert"}">${money(s.net)}</p>
      <p class="text-xs text-muted">إيرادات ${money(s.revenue)} − مصاريف ${money(s.expenses)}${s.margin === null ? "" : ` · بيضل ربح <span dir="ltr">${s.margin}%</span> من الإيراد`}</p>
    </section>

    <div class="grid grid-cols-2 sm:grid-cols-4 gap-2">
      <button id="stmtIn" class="btn-primary min-h-[48px]">+ إيراد</button>
      <button id="stmtOut" class="btn-secondary min-h-[48px]">− مصروف</button>
      <button id="stmtPrint" class="btn-secondary min-h-[48px]">🖨️ طباعة</button>
      <button id="stmtCsv" class="btn-secondary min-h-[48px]">📄 Excel</button>
    </div>

    <div class="flex flex-wrap items-center gap-2"><span class="text-xs text-muted">اعرضها حسب:</span>${Object.entries(STMT_BY).filter(([k]) => k !== "section" || (splitOn() && !section())).map(([k, [n]]) => stmtChip("by", k, n, stmt.by === k)).join("")}</div>

    <div class="grid grid-cols-1 lg:grid-cols-2 gap-4 items-start">
      ${side("revenue", "الإيرادات", "💰", s.revenue, s.previous.revenue, s.revenueLines, "text-primary", "bg-primary")}
      ${side("expense", "المصاريف", "💸", s.expenses, s.previous.expenses, s.expenseLines, "text-alert", "bg-alert")}
      <section class="bg-surface cyber-border rounded-lg p-4 text-sm">
        <h3 class="font-headline font-bold text-lg mb-2">🏦 حركة الرصيد</h3>
        ${row("الرصيد بأول الفترة", s.opening)}${row("دخل", s.revenue, "text-primary")}${row("طلع", -s.expenses, "text-alert")}${row("الرصيد بآخر الفترة", s.closing, "font-bold text-base")}
        <p class="text-[11px] text-muted mt-1">محسوب من الحركات المسجّلة بالتطبيق</p>
      </section>
      <section class="bg-surface cyber-border rounded-lg p-4 text-sm">
        <h3 class="font-headline font-bold text-lg mb-2">⚖️ إلك وعليك اليوم</h3>
        ${row("إلك: ديون على الأعضاء", debts, "text-primary")}${row("عليك: رواتب مستحقة", -salaries, "text-alert")}${row("عليك: مصاريف ثابتة لم تُدفع", -bills, "text-alert")}${row("الفرق", debts - salaries - bills, "font-bold text-base")}
      </section>
    </div>
    ${sectionSummary(s.rows, label)}
  </div>`;

  const go = (patch) => { Object.assign(stmt, patch); viewStatement(); };
  wireSectionBar(screen);
  $("#stmtBack").onclick = () => show("ledger");
  wirePeriodBar(stmt, go);
  screen.querySelectorAll("[data-by]").forEach((b) => { b.onclick = () => go({ by: b.dataset.by, open: new Set() }); });
  screen.querySelectorAll("[data-line]").forEach((d) => {
    d.ontoggle = () => { if (d.open) stmt.open.add(d.dataset.line); else stmt.open.delete(d.dataset.line); };
  });
  screen.querySelectorAll("[data-tx]").forEach((b) => { b.onclick = () => openTxModal(b.dataset.tx); });
  $("#stmtIn").onclick = () => openTxModal(null, { type: "revenue" });
  $("#stmtOut").onclick = () => openTxModal(null, { type: "expense" });
  $("#stmtPrint").onclick = printStatement;
  $("#stmtCsv").onclick = () => {
    const line = (type) => (x) => [type, nameOf(x.key), x.rows.length, roundMoney(x.amount), roundMoney(x.before)];
    downloadCSV(`statement-${isoDay(Date.now())}.csv`, ["النوع", STMT_BY[stmt.by][0], "عدد الحركات", "المبلغ", "نفس المدة من قبل"], [
      ...s.revenueLines.map(line("إيراد")), ["إجمالي الإيرادات", "", "", roundMoney(s.revenue), roundMoney(s.previous.revenue)],
      ...s.expenseLines.map(line("مصروف")), ["إجمالي المصاريف", "", "", roundMoney(s.expenses), roundMoney(s.previous.expenses)],
      ["الصافي", label, "", roundMoney(s.net), roundMoney(s.previous.net)]]);
  };
}

function printStatement() {
  const { s, label, nameOf } = stmtData();
  const money = (n) => `<td dir="ltr">${n < 0 ? "-" : ""}$${Math.abs(Number(n)).toFixed(2)}</td>`;
  const table = (title, lines, total, before) => `
    <table><thead><tr><th>${title}</th><th>المبلغ</th><th>نفس المدة من قبل</th></tr></thead><tbody>
      ${lines.map((x) => `<tr><td>${escapeHtml(nameOf(x.key))}</td>${money(x.amount)}${money(x.before)}</tr>`).join("") || `<tr><td colspan="3">لا يوجد</td></tr>`}
      <tr class="tot"><td>المجموع</td>${money(total)}${money(before)}</tr></tbody></table><br>`;
  openPrintWindow(`القائمة المالية ${escapeHtml(gymName())}`, `
    <h1>${escapeHtml(gymName())} — القائمة المالية</h1><div class="sub">${section() ? `${sectionTitle()} · ` : ""}${label}</div>
    ${table("الإيرادات", s.revenueLines, s.revenue, s.previous.revenue)}${table("المصاريف", s.expenseLines, s.expenses, s.previous.expenses)}
    <table><tbody><tr class="tot"><td>صافي الربح</td>${money(s.net)}${money(s.previous.net)}</tr>
      <tr><td>الرصيد بأول الفترة</td>${money(s.opening)}<td></td></tr><tr><td>الرصيد بآخر الفترة</td>${money(s.closing)}<td></td></tr></tbody></table>`, 720);
}

/* ============================================================
   SHEET — every movement in one table, like a spreadsheet, then each
   section's money on its own and both together (opened from settings)
   ============================================================ */
const sheet = { kind: "month", offset: 0, from: Date.now(), to: Date.now(), section: "" };

function sheetData() {
  const split = splitOn(), only = split ? sheet.section : "";
  const period = periodBounds(sheet.kind, sheet.offset, Date.now(), sheet.from, sheet.to);
  const of = split ? store.ledgerSections() : () => "";
  const s = statement(store.here("ledger", { section: only }), period, period);
  let balance = s.opening;
  const rows = [...s.rows].reverse().map((l) => { // oldest first, as in a notebook
    balance += l.type === "expense" ? -Number(l.amount) : Number(l.amount);
    return { l, balance: roundMoney(balance), section: of(l) };
  });
  const everyone = store.all("ledger").filter((l) => l.date >= period.start && l.date < period.end);
  const parts = bySection(only ? s.rows : everyone, of), sums = bySection(everyone, of).totals;
  const cols = !split ? [["all", "المبلغ"]] : only ? [[only, SECTIONS[only]]]
    : [["male", "شباب"], ["female", "بنات"], ["", "مشترك"], ["all", "المجموع"]];
  const last = period.end - 1, one = isoDay(period.start) === isoDay(last);
  const label = one ? fmt.date(period.start) : `${fmt.date(period.start)} – ${fmt.date(last)}`;
  // The three tables as plain cells; the screen, Excel and paper all use these.
  const total = (type) => cols.map(([k]) => roundMoney(parts.totals[k]?.[type === "revenue" ? "in" : "out"] || 0));
  const detail = (type) => parts[type].map((x) => [type === "revenue" ? SOURCE_NAMES[x.key] || categoryName(x.key)[1] : categoryName(x.key)[1], ...cols.map(([k]) => roundMoney(x[k] || 0))]);
  const inAll = total("revenue"), outAll = total("expense");
  const sum = (k, name) => { const t = sums[k] || { in: 0, out: 0 }; return [name, roundMoney(t.in), roundMoney(t.out), roundMoney(t.in - t.out)]; };
  return {
    split, label, rows, opening: roundMoney(s.opening), closing: roundMoney(s.closing), revenue: roundMoney(s.revenue), expenses: roundMoney(s.expenses),
    detail: { head: ["البند", ...cols.map(([, n]) => n)], in: detail("revenue"), inAll, out: detail("expense"), outAll, net: inAll.map((v, i) => roundMoney(v - outAll[i])) },
    final: split ? [sum("male", "الشباب"), sum("female", "البنات"), sum("", "مشترك أو بدون قسم"), sum("all", "المجموع مع بعض")] : [sum("all", "المجموع")],
  };
}

function viewSheet() {
  const d = sheetData();
  const m = (n, cls = "") => `<td class="num ${cls || (n < 0 ? "text-alert" : "")}">${n ? `<span dir="ltr">${fmt.money(n)}</span>` : "—"}</td>`;
  const line = (cells, cls = "", color = "") => `<tr class="${cls}"><td>${escapeHtml(cells[0])}</td>${cells.slice(1).map((n) => m(n, color)).join("")}</tr>`;
  const title = (name) => `<h3 class="font-headline font-bold text-lg mb-2">${name}</h3>`;
  const heading = (name) => `<tr class="dp-sheet-total"><td colspan="${d.detail.head.length}">${name}</td></tr>`;
  screen.innerHTML = `
  <div dir="rtl" class="flex flex-col gap-5 font-arabic">
    <div>
      <button id="sheetBack" class="text-muted hover:text-primary text-sm flex items-center gap-1 min-h-[44px]"><span class="material-symbols-outlined">arrow_forward</span> الإعدادات</button>
      <h2 class="font-headline font-bold text-2xl">📒 المالية الكاملة</h2>
    </div>
    ${periodBar(sheet, d.label)}
    ${d.split ? `<div class="flex flex-wrap items-center gap-2"><span class="text-xs text-muted">مالية:</span>${[["", "👥 الكل"], ["male", "👨 الشباب لحال"], ["female", "👩 البنات لحال"]].map(([k, n]) => stmtChip("only", k, n, sheet.section === k)).join("")}</div>` : ""}
    <div class="grid grid-cols-3 gap-2">
      <button id="sheetAdd" class="btn-primary min-h-[48px]">+ حركة</button>
      <button id="sheetCsv" class="btn-secondary min-h-[48px]">📄 Excel</button>
      <button id="sheetPrint" class="btn-secondary min-h-[48px]">🖨️ طباعة</button>
    </div>

    <section>${title("كل الحركات")}
      <div class="dp-sheet"><table class="dp-table">
        <thead><tr><th>التاريخ</th><th>البيان</th><th>التصنيف</th>${d.split ? "<th>القسم</th>" : ""}<th>الدفع</th><th class="num">داخل</th><th class="num">خارج</th><th class="num">الرصيد</th></tr></thead>
        <tbody>
          <tr class="dp-sheet-total"><td colspan="${d.split ? 7 : 6}">الرصيد بأول الفترة</td>${m(d.opening)}</tr>
          ${d.rows.map(({ l, balance, section: s }) => `
          <tr data-tx="${escapeHtml(l.id)}" class="cursor-pointer">
            <td class="whitespace-nowrap">${fmt.date(l.date)}</td><td class="min-w-[160px]">${escapeHtml(l.description || "—")}</td>
            <td class="whitespace-nowrap">${escapeHtml(categoryName(l.category)[1])}</td>${d.split ? `<td>${SECTIONS[s] || "مشترك"}</td>` : ""}<td>${METHODS[l.method] || "—"}</td>
            ${l.type === "expense" ? `<td class="num">—</td>${m(Number(l.amount), "text-alert")}` : `${m(Number(l.amount), "text-volt")}<td class="num">—</td>`}${m(balance)}
          </tr>`).join("") || `<tr><td colspan="${d.split ? 8 : 7}" class="text-center text-muted">ما في حركات بهالفترة</td></tr>`}
          <tr class="dp-sheet-total"><td colspan="${d.split ? 5 : 4}">المجموع</td>${m(d.revenue, "text-volt")}${m(d.expenses, "text-alert")}${m(d.closing)}</tr>
        </tbody></table></div>
      <p class="text-[11px] text-muted mt-1">اضغط أي حركة لتعديلها أو حذفها. على الجوال اسحب الجدول يمين ويسار.</p>
    </section>

    <section>${title("الداخل والمصاريف بالتفصيل")}
      <div class="dp-sheet"><table class="dp-table">
        <thead><tr>${d.detail.head.map((h, i) => `<th class="${i ? "num" : ""}">${h}</th>`).join("")}</tr></thead>
        <tbody>
          ${heading("💰 داخل")}${d.detail.in.map((c) => line(c)).join("")}${line(["مجموع الداخل", ...d.detail.inAll], "dp-sheet-total", "text-volt")}
          ${heading("💸 مصاريف")}${d.detail.out.map((c) => line(c)).join("")}${line(["مجموع المصاريف", ...d.detail.outAll], "dp-sheet-total", "text-alert")}
          ${line(["الربح", ...d.detail.net], "dp-sheet-total")}
        </tbody></table></div>
    </section>

    <section id="sheetFinal">${title(d.split ? "الحساب النهائي: كل قسم لحال، والمجموع" : "الحساب النهائي")}
      <div class="dp-sheet"><table class="dp-table">
        <thead><tr><th></th><th class="num">داخل</th><th class="num">مصاريف</th><th class="num">الربح</th></tr></thead>
        <tbody>${d.final.map((c, i) => line(c, i === d.final.length - 1 ? "dp-sheet-total" : "")).join("")}</tbody></table></div>
      ${d.split ? `<p class="text-[11px] text-muted mt-1">«مشترك» مثل الإيجار: مش محسوب على قسم لحاله، بس محسوب بالمجموع.</p>` : ""}
    </section>
  </div>`;

  const go = (patch) => { Object.assign(sheet, patch); viewSheet(); };
  wirePeriodBar(sheet, go);
  $("#sheetBack").onclick = () => show("profile");
  screen.querySelectorAll("[data-only]").forEach((b) => { b.onclick = () => go({ section: b.dataset.only }); });
  screen.querySelectorAll("[data-tx]").forEach((r) => { r.onclick = () => openTxModal(r.dataset.tx); });
  $("#sheetAdd").onclick = () => openTxModal(null, sheet.section ? { gender: sheet.section } : {});
  const head = ["التاريخ", "البيان", "التصنيف", ...(d.split ? ["القسم"] : []), "الدفع", "داخل", "خارج", "الرصيد"];
  const cells = d.rows.map(({ l, balance, section: s }) => [isoDay(l.date), l.description || "", categoryName(l.category)[1], ...(d.split ? [SECTIONS[s] || "مشترك"] : []), METHODS[l.method] || "",
    l.type === "expense" ? "" : roundMoney(Number(l.amount)), l.type === "expense" ? roundMoney(Number(l.amount)) : "", balance]);
  const gap = Array(d.split ? 4 : 3).fill("");
  const totalRow = ["المجموع", ...gap, d.revenue, d.expenses, d.closing], openRow = ["الرصيد بأول الفترة", ...gap, "", "", d.opening];
  const detailRows = [["داخل"], ...d.detail.in, ["مجموع الداخل", ...d.detail.inAll], ["مصاريف"], ...d.detail.out, ["مجموع المصاريف", ...d.detail.outAll], ["الربح", ...d.detail.net]];
  const finalHead = ["الحساب النهائي", "داخل", "مصاريف", "الربح"];
  $("#sheetCsv").onclick = () => downloadCSV(`finance-${isoDay(Date.now())}.csv`, head, [openRow, ...cells, totalRow, [], d.detail.head, ...detailRows, [], finalHead, ...d.final]);
  $("#sheetPrint").onclick = () => {
    const table = (h, rows) => `<table><thead><tr>${h.map((x) => `<th>${x}</th>`).join("")}</tr></thead><tbody>${rows.map((r) =>
      `<tr class="${/^(المجموع|مجموع|الربح|الرصيد|داخل$|مصاريف$)/.test(r[0]) ? "tot" : ""}">${h.map((_, i) => `<td${typeof r[i] === "number" ? ' dir="ltr"' : ""}>${typeof r[i] === "number" ? r[i].toFixed(2) : escapeHtml(r[i] ?? "")}</td>`).join("")}</tr>`).join("")}</tbody></table><br>`;
    openPrintWindow(`المالية الكاملة ${escapeHtml(gymName())}`, `<h1>${escapeHtml(gymName())} — المالية الكاملة</h1>
      <div class="sub">${sheet.section && d.split ? `قسم ${sheet.section === "male" ? "الشباب" : "البنات"} · ` : ""}${d.label} · المبالغ بالدولار</div>
      ${table(head, [openRow, ...cells, totalRow])}${table(d.detail.head, detailRows)}${table(finalHead, d.final)}`, 900);
  };
}

/* ============================================================
   REPORTS  (docs/design/reports_unified)
   ============================================================ */
let reportOffset = 0;

function reportMonth(offset) {
  const d = new Date();
  d.setDate(1);
  d.setHours(0, 0, 0, 0);
  d.setMonth(d.getMonth() + offset);
  return d;
}

function viewReports() {
  const base = reportMonth(reportOffset);
  const mStart = base.getTime();
  const next = new Date(base); next.setMonth(base.getMonth() + 1);
  const mEnd = next.getTime();
  const prevStart = (() => { const p = new Date(base); p.setMonth(base.getMonth() - 1); return p.getTime(); })();

  const ledger = store.here("ledger");
  const members = store.here("members");
  const inRange = (l) => l.date >= mStart && l.date < mEnd;

  const rev = ledger.filter((l) => l.type === "revenue" && inRange(l)).reduce((s, l) => s + Number(l.amount || 0), 0);
  const prevRev = ledger.filter((l) => l.type === "revenue" && l.date >= prevStart && l.date < mStart).reduce((s, l) => s + Number(l.amount || 0), 0);
  const growth = prevRev > 0 ? ((rev - prevRev) / prevRev) * 100 : 0;
  const netGrowth = members.filter((m) => m.joinDate >= mStart && m.joinDate < mEnd).length;
  // Count by the actual expiry window (don't trust the stored status, which goes
  // stale once a member is renewed) so past months report correctly.
  const expiredInMonth = members.filter((m) => m.status !== "frozen" && m.expiresAt >= mStart && m.expiresAt < mEnd).length;
  const activeNow = members.filter((m) => effStatus(m) !== "expired").length;
  const retention = activeNow + expiredInMonth > 0 ? Math.round((activeNow / (activeNow + expiredInMonth)) * 100) : 0;

  // Weekly revenue trend within the month (7 bars like the design)
  const daysInMonth = Math.round((mEnd - mStart) / DAY);
  const weekCount = 7;
  const per = Math.ceil(daysInMonth / weekCount);
  const weekly = [];
  for (let i = 0; i < weekCount; i++) {
    const ws = mStart + i * per * DAY;
    const we = Math.min(ws + per * DAY, mEnd);
    weekly.push(ledger.filter((l) => l.type === "revenue" && l.date >= ws && l.date < we).reduce((s, l) => s + Number(l.amount || 0), 0));
  }
  const wkMax = Math.max(...weekly, 1);
  const hotIdx = weekly.map((v, i) => [v, i]).sort((a, b) => b[0] - a[0]).slice(0, 2).map(([, i]) => i);

  // Plan distribution
  const PLAN_BI = { regular: ["Regular", "عادي"], pro: ["Pro", "اخترافي"], half: ["Half", "نص"] };
  const planCounts = {};
  members.forEach((m) => { if (effStatus(m) !== "expired") planCounts[m.plan] = (planCounts[m.plan] || 0) + 1; });
  const totalPlans = Object.values(planCounts).reduce((a, b) => a + b, 0) || 1;
  const planOrder = ["regular", "pro", "half"];
  const dist = planOrder.filter((p) => planCounts[p]).slice(0, 3)
    .map((p, i) => ({ p, pct: Math.round((planCounts[p] / totalPlans) * 100), cls: ["bg-primary", "bg-accent", "bg-muted"][i], txtCls: ["text-primary", "text-accent", "text-muted"][i] }));

  const arDigits = (n) => String(n).replace(/\d/g, (d) => "0123456789"[d]);
  const monthNum = String(base.getMonth() + 1).padStart(2, "0");

  screen.innerHTML = `
  <!-- Page Header -->
  <div class="space-y-1">
    <h2 class="font-headline text-2xl font-bold uppercase tracking-tight text-on-surface">📊 Monthly Reports</h2>
    <p class="font-arabic text-sm text-muted">التقارير الشهرية</p>
  </div>

  <!-- Date Selector -->
  <div class="bg-surface-container cyber-border rounded-lg p-3 flex justify-between items-center relative overflow-hidden">
    <div class="absolute inset-0 bg-gradient-to-r from-primary/5 to-transparent pointer-events-none"></div>
    <button id="repPrev" class="p-2 text-muted hover:text-primary transition-colors relative z-10"><span class="material-symbols-outlined">chevron_left</span></button>
    <div class="text-center relative z-10">
      <div class="font-headline font-bold text-primary tracking-widest neon-text" dir="ltr">${monthNum} — ${base.getFullYear()}</div>
      <div class="font-arabic text-xs text-muted mt-0.5">شهر ${arDigits(Number(monthNum))} / ${arDigits(base.getFullYear())}</div>
    </div>
    <button id="repNext" class="p-2 text-muted hover:text-primary transition-colors relative z-10 ${reportOffset >= 0 ? "invisible" : ""}"><span class="material-symbols-outlined">chevron_right</span></button>
  </div>

  <!-- Key Metrics Grid -->
  <div class="grid grid-cols-2 gap-4">
    <div class="col-span-2 bg-surface cyber-border rounded-lg p-5 relative overflow-hidden active:scale-[0.98] transition-transform">
      <div class="absolute bottom-[-10px] right-[-10px] opacity-10 text-primary">
        <span class="material-symbols-outlined text-[100px]" style="font-variation-settings:'FILL' 1;">account_balance_wallet</span>
      </div>
      <div class="flex justify-between items-start mb-2">
        <div>
          <p class="font-label text-[10px] uppercase tracking-widest text-muted">💰 Total Revenue</p>
          <p class="font-arabic text-[10px] text-muted leading-none">إجمالي الإيرادات</p>
        </div>
        <span class="material-symbols-outlined text-accent">trending_up</span>
      </div>
      <div class="mt-4 flex items-baseline gap-2">
        <span class="font-display text-4xl font-bold text-on-surface tabular-nums" dir="ltr">${fmt.money(Math.round(rev))}</span>
      </div>
      <div class="mt-2 flex items-center gap-1 text-xs text-accent">
        <span class="material-symbols-outlined text-[14px]">${growth >= 0 ? "arrow_upward" : "arrow_downward"}</span>
        <span>${Math.abs(growth).toFixed(1)}% vs last month</span>
      </div>
    </div>
    <div class="bg-surface cyber-border rounded-lg p-4 relative overflow-hidden active:scale-[0.98] transition-transform">
      <div class="mb-2">
        <p class="font-label text-[10px] uppercase tracking-widest text-muted">📈 Net Growth</p>
        <p class="font-arabic text-[10px] text-muted leading-none">صافي النمو</p>
      </div>
      <div class="mt-4">
        <span class="font-display text-3xl font-bold text-accent tabular-nums neon-text-pink">${netGrowth >= 0 ? "+" : ""}${netGrowth}</span>
      </div>
      <div class="mt-1 text-xs text-muted font-headline">New Members</div>
    </div>
    <div class="bg-surface cyber-border rounded-lg p-4 relative overflow-hidden active:scale-[0.98] transition-transform">
      <div class="mb-2">
        <p class="font-label text-[10px] uppercase tracking-widest text-muted">🔁 Retention</p>
        <p class="font-arabic text-[10px] text-muted leading-none">معدل الاحتفاظ</p>
      </div>
      <div class="mt-4">
        <span class="font-display text-3xl font-bold text-on-surface tabular-nums">${retention}<span class="text-lg">%</span></span>
      </div>
      <div class="w-full bg-surface-container-highest h-1.5 rounded-full mt-2 overflow-hidden">
        <div class="bg-frost-fixed h-full rounded-full" style="width:${retention}%"></div>
      </div>
    </div>
  </div>

  <!-- Financial Chart -->
  <div class="bg-surface cyber-border rounded-lg p-5">
    <div class="flex justify-between items-center mb-6">
      <div>
        <p class="font-label text-xs uppercase tracking-widest text-on-surface">📈 Revenue Trend</p>
        <p class="font-arabic text-[10px] text-muted">اتجاه الإيرادات</p>
      </div>
    </div>
    <div class="h-32 flex items-end justify-between gap-1 w-full mt-4">
      ${weekly.map((v, i) => `
        <div class="w-full ${hotIdx.includes(i) ? "bar-chart-fill-pink" : "bar-chart-fill"} rounded-t-sm transition-all duration-500"
             style="height:${Math.max(6, Math.round((v / wkMax) * 100))}%"></div>`).join("")}
    </div>
    <div class="flex justify-between mt-2 text-[10px] text-muted font-headline">
      ${weekly.map((_, i) => `<span class="w-full text-center">${i * per + 1 <= daysInMonth ? `${i * per + 1}-${Math.min((i + 1) * per, daysInMonth)}` : ""}</span>`).join("")}
    </div>
  </div>

  <!-- Subscriber Breakdown -->
  <div class="bg-surface cyber-border rounded-lg p-5">
    <div class="mb-4">
      <p class="font-label text-xs uppercase tracking-widest text-on-surface">🥧 Plan Distribution</p>
      <p class="font-arabic text-[10px] text-muted">توزيع الخطط</p>
    </div>
    <div class="space-y-4">
      ${dist.map(({ p, pct, cls, txtCls }) => `
        <div>
          <div class="flex justify-between text-sm mb-1">
            <span class="font-headline font-bold text-on-surface">${PLAN_BI[p][0]} / ${PLAN_BI[p][1]}</span>
            <span class="${txtCls} font-headline font-bold tabular-nums">${pct}%</span>
          </div>
          <div class="w-full bg-surface-container-highest h-2 rounded-full overflow-hidden">
            <div class="${cls} h-full rounded-full" style="width:${pct}%"></div>
          </div>
        </div>`).join("")}
    </div>
  </div>

  <!-- Export Action -->
  <button id="repExport" class="w-full bg-primary text-black font-headline font-bold py-4 rounded-lg flex items-center justify-center gap-2 uppercase tracking-wide hover:bg-white transition-colors active:scale-[0.98] neon-shadow mt-4">
    <span class="material-symbols-outlined">download</span>
    <div class="flex flex-col items-start leading-none text-left">
      <span>📄 Export PDF</span>
      <span class="font-arabic text-[10px] mt-0.5 opacity-80 normal-case">تصدير PDF</span>
    </div>
  </button>`;

  $("#repPrev").onclick = () => { reportOffset--; viewReports(); };
  $("#repNext").onclick = () => { reportOffset++; viewReports(); };
  // "Export PDF" — the print window doubles as Save-as-PDF on every OS.
  $("#repExport").onclick = () => printMonthlyReport();
}

/* ============================================================
   PROFILE  (docs/design/profile_unified)
   ============================================================ */
function viewProfile() {
  const licInfo = effectiveLicense();
  const lic = licInfo.lic;
  const isOnline = codesDbMode();

  screen.innerHTML = `
  <div class="grid-bg -mx-4 -my-5 md:-mx-8 md:-my-8 px-4 py-6 md:px-8 md:py-8 space-y-6 md:space-y-8">

    <!-- Mobile Header Profile -->
    <div class="md:hidden flex flex-col items-center justify-center mb-8 cyber-card p-6 rounded-lg">
      <div class="w-24 h-24 rounded-full overflow-hidden neon-border neon-shadow mb-4 relative group cursor-pointer transition-transform active:scale-95">
        <img class="w-full h-full object-cover" src="assets/icons/icon-192.png" alt="Digital Pulse"/>
        <div class="absolute inset-0 bg-black/50 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity">
          <span class="material-symbols-outlined text-primary">edit</span>
        </div>
      </div>
      <h2 class="text-white font-headline text-2xl font-bold tracking-tighter uppercase">${escapeHtml(gymName())}</h2>
      <div class="flex flex-col items-center mt-1">
        <span class="text-muted font-body text-sm">System Admin</span>
        <span class="font-arabic text-muted text-xs mt-0.5">مدير النظام</span>
      </div>
      <div class="mt-4 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-sm border ${isOnline ? "bg-primary/10 border-primary/30" : "bg-alert/10 border-alert/30"}">
        <span class="w-2 h-2 rounded-full ${isOnline ? "bg-primary animate-pulse" : "bg-alert"}"></span>
        <span class="text-[10px] font-label tracking-widest uppercase ${isOnline ? "text-primary" : "text-alert"}">${isOnline ? "SYSTEM ACTIVE" : "OFFLINE / بدون اتصال"}</span>
      </div>
    </div>

    ${splitOn() ? `<div class="flex flex-col gap-2"><p class="font-arabic text-sm" dir="rtl">اختر القسم اللي بدك تشتغل فيه:</p>${sectionBar()}</div>` : ""}
    <button type="button" id="sheetRow" dir="rtl" class="w-full text-start bg-surface-container-high border border-primary rounded-xl p-4 flex items-center justify-between gap-3 active:scale-[0.98] transition-transform">
      <span class="min-w-0"><b class="block font-arabic text-base">📒 المالية الكاملة</b><span class="block font-arabic text-xs text-muted mt-1">جدول مثل Excel: كل داخل وخارج ومصروف${splitOn() ? "، والشباب والبنات كل قسم لحال ومع بعض" : ""}</span></span>
      <span class="material-symbols-outlined">chevron_left</span>
    </button>

    <div class="grid grid-cols-1 lg:grid-cols-2 gap-6">
      <!-- Account Security -->
      <section class="cyber-card p-6 hover:bg-[#1a1a1a] transition-colors duration-300 rounded-lg">
        <div class="flex items-center justify-between mb-6 border-b border-outline-variant pb-4">
          <div>
            <h3 class="font-headline text-lg font-bold uppercase tracking-tight text-white">🔐 Account Security</h3>
            <p class="font-arabic text-muted text-sm">أمان الحساب</p>
          </div>
          <span class="material-symbols-outlined text-muted">security</span>
        </div>
        <div class="space-y-4">
          <div class="flex items-center justify-between">
            <div class="min-w-0">
              <p class="font-body text-sm font-medium text-on-surface uppercase tracking-wider">Signed in as / <span class="font-arabic normal-case">مسجّل الدخول بـ</span></p>
              <p id="secSignedInAs" class="text-primary text-xs mt-1 font-headline truncate" dir="ltr">${escapeHtml(currentIdentity())}</p>
            </div>
            <span class="material-symbols-outlined text-primary shrink-0">account_circle</span>
          </div>
          <div class="h-px bg-outline-variant w-full"></div>
          <div class="flex items-center justify-between group cursor-pointer" id="secChangePw">
            <div>
              <p class="font-body text-sm font-medium text-on-surface uppercase tracking-wider">Website Password / <span class="font-arabic normal-case">كلمة سر الموقع</span></p>
              <p class="text-muted text-xs mt-1 font-headline">Change your login password / تغيير كلمة سر الدخول</p>
            </div>
            <button class="text-primary text-sm font-label uppercase tracking-widest group-hover:underline">Edit</button>
          </div>
          <div class="h-px bg-outline-variant w-full"></div>
          <div class="flex items-center justify-between group cursor-pointer" id="secRestore">
            <div>
              <p class="font-body text-sm font-medium text-on-surface uppercase tracking-wider">Restore Backup</p>
              <p class="text-muted text-xs mt-1 font-headline">Import facility data JSON</p>
            </div>
            <button class="text-primary text-sm font-label uppercase tracking-widest group-hover:underline">Import</button>
          </div>
          <div class="h-px bg-outline-variant w-full"></div>
          <div class="flex items-center justify-between group cursor-pointer" id="secCloudSync">
            <div>
              <p class="font-body text-sm font-medium text-on-surface uppercase tracking-wider">☁️ Cloud Sync / <span class="font-arabic normal-case">مزامنة سحابية</span></p>
              <p id="syncStatusText" class="text-muted text-xs mt-1 font-headline">Backup &amp; sync now / رفع نسخة الآن</p>
            </div>
            <button class="text-primary text-sm font-label uppercase tracking-widest group-hover:underline">Sync</button>
          </div>
          <div class="h-px bg-outline-variant w-full"></div>
          <div class="flex items-center justify-between group cursor-pointer" id="secDriveBackup">
            <div>
              <p class="font-body text-sm font-medium text-on-surface uppercase tracking-wider">☁️ Google Drive Backup /<span class="font-arabic normal-case">نسخ Google Drive</span></p>
              <p id="driveStatusText" class="text-muted text-xs mt-1 font-headline">Automatic backup to your Drive / نسخ تلقائي إلى درايفك</p>
            </div>
            <button class="text-primary text-sm font-label uppercase tracking-widest group-hover:underline">Configure</button>
          </div>
          <div class="h-px bg-outline-variant w-full"></div>
          <div class="flex items-center justify-between group cursor-pointer" id="secCheckSync">
            <div>
              <p class="font-body text-sm font-medium text-on-surface uppercase tracking-wider">🔍 Verify Sync / <span class="font-arabic normal-case">تأكد من المزامنة</span></p>
              <p class="text-muted text-xs mt-1 font-headline">قارن جهازك بآخر نسخة مرفوعة — عدد بعدد</p>
            </div>
            <button class="text-primary text-sm font-label uppercase tracking-widest group-hover:underline">Check</button>
          </div>
          <div class="h-px bg-outline-variant w-full"></div>
          <div class="flex items-center justify-between group cursor-pointer" id="secExport">
            <div>
              <p class="font-body text-sm font-medium text-on-surface uppercase tracking-wider">Export Backup / <span class="font-arabic normal-case">تصدير نسخة</span></p>
              <p class="text-muted text-xs mt-1 font-headline">Download facility data JSON</p>
            </div>
            <button class="text-primary text-sm font-label uppercase tracking-widest group-hover:underline">Export</button>
          </div>
          <div class="h-px bg-outline-variant w-full"></div>
          <div class="flex items-center justify-between group cursor-pointer" id="secCsv">
            <div>
              <p class="font-body text-sm font-medium text-on-surface uppercase tracking-wider">Export CSV / <span class="font-arabic normal-case">تصدير جداول Excel</span></p>
              <p class="text-muted text-xs mt-1 font-headline">Members + ledger spreadsheets (UTF‑8) / ملفات الأعضاء والمالية</p>
            </div>
            <button class="text-primary text-sm font-label uppercase tracking-widest group-hover:underline">CSV</button>
          </div>
          <div class="h-px bg-outline-variant w-full"></div>
          <div class="flex items-center justify-between group cursor-pointer" id="secReset">
            <div>
              <p class="font-body text-sm font-medium text-on-surface uppercase tracking-wider">Reset Data</p>
              <p class="text-muted text-xs mt-1 font-headline">Erase all data (members, devices, finance) / مسح كل البيانات</p>
            </div>
            <button class="text-primary text-sm font-label uppercase tracking-widest group-hover:underline">Reset</button>
          </div>
          <input type="file" id="importFile" accept=".json" class="hidden" />
        </div>
      </section>

      <!-- App Preferences -->
      <section class="cyber-card p-6 hover:bg-[#1a1a1a] transition-colors duration-300 rounded-lg">
        <div class="flex items-center justify-between mb-6 border-b border-outline-variant pb-4">
          <div>
            <h3 class="font-headline text-lg font-bold uppercase tracking-tight text-white">🎛️ App Preferences</h3>
            <p class="font-arabic text-muted text-sm">تفضيلات التطبيق</p>
          </div>
          <span class="material-symbols-outlined text-muted">tune</span>
        </div>
        <div class="space-y-6">
          <div class="flex items-center justify-between group cursor-pointer" id="gymNameRow">
            <div>
              <p class="font-body text-sm font-medium text-on-surface uppercase tracking-wider">Gym Name / <span class="font-arabic normal-case">اسم النادي</span></p>
              <p class="text-muted text-xs mt-1 font-headline" id="gymNameVal">${escapeHtml(gymName())}</p>
            </div>
            <button class="text-primary text-sm font-label uppercase tracking-widest group-hover:underline">Edit</button>
          </div>
          <div class="h-px bg-outline-variant w-full"></div>
          <div class="flex items-center justify-between group cursor-pointer" id="planPricesRow">
            <div>
              <p class="font-body text-sm font-medium text-on-surface uppercase tracking-wider">Plan Prices / <span class="font-arabic normal-case">أسعار الباقات</span></p>
              <p class="text-muted text-xs mt-1 font-headline">Default price per plan</p>
            </div>
            <button class="text-primary text-sm font-label uppercase tracking-widest group-hover:underline">Edit</button>
          </div>
          <div class="h-px bg-outline-variant w-full"></div>
          <div class="flex items-center justify-between gap-4">
            <div>
              <p class="font-body text-sm font-medium text-on-surface uppercase tracking-wider">Trainers' page / <span class="font-arabic normal-case">صفحة المدربين</span></p>
              <p class="text-muted text-xs mt-1 font-arabic" dir="rtl">رابط خاص لكل مدرب: يسجّل أعضاء جدد ويشوف مين انتهى ومين توقف من متدربيه فقط</p>
            </div>
            <label class="relative inline-flex items-center cursor-pointer shrink-0">
              <input id="trainerPortalToggle" ${trainerPortalOn() ? "checked" : ""} class="sr-only peer" type="checkbox" aria-label="صفحة المدربين / Trainers' page"/>
              <div class="w-11 h-6 bg-surface-container-highest rounded-full peer after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:after:translate-x-full peer-checked:bg-primary"></div>
            </label>
          </div>
          <div class="h-px bg-outline-variant w-full"></div>
          <div class="flex items-center justify-between gap-4">
            <div>
              <p class="font-body text-sm font-medium text-on-surface uppercase tracking-wider">Men / Women / <span class="font-arabic normal-case">فصل الشباب عن البنات</span></p>
              <p class="text-muted text-xs mt-1 font-arabic" dir="rtl">قسم للشباب وقسم للبنات: كل قسم كأنه تطبيق لحاله: أعضاؤه ومدربينه وأجهزته وماليته</p>
            </div>
            <label class="relative inline-flex items-center cursor-pointer shrink-0">
              <input id="splitToggle" ${splitOn() ? "checked" : ""} class="sr-only peer" type="checkbox" aria-label="فصل الشباب عن البنات / Separate men and women"/>
              <div class="w-11 h-6 bg-surface-container-highest rounded-full peer after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:after:translate-x-full peer-checked:bg-primary"></div>
            </label>
          </div>
          <div class="h-px bg-outline-variant w-full"></div>
          <div class="flex items-center justify-between">
            <div>
              <p class="font-body text-sm font-medium text-on-surface uppercase tracking-wider">Language / اللغة</p>
              <p class="text-muted text-xs mt-1 font-headline">${currentLang() === "ar" ? "العربية" : "English"}</p>
            </div>
            <div class="bg-surface-container-highest rounded-full p-1 flex">
              <button data-lang="en" class="lang-btn px-4 py-2.5 rounded-full font-label text-[11px] tracking-widest uppercase transition-colors">ENG</button>
              <button data-lang="ar" class="lang-btn px-4 py-2.5 rounded-full font-arabic text-sm hover:text-white transition-colors">عربي</button>
            </div>
          </div>
          <div class="h-px bg-outline-variant w-full"></div>
          <div class="flex items-center justify-between">
            <div>
              <p class="font-body text-sm font-medium text-on-surface uppercase tracking-wider">Theme Mode</p>
              <p class="text-muted text-xs mt-1 font-headline">Dark Mode (Forced)</p>
            </div>
            <label class="relative inline-flex items-center cursor-not-allowed">
              <input checked class="sr-only peer" disabled type="checkbox"/>
              <div class="w-11 h-6 bg-surface-container-highest peer-focus:outline-none rounded-full peer after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:after:translate-x-full peer-checked:after:border-white peer-checked:bg-primary opacity-70"></div>
            </label>
          </div>
          <div class="h-px bg-outline-variant w-full"></div>
          <div class="flex items-center justify-between">
            <div>
              <p class="font-body text-sm font-medium text-on-surface uppercase tracking-wider">Haptic Feedback</p>
              <p class="text-muted text-xs mt-1 font-headline">Tactile responses</p>
            </div>
            <label class="relative inline-flex items-center cursor-pointer">
              <input id="hapticToggle" class="sr-only peer" type="checkbox" ${localStorage.getItem("dp_haptic") !== "0" ? "checked" : ""}/>
              <div class="w-11 h-6 bg-surface-container-highest peer-focus:outline-none rounded-full peer after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:after:translate-x-full peer-checked:after:border-white peer-checked:bg-primary"></div>
            </label>
          </div>
        </div>
      </section>

      <!-- System Info & Logout -->
      <section class="lg:col-span-2 grid grid-cols-1 md:grid-cols-2 gap-6">
        <section class="cyber-card p-6 hover:bg-[#1a1a1a] transition-colors duration-300 rounded-lg">
          <div class="flex items-center justify-between mb-6 border-b border-outline-variant pb-4">
            <div>
              <h3 class="font-headline text-lg font-bold uppercase tracking-tight text-white">📜 System License</h3>
              <p class="font-arabic text-muted text-sm">ترخيص النظام</p>
            </div>
            <span class="material-symbols-outlined text-muted">verified_user</span>
          </div>
          <div class="space-y-4">
            <div class="flex items-center justify-between">
              <div>
                <p class="font-body text-sm font-medium text-on-surface uppercase tracking-wider">App Version / إصدار التطبيق</p>
                <p class="font-arabic text-muted text-[10px] mt-0.5">نسخة الويب والـAPK</p>
                <p class="text-primary font-headline text-xs mt-1" dir="ltr">v${appConfig.appVersion} (commit ${COMMIT_SHA || "local"})</p>
              </div>
              <button id="checkUpdateBtn" type="button" class="flex items-center gap-1 text-primary text-xs font-label uppercase tracking-widest hover:underline whitespace-nowrap">
                <span class="material-symbols-outlined text-base">refresh</span>تحقّق
              </button>
            </div>
            <div class="h-px bg-outline-variant w-full"></div>
            <div class="flex items-center justify-between">
              <div>
                <p class="font-body text-sm font-medium text-on-surface uppercase tracking-wider">License Key</p>
                <p class="font-arabic text-muted text-[10px] mt-0.5">مفتاح الترخيص</p>
                <p class="text-muted font-headline text-xs mt-1" dir="ltr">DP-${escapeHtml(lic.code)}</p>
              </div>
              <button id="copyKey" class="text-primary text-sm font-label uppercase tracking-widest hover:underline">Copy</button>
            </div>
            <div class="h-px bg-outline-variant w-full"></div>
            <div class="flex items-center justify-between">
              <div>
                <p class="font-body text-sm font-medium text-on-surface uppercase tracking-wider">Registered to / <span class="font-arabic normal-case">المسجّل باسم</span></p>
                <p class="text-primary font-headline text-sm mt-1">${escapeHtml(lic.owner || "—")}</p>
              </div>
              <span class="material-symbols-outlined text-primary text-lg">badge</span>
            </div>
            <div class="h-px bg-outline-variant w-full"></div>
            <div class="flex items-center justify-between">
              <div>
                <p class="font-body text-sm font-medium text-on-surface uppercase tracking-wider">Tier / <span class="font-arabic normal-case">الباقة</span></p>
                <p class="text-primary font-headline text-sm mt-1">${tierLabel(lic.tier)}</p>
              </div>
              <span class="material-symbols-outlined text-primary text-lg">workspace_premium</span>
            </div>
            <div class="h-px bg-outline-variant w-full"></div>
            <div class="flex items-center justify-between">
              <div>
                <p class="font-body text-sm font-medium text-on-surface uppercase tracking-wider">Remaining Time</p>
                <p class="font-arabic text-muted text-[10px] mt-0.5">المدة المتبقية</p>
                <p class="text-primary text-xs mt-1 font-bold tracking-wider uppercase font-headline">${licInfo.left === Infinity ? "♾️ دائم / LIFETIME" : licInfo.left + " Days / يومًا"}</p>
              </div>
              <div class="w-2 h-2 rounded-full bg-primary animate-pulse"></div>
            </div>
          </div>
        </section>

        <!-- Activation Code Management -->
        <section class="cyber-card p-6 hover:bg-[#1a1a1a] transition-colors duration-300 rounded-lg">
          <div class="flex items-center justify-between mb-6 border-b border-outline-variant pb-4">
            <div>
              <h3 class="font-headline text-lg font-bold uppercase tracking-tight text-white">🔑 Activation Code</h3>
              <p class="font-arabic text-muted text-sm">كود التفعيل</p>
            </div>
            <span class="material-symbols-outlined text-muted">vpn_key</span>
          </div>
          <div class="space-y-4">
            <div class="flex items-center justify-between">
              <div>
                <p class="font-body text-sm font-medium text-on-surface uppercase tracking-wider">Current Code / <span class="font-arabic normal-case">الكود الحالي</span></p>
                <p class="text-muted text-xs mt-1 font-headline">To renew or upgrade, contact us / للتجديد أو الترقية تواصل معنا</p>
              </div>
              <a href="${escapeHtml(contactLink("مرحباً، أريد تجديد اشتراكي في Digital Pulse"))}" target="_blank" rel="noopener" class="text-primary text-sm font-label uppercase tracking-widest hover:underline">Renew / تجديد</a>
            </div>
            <div class="h-px bg-outline-variant w-full"></div>
            <div class="flex items-center justify-between">
              <div>
                <p class="font-body text-sm font-medium text-on-surface uppercase tracking-wider">License Owner / <span class="font-arabic normal-case">المالك</span></p>
                <p class="text-primary font-headline text-sm mt-1">${escapeHtml(lic.owner || "—")}</p>
              </div>
              <span class="material-symbols-outlined text-primary text-lg">person</span>
            </div>
            <div class="h-px bg-outline-variant w-full"></div>
            <div class="flex items-center justify-between">
              <div>
                <p class="font-body text-sm font-medium text-on-surface uppercase tracking-wider">Tier / <span class="font-arabic normal-case">الباقة</span></p>
                <p class="text-primary font-headline text-sm mt-1">${tierLabel(lic.tier)}</p>
              </div>
              <span class="material-symbols-outlined text-primary text-lg">workspace_premium</span>
            </div>
            <div class="h-px bg-outline-variant w-full"></div>
            <div class="flex items-center justify-between">
              <div>
                <p class="font-body text-sm font-medium text-on-surface uppercase tracking-wider">Remaining Time</p>
                <p class="font-arabic text-muted text-[10px] mt-0.5">المدة المتبقية</p>
                <p class="text-primary text-xs mt-1 font-bold tracking-wider uppercase font-headline">${licInfo.left === Infinity ? "♾️ دائم / LIFETIME" : licInfo.left + " Days / يومًا"}</p>
              </div>
              <div class="w-2 h-2 rounded-full bg-primary animate-pulse"></div>
            </div>
          </div>
        </section>

        <!-- Audit Log Section -->
        <section class="cyber-card p-6">
          <div class="flex items-center justify-between mb-6 border-b border-outline-variant pb-4">
            <div>
              <h3 class="font-headline text-lg font-bold uppercase tracking-tight text-white">📋 Audit Log</h3>
              <p class="font-arabic text-muted text-sm">سجل العمليات</p>
            </div>
            <span class="material-symbols-outlined text-muted">history</span>
          </div>
          <div id="auditLogContainer" class="space-y-2 max-h-[400px] overflow-y-auto">
            <p class="text-center text-muted text-sm py-4">Loading audit log...</p>
          </div>
          <div class="flex justify-end gap-2 mt-4">
            <button id="auditLogRefresh" class="px-3 py-2 bg-primary text-black text-xs font-bold uppercase rounded-xl hover:bg-white active:scale-95 transition-all flex items-center gap-1">
              <span class="material-symbols-outlined text-[16px]">refresh</span> Refresh
            </button>
            <button id="auditLogExport" class="px-3 py-2 border border-primary text-primary text-xs font-bold uppercase rounded-xl hover:bg-primary/10 active:scale-95 transition-all flex items-center gap-1">
              <span class="material-symbols-outlined text-[16px]">download</span> Export CSV
            </button>
          </div>
        </section>

        <section class="cyber-card p-6 flex flex-col justify-between rounded-lg">
          <div>
            <div class="mb-4 pb-4 border-b border-outline-variant">
              <div class="flex items-center justify-between mb-2">
                <div>
                  <h3 class="font-headline text-sm font-bold uppercase tracking-tight text-primary">👨‍💻 Team Identity</h3>
                  <p class="font-arabic text-muted text-[10px]">هوية الفريق</p>
                </div>
                <span class="material-symbols-outlined text-primary text-sm">hub</span>
              </div>
              <div class="flex items-center gap-3">
                <div class="w-8 h-8 rounded-full bg-surface-container-highest border border-primary/30 flex items-center justify-center neon-shadow">
                  <span class="material-symbols-outlined text-primary text-xs">terminal</span>
                </div>
                <div>
                  <p class="font-headline text-lg font-bold tracking-tighter text-on-surface uppercase">hitik</p>
                  <p class="text-muted text-[10px] font-body tracking-wider">Built by hitik / <span class="font-arabic">صُنع بواسطة hitik</span></p>
                </div>
              </div>
            </div>
            <div class="mb-4 pb-4 border-b border-outline-variant">
              <div class="flex items-center justify-between mb-2">
                <div>
                  <h3 class="font-headline text-sm font-bold uppercase tracking-tight text-primary">📞 Team Contact</h3>
                  <p class="font-arabic text-muted text-[10px]">جهة اتصال الفريق</p>
                </div>
                <span class="material-symbols-outlined text-primary text-sm">contact_support</span>
              </div>
              <div class="flex items-center gap-3">
                <div class="w-8 h-8 rounded-full bg-surface-container-highest border border-primary/30 flex items-center justify-center neon-shadow">
                  <span class="material-symbols-outlined text-primary text-xs">call</span>
                </div>
                <div>
                  <p class="font-headline text-lg font-bold tracking-tighter text-on-surface" dir="ltr">+972568802803</p>
                  <p class="text-muted text-[10px] font-body tracking-wider uppercase">WhatsApp / Signal</p>
                </div>
              </div>
            </div>
            <div class="flex items-center justify-between border-b border-outline-variant pb-2">
              <div>
                <h3 class="font-headline text-sm font-bold uppercase tracking-tight text-muted">🛠️ System Build</h3>
              </div>
              <span class="material-symbols-outlined text-primary text-sm">memory</span>
            </div>
            <p class="text-center text-[10px] text-muted tracking-widest uppercase font-headline mt-4">DIGITAL PULSE v1.0 · CYBER ATHLETIC EDITION</p>
          </div>

          <div class="flex flex-col gap-4 mt-4">
            <button id="exportBtn2" class="w-full border border-primary text-primary font-headline uppercase font-bold tracking-widest text-lg py-4 rounded-lg flex flex-col items-center justify-center hover:bg-primary/10 transition-all active:scale-95">
              <div class="flex items-center gap-2">
                <span class="material-symbols-outlined">download</span>
                <span>EXPORT DATA</span>
              </div>
              <span class="font-arabic text-xs mt-1 opacity-70 normal-case">تصدير البيانات</span>
            </button>
            <button id="logoutBtn" class="w-full bg-alert text-white font-headline uppercase font-bold tracking-widest text-lg py-4 rounded-lg flex flex-col items-center justify-center hover:bg-[#e62e5c] transition-all active:scale-95 alert-glow border border-alert">
              <div class="flex items-center gap-2">
                <span class="material-symbols-outlined">logout</span>
                <span>LOGOUT</span>
              </div>
              <span class="font-arabic text-xs mt-1 opacity-90 normal-case">تسجيل الخروج</span>
            </button>
          </div>
        </section>
      </section>
    </div>
  </div>`;

  // language pill state
  const paintLang = () => {
    document.querySelectorAll(".lang-btn").forEach((b) => {
      const active = b.dataset.lang === currentLang();
      b.classList.toggle("bg-primary", active);
      b.classList.toggle("text-black", active);
      b.classList.toggle("text-muted", !active);
    });
  };
  paintLang();
  document.querySelectorAll(".lang-btn").forEach((b) =>
    b.addEventListener("click", () => { i18n.setLang(b.dataset.lang); paintLang(); }));

  $("#sheetRow").onclick = () => show("sheet");
  $("#gymNameRow").onclick = openGymNameModal;
  $("#trainerPortalToggle").onchange = (e) => {
    if (!setTrainerPortal(e.target.checked)) e.target.checked = !e.target.checked;
  };
  wireSectionBar(screen);
  $("#splitToggle").onchange = (e) => {
    if (!setSplit(e.target.checked)) e.target.checked = !e.target.checked;
  };
  $("#planPricesRow").onclick = () => openPlanPrices();
  $("#copyKey").onclick = async () => {
    try { await navigator.clipboard.writeText(`DP-${lic.code}`); showToast("Copied / تم النسخ"); }
    catch { showToast("Copy failed / فشل النسخ", "err"); }
  };
  $("#checkUpdateBtn").onclick = () => enforceUpdateIfNeeded(true);
  $("#hapticToggle")?.addEventListener("change", (e) =>
    localStorage.setItem("dp_haptic", e.target.checked ? "1" : "0"));
  $("#secChangePw").onclick = openChangePassword;
  $("#secRestore").onclick = () => $("#importFile").click();
  $("#secCloudSync").onclick = cloudSyncNow;
  $("#secDriveBackup").onclick = configureDriveBackup;
  $("#secCheckSync").onclick = checkSyncNow;
  renderSyncBadge();
  $("#secExport").onclick = exportData;
  $("#secCsv").onclick = exportCSVs;
  $("#importFile").addEventListener("change", importData);
  $("#secReset").onclick = async () => {
    const ok = await confirmDialog({ titleEn: "Erase all gym data inside the app? Your account stays signed in.", titleAr: "مسح كل بيانات الجيم داخل التطبيق؟ حسابك وتفعيلك بيفضلوا شغالين", confirmText: "Erase data", danger: true });
    if (!ok) return;
    try { store.stopSync && store.stopSync(); } catch {}
    // Data-only reset: identity, licence and gym name SURVIVE — the app never
    // bounces the user back to activation after they clean their data.
    // (store.resetAll tombstones every item first so the cloud copy is wiped
    // on the next push instead of resurrecting the deleted rows.)
    store.resetAll(); // this account's collections only (tombstoned first → cloud copy wiped too)
    // NEVER DELETE USER DATA AUTOMATICALLY: the old sweep removed every dp_* key it
    // failed to recognise — including OTHER accounts' namespaces (dp_<uid>_members)
    // with no tombstone, plus dp_lang / dp_plan_prices / dp_audit_log (its KEEP_PREFIX
    // entry "i18n" never matched the real key dp_lang). Only demo/cache leftovers go.
    ["dp_demo_codes", "dp_demo_users", "dp_coupons", "dp_codes_cache"].forEach((k) => localStorage.removeItem(k));
    sessionStorage.clear();
    // Push the wiped state before reloading (stopSync paused the loop).
    try { await store.syncNow(); } catch {}
    showToast("تم مسح البيانات — حسابك لسه شغال / Data erased, account kept");
    setTimeout(() => { location.reload(); }, 800);
  };
  // NOTE: no $("#exportBtn") here — that button only exists in the hardware
  // view; binding it unconditionally crashed the profile view and left
  // #logoutBtn unwired. Export is offered in-profile via #secExport above.
  $("#logoutBtn").onclick = deactivateLicense;

  // Load Audit Log
  async function loadAuditLog() {
    const container = document.getElementById("auditLogContainer");
    if (!container) return;
    const logs = store.getAuditLog({ limit: 100 });
    if (!logs.length) {
      container.innerHTML = `<p class="text-center text-muted text-sm py-4">No audit entries yet / لا يوجد سجل عمليات بعد</p>`;
      return;
    }
    const actionIcons = { create: "➕", update: "✏️", delete: "🗑️" };
    const actionColors = { create: "text-primary", update: "text-frost", delete: "text-alert" };
    const collectionLabels = { members: "👥 Members", devices: "🔧 Devices", trainers: "💪 Trainers", ledger: "💰 Ledger", checkins: "📍 Check-ins" };
    container.innerHTML = logs.map(l => `
      <div class="p-3 bg-surface-container rounded-lg border border-outline-variant flex flex-col gap-2">
        <div class="flex items-center justify-between gap-2 flex-wrap">
          <span class="font-headline text-sm ${actionColors[l.action] || ''}">${actionIcons[l.action] || l.action} ${l.action.toUpperCase()}</span>
          <span class="text-xs text-muted font-mono">${new Date(l.ts).toLocaleString("ar-EG", { day: "numeric", month: "numeric", year: "numeric", hour: "2-digit", minute: "2-digit" })}</span>
        </div>
        <div class="flex items-center gap-2 flex-wrap text-sm">
          <span class="px-2 py-0.5 bg-primary/10 text-primary rounded text-[10px] font-label uppercase">${collectionLabels[l.collection] || l.collection}</span>
          <span class="text-muted">by</span>
          <span class="font-medium">${escapeHtml(l.userName || l.userEmail || "Unknown")}</span>
          <span class="text-muted">(${escapeHtml(l.userEmail || "")})</span>
        </div>
        ${l.details && l.details.fields && l.details.fields.length ? `
          <div class="text-xs text-muted mt-1">
            Fields: ${l.details.fields.map(f => `<code class="bg-black/50 px-1 rounded">${escapeHtml(f)}</code>`).join(", ")}
          </div>
        ` : ""}
      </div>
    `).join("");
  }
  
  loadAuditLog();
  document.getElementById("auditLogRefresh")?.addEventListener("click", loadAuditLog);
  
  document.getElementById("auditLogExport")?.addEventListener("click", () => {
    const logs = store.getAuditLog({ limit: 5000 });
    if (!logs.length) { showToast("No audit data to export", "err"); return; }
    const headers = ["ID", "Timestamp", "Action", "Collection", "Item ID", "User ID", "User Name", "User Email", "Fields Changed"];
    const rows = logs.map(l => [
      l.id, new Date(l.ts).toISOString(), l.action, l.collection, l.itemId,
      l.userId, l.userName, l.userEmail, (l.details?.fields || []).join(";")
    ]);
    downloadCSV(`audit-log-${new Date().toISOString().slice(0, 10)}.csv`, headers, rows);
    showToast("Audit log exported / تم تصدير السجل");
  });

}

// ---------- Change website password ----------
function openChangePassword() {
  const lic = license.get();
  if (!lic || !lic.code) { showToast("No license found / لا يوجد ترخيص", "err"); return; }
  const mod = openModal(`
    <h3 class="font-headline font-bold uppercase tracking-tight text-lg mb-1">🔑 Change Website Password</h3>
    <p class="font-arabic text-muted text-sm mb-5" dir="rtl">تغيير كلمة سر حسابك — أكتب الحالية ثم الجديدة</p>
    <form id="chpwForm" class="flex flex-col gap-3">
      <div><label class="text-[10px] uppercase tracking-widest text-muted font-headline">Current / الحالية</label>
        <input name="cur" type="password" required class="dp-field mt-1" dir="ltr"/></div>
      <div><label class="text-[10px] uppercase tracking-widest text-muted font-headline">New / الجديدة (8+)</label>
        <input name="n1" type="password" required minlength="8" class="dp-field mt-1" dir="ltr"/></div>
      <div><label class="text-[10px] uppercase tracking-widest text-muted font-headline">Repeat / تأكيد الجديدة</label>
        <input name="n2" type="password" required minlength="8" class="dp-field mt-1" dir="ltr"/></div>
      <p id="chpwMsg" class="text-xs min-h-[1rem]" style="color:#ff3366"></p>
      <div class="flex gap-3 pt-2">
        <button type="button" data-close class="flex-1 py-3 rounded-xl border border-outline-variant text-muted font-bold uppercase text-sm pressable">${i18n.t.cancel}</button>
        <button type="submit" class="flex-1 py-3 rounded-xl bg-primary-fixed text-black font-headline font-bold uppercase text-sm pressable">${i18n.t.save}</button>
      </div>
    </form>`);
  mod.el.querySelector("[data-close]").onclick = mod.close;
  $("#chpwForm", mod.el).addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const msgEl = document.getElementById("chpwMsg");
    if (fd.get("n1") !== fd.get("n2")) { msgEl.textContent = "New passwords don't match / الجديدة غير متطابقتين"; return; }
    if (!validatePassword(fd.get("n1"))) { msgEl.textContent = "Weak password / كلمة سر ضعيفة (8+ chars, 1 letter + 1 digit)"; return; }
    try {
      const res = await codesDbChange(lic.code, fd.get("cur"), fd.get("n1"));
      if (!res.ok) {
        const errors = {
          WRONG_PASSWORD: "Current password is wrong / الحالية خاطئة",
          WEAK_PASSWORD: "Weak password (min 4) / كلمة سر ضعيفة",
          NO_PASSWORD: "No password set yet / لا توجد كلمة سر بعد",
        };
        msgEl.textContent = errors[res.error] || "Failed / فشل";
        return;
      }
      mod.close();
      showToast("🔐 Password changed / تم تغيير كلمة السر");
    } catch {
      msgEl.textContent = "Connection error / خطأ بالاتصال";
    }
  });
}

async function codesDbChange(code, cur, next) {
  const { codesDb } = await import("./db.js");
  return codesDb.changeClientPassword(code, cur, next);
}

// ---------- Live sync-status badge (Settings → Cloud Sync row) ----------
// store.js flips state (ok/syncing/error) and raises "dp:syncstatus"; the
// pending flag itself (dp_pending_sync) survives reloads, so unsynced data
// is visible even after closing the app.
function renderSyncBadge() {
  const el = document.getElementById("syncStatusText");
  if (!el || !store.syncStatus) return;
  if (document.getElementById("syncStatusBar")) return; // dashboard: sync-status-ui.js owns it
  const st = store.syncStatus();
  let txt, cls;
  if (st.state === "off") {
    txt = "☁️ Cloud sync off for this code / السحابة معطّلة لهذا الكود"; cls = "text-muted";
  } else if (st.state === "syncing") {
    txt = "🔄 Syncing… / جارٍ المزامنة…"; cls = "text-primary";
  } else if (!navigator.onLine) {
    txt = "📡 Offline — will sync when back / بلا اتصال — ستُزامَن عند عودة الشبكة"; cls = "text-alert";
  } else if (st.state === "error") {
    txt = "🔴 Last sync failed — auto-retrying / فشلت آخر مزامنة — تُعاد تلقائياً"; cls = "text-alert";
  } else if (st.pending) {
    txt = "⚠️ Unsynced changes — uploading shortly / بيانات لم تُزامَن بعد — سترفع تلقائياً"; cls = "text-alert";
  } else {
    txt = "✅ All data synced / كل البيانات مُزامَنة"; cls = "text-primary";
  }
  el.textContent = txt;
  el.className = `text-xs mt-1 font-headline ${cls}`;
}
window.addEventListener("dp:syncstatus", renderSyncBadge);
window.addEventListener("online", renderSyncBadge);
window.addEventListener("offline", renderSyncBadge);

async function cloudSyncNow() {
  const L = license.get();
  if (!L || !L.data_enabled) { showToast("Cloud sync disabled for this code / السحابة معطّلة لهذا الكود", "err"); return; }
  showToast("Syncing… / جارٍ المزامنة…");
  renderSyncBadge();
  // syncNow swallows network errors internally — report from the resulting
  // status instead of assuming success.
  try { await store.syncNow(); } catch { /* state handled below */ }
  if (store.syncStatus().state === "ok") showToast("☁️ Synced / تمت المزامنة");
  else showToast("Sync failed / فشلت المزامنة", "err");
}

/* Pull the latest cloud snapshot and compare it field-count by field-count,
   so the user can SEE that this device matches the last uploaded copy. */
async function checkSyncNow() {
  const L = license.get();
  if (!L || !L.data_enabled) { showToast("Cloud sync disabled / السحابة معطّلة", "err"); return; }
  if (!navigator.onLine) { showToast("No connection / لا اتصال", "err"); return; }
  const btnTxt = "Syncing… / جارٍ الفحص…";
  const el = document.getElementById("syncStatusText");
  const prev = el ? el.textContent : "";
  if (el) el.textContent = btnTxt;
  try {
    try { await store.syncNow(); } catch { /* status shows error */ }
    const { codesDb } = await import("./db.js");
    const cloud = await codesDb.loadGym(L.code);
    const cd = cloud?.data || {};
    const rows = ["members", "trainers", "devices", "ledger"].map((c) => {
      const localN = (store.all(c) || []).filter((x) => !x._demo).length;
      const cloudN = (cd[c] || []).length;
      const ok = localN === cloudN;
      return { c, localN, cloudN, ok };
    });
    const allOk = rows.every((r) => r.ok);
    const label = { members: "👥 أعضاء", trainers: "💪 مدربين", devices: "🔧 أجهزة", ledger: "💰 حركات مالية" };
    openModal(`
      <h3 class="font-headline font-bold uppercase tracking-tight text-lg mb-1">${allOk ? "✅ الجهاز مزامَن بالكامل" : "⚠️ فيه فرق — تم السحب الآن"}</h3>
      <p class="font-arabic text-muted text-sm mb-5" dir="rtl">${allOk ? "جهازك مطابق لآخر نسخة مرفوعة على السحابة" : "سحبنا آخر نسخة — الأرقام الجديدة ظاهرة تحت"}</p>
      <div class="glass-card rounded-lg divide-y divide-outline-variant/50">
        ${rows.map((r) => `
        <div class="p-3 flex items-center justify-between text-sm">
          <span>${label[r.c]}</span>
          <span class="font-mono ${r.ok ? "text-primary" : "text-alert"}" dir="ltr">${r.ok ? "✓" : "≠"} ${r.localN} / ${r.cloudN}</span>
        </div>`).join("")}
      </div>
      <p class="text-xs text-muted mt-4 text-center" dir="rtl">آخر رفع للسحابة: ${cloud?.savedAt ? fmt.date(cloud.savedAt, currentLang()) + " " + new Date(cloud.savedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "لم يتم الرفع بعد"}</p>
      <button data-close class="btn-secondary w-full mt-4 py-3">تم / Done</button>`).el.querySelector("[data-close]")?.addEventListener("click", (e) => e.target.closest(".modal-backdrop")?.remove());
  } catch {
    showToast("Check failed — offline? / فشل الفحص — افحص الشبكة", "err");
  } finally {
    renderSyncBadge();
    if (el && el.textContent === btnTxt) el.textContent = prev;
  }
}

async function configureDriveBackup() {
  const L = license.get();
  if (!L || !L.code) { showToast("No license found / لا يوجد ترخيص", "err"); return; }
  if (!L.data_enabled) { showToast("Cloud sync disabled for this code / السحابة معطّلة لهذا الكود", "err"); return; }

  const apiUrl = (appConfig.apiUrl || "").replace(/\/+$/, "");
  const driveApiUrl = apiUrl.replace("/gymos-api", "/gymos-drive-backup");

  // Check current status
  let status = null;
  try {
    const res = await fetch(`${driveApiUrl}/status`, {
      headers: { Authorization: `Bearer ${getJwt()}` }
    });
    if (res.ok) status = await res.json();
  } catch { /* offline */ }

  const isConnected = status?.connected === true;

  const mod = openModal(`
    <h3 class="font-headline font-bold uppercase tracking-tight text-lg mb-1">☁️ Google Drive Backup</h3>
    <p class="font-arabic text-muted text-sm mb-5" dir="rtl">نسخ احتياطي تلقائي لبيانات جيمك إلى Google Drive الخاص بك</p>
    
    <div class="space-y-4">
      <div class="p-4 rounded-xl ${isConnected ? "bg-primary/10 border border-primary/30" : "bg-alert/10 border border-alert/40"}">
        <div class="flex items-center justify-between gap-3">
          <div>
            <p class="font-headline text-sm ${isConnected ? "text-primary" : "text-alert"}">${isConnected ? "✅ Connected / متصل" : "⚠️ Not connected / غير متصل"}</p>
            <p class="text-xs text-muted mt-1">${isConnected ? `Last linked: ${status.linkedAt ? new Date(status.linkedAt).toLocaleString("ar-EG", { day: "numeric", month: "numeric", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "—"}` : "Connect your Google account to enable automatic backups"}</p>
          </div>
          <span class="material-symbols-outlined ${isConnected ? "text-primary" : "text-alert"} text-2xl">cloud</span>
        </div>
      </div>

      ${!isConnected ? `
      <button id="driveConnectBtn" class="w-full py-3 rounded-xl bg-primary text-black font-headline font-bold uppercase text-sm pressable">
        Connect Google Drive / ربط Google Drive
      </button>
      ` : `
      <div class="flex gap-2">
        <button id="driveBackupNowBtn" class="flex-1 py-3 rounded-xl bg-primary-fixed text-black font-headline font-bold uppercase text-sm pressable">
          Backup Now / نسخ الآن
        </button>
        <button id="driveDisconnectBtn" class="flex-1 py-3 rounded-xl border border-alert text-alert font-bold uppercase text-sm pressable">
          Disconnect / قطع الاتصال
        </button>
      </div>
      <div class="flex gap-2">
        <button id="driveViewBackupsBtn" class="flex-1 py-2 text-xs uppercase tracking-widest font-headline opacity-70 hover:opacity-100 transition-opacity">
          View Backups / عرض النسخ
        </button>
      </div>
      `}

      <p class="text-xs text-center text-muted mt-2">
        Backups run automatically on a schedule. Your data is encrypted in transit and stored in your private Drive folder.
        <br /><span dir="rtl">تتم النسخ تلقائياً بجدول معلن. بياناتك مشفرة أثناء النقل وتخزن في مجلد Drive الخاص بك.</span>
      </p>
    </div>
  `);

  if (!isConnected) {
    mod.el.querySelector("#driveConnectBtn")?.addEventListener("click", async () => {
      const redirectUri = window.location.origin + "/auth/drive-callback.html";
      const scope = "https://www.googleapis.com/auth/drive.file";
      const authUrl = `https://accounts.google.com/o/oauth2/v2/auth?` +
        `client_id=${encodeURIComponent(appConfig.googleClientId || "")}&` +
        `redirect_uri=${encodeURIComponent(redirectUri)}&` +
        `response_type=code&` +
        `scope=${encodeURIComponent(scope)}&` +
        `access_type=offline&` +
        `prompt=consent&` +
        `state=${encodeURIComponent(L.code)}`;
      
      sessionStorage.setItem("dp_drive_oauth_code", L.code);
      window.location.href = authUrl;
    });
  } else {
    mod.el.querySelector("#driveBackupNowBtn")?.addEventListener("click", async () => {
      const btn = mod.el.querySelector("#driveBackupNowBtn");
      const orig = btn.textContent;
      btn.textContent = "Backing up… / جارٍ النسخ…";
      btn.disabled = true;
      try {
        const res = await fetch(`${driveApiUrl}/backup`, {
          method: "POST",
          headers: { Authorization: `Bearer ${getJwt()}` }
        });
        const data = await res.json();
        if (res.ok) {
          showToast(`✅ Backup uploaded: ${data.file} / تم رفع النسخة`);
        } else {
          showToast(data.error || "Backup failed", "err");
        }
      } catch (e) {
        showToast("Backup failed — check connection", "err");
      } finally {
        btn.textContent = orig;
        btn.disabled = false;
        mod.close();
      }
    });

    mod.el.querySelector("#driveDisconnectBtn")?.addEventListener("click", async () => {
      const ok = await confirmDialog({
        titleEn: "Disconnect Google Drive?", titleAr: "قطع اتصال Google Drive؟",
        message: "Automatic backups will stop. Existing backup files in Drive will NOT be deleted.",
        icon: "⚠️", iconColor: "#ff9800",
        okText: "Disconnect", okClass: "btn-warning", cancelText: "Cancel"
      });
      if (!ok) return;
      try {
        const res = await fetch(`${driveApiUrl}/disconnect`, {
          method: "POST",
          headers: { Authorization: `Bearer ${getJwt()}` }
        });
        if (res.ok) {
          showToast("Drive disconnected / تم قطع الاتصال");
          mod.close();
        } else {
          showToast("Failed to disconnect", "err");
        }
      } catch { showToast("Network error", "err"); }
    });

    mod.el.querySelector("#driveViewBackupsBtn")?.addEventListener("click", async () => {
      mod.close();
      try {
        const res = await fetch(`${driveApiUrl}/backups`, {
          headers: { Authorization: `Bearer ${getJwt()}` }
        });
        const data = await res.json();
        const files = data.files || [];
        openModal(`
          <h3 class="font-headline font-bold uppercase tracking-tight text-lg mb-1">💾 Drive Backups</h3>
          <p class="font-arabic text-muted text-sm mb-5" dir="rtl">ملفات النسخ الاحتياطي في Google Drive</p>
          <div class="max-h-[300px] overflow-y-auto space-y-2">
            ${files.length ? files.map(f => `
              <div class="p-3 bg-surface-container rounded-lg border border-outline-variant flex flex-col gap-1">
                <p class="font-headline text-sm truncate">${escapeHtml(f.name)}</p>
                <p class="text-xs text-muted">${f.size ? (Number(f.size)/1024).toFixed(1) + " KB" : "—"} · ${f.createdTime ? new Date(f.createdTime).toLocaleString("ar-EG", { day: "numeric", month: "numeric", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "—"}</p>
              </div>`).join("") : `
              <p class="text-center text-muted py-4">No backup files found / لا توجد نسخ بعد</p>
            `}
          </div>
          <button data-close class="btn-secondary w-full mt-4 py-3">Close / إغلاق</button>
        `).el.querySelector("[data-close]")?.addEventListener("click", (e) => e.target.closest(".modal-backdrop")?.remove());
      } catch { showToast("Failed to list backups", "err"); }
    });
  }
}

function exportData() {
  const dump = store.exportAll();
  const blob = new Blob([JSON.stringify(dump, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `digital-pulse-backup-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(url);
  showToast("Backup downloaded / تم تنزيل النسخة الاحتياطية");
}

function importData(e) {
  const file = e.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = (ev) => {
    try {
      if (!store.importAll(JSON.parse(ev.target.result))) return; // gate refused
      showToast("Imported successfully / تم الاستيراد بنجاح");
    } catch {
      showToast("Invalid backup file / ملف غير صالح", "err");
    }
  };
  reader.readAsText(file);
  e.target.value = "";
}

function codesDbMode() {
  return localStorage.getItem("dp_license_mode") === "online";
}

// ---------- Boot ----------
const loadingOverlay = document.getElementById("loadingOverlay");
if (loadingOverlay) loadingOverlay.remove();
show("dashboard");

// Branding + expiry bell notifications AFTER boot. syncExpiryNotifications()
// writes to the store; the store's emit triggers rerender() above, which runs
// viewDashboard — and any const defined later in this module (e.g. tierLabel)
// is still in the TDZ at that point. Running here keeps all consts live.
applySharedSettings();
syncExpiryNotifications();

// Subscription gate. An expired licence keeps the data readable and
// exportable and shows a "enter your code" screen; no licence at all
// locks the app behind activation. Both keep the user's data on the
// device — the gate only stops writes, so nobody can lose their gym.
installAccess();

// eslint-disable-next-line no-unused-expressions -- ESLint line counting bug with long template strings