// ============================================================
// PWA bootstrap — service worker registration for EVERY page.
// ============================================================
// This used to live inline in app.html only. That made the install fragile:
// the manifest's start_url is onboarding.html, so a user who added the app to
// their home screen from there never had a service worker registered at all —
// no offline shell, and the install was not a real PWA. Registering here means
// whichever page they land on wires it up.
// Native APK: arm the deep-link return path for Google OAuth on EVERY page,
// not just login/signup. On a cold start (Android killed the process while
// the system browser was open) the app relaunches on index.html, and without
// this the deep link (com.digitalpulse.gym://auth/callback.html?code=...) is
// never forwarded to auth/callback.html - the user finishes Google login and
// nothing happens. isNativeApp() is false on the web, so this is a no-op there.
import { armNativeOAuthReturn } from './native-oauth.js';
try { armNativeOAuthReturn(); } catch { /* never break page bootstrap */ }

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("sw.js").catch(() => {
      /* file://, insecure origin, or a private-mode browser — not fatal */
    });
  });
}

// Ask the browser not to clear this site's storage when the phone runs low on
// space: offline, it is the only copy of the gym's latest edits.
if (localStorage.getItem("dp_current_user")) navigator.storage?.persist?.().catch(() => {});

// ---------- "Add to Home Screen" hint, once per device ----------
const HINT_KEY = "dp_ios_hint_dismissed"; // old name: already-dismissed stays dismissed
const isStandalone = window.matchMedia("(display-mode: standalone)").matches ||
  window.navigator.standalone === true;
const isNative = !!window.Capacitor?.isNativePlatform?.();
const canHint = !isStandalone && !isNative && !localStorage.getItem(HINT_KEY);

// iPhone/iPad: no install prompt exists, so explain the Share menu. The icon
// opens with its own empty storage there, hence the "sign in once" line.
const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) ||
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
if (canHint && isIOS) {
  window.addEventListener("load", () => setTimeout(() => showInstallHint(
    'من Safari اضغط زر المشاركة ثم «إضافة إلى الشاشة الرئيسية». افتح التطبيق من الأيقونة وسجّل الدخول مرة واحدة وأنت متصل، وبعدها يعمل بدون إنترنت.' +
    '<br><span dir="ltr" style="color:#999">Share → Add to Home Screen, then sign in once from the icon while online.</span>'
  ), 2500));
}

// Android (Chrome/Edge/Samsung): one tap installs it.
if (canHint && /Android/.test(navigator.userAgent)) {
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    showInstallHint(
      'ثبّت التطبيق على شاشة الهاتف ليفتح بسرعة وبدون إنترنت.' +
      '<br><span dir="ltr" style="color:#999">Install it to open fast, even offline.</span>',
      () => e.prompt()
    );
  }, { once: true });
}

function showInstallHint(html, install) {
  if (document.getElementById("dp-install-hint")) return;
  const el = document.createElement("div");
  el.id = "dp-install-hint";
  el.dir = "rtl";
  el.setAttribute("role", "status");
  el.style.cssText = [
    "position:fixed", "left:12px", "right:12px", "bottom:calc(12px + env(safe-area-inset-bottom))",
    "z-index:9998", "padding:14px 16px", "border-radius:16px",
    "background:#111", "color:#fff", "font:500 13px/1.6 system-ui,sans-serif",
    "box-shadow:0 8px 30px rgba(0,0,0,.5)", "border:1px solid #CCFF0044",
    "display:flex", "gap:12px", "align-items:flex-start",
  ].join(";");
  el.innerHTML = `<div style="flex:1"><strong style="color:#CCFF00">أضف التطبيق للشاشة الرئيسية</strong><br>${html}</div>`;
  const dismiss = () => {
    try { localStorage.setItem(HINT_KEY, "1"); } catch { /* private mode */ }
    el.remove();
  };
  if (install) {
    const go = document.createElement("button");
    go.textContent = "تثبيت";
    go.style.cssText = "background:#CCFF00;color:#000;border:0;border-radius:10px;font-weight:800;padding:10px 16px;cursor:pointer";
    go.addEventListener("click", () => { dismiss(); install(); });
    el.appendChild(go);
  }
  const close = document.createElement("button");
  close.textContent = "✕";
  close.setAttribute("aria-label", "إغلاق / Dismiss");
  close.style.cssText = "background:none;border:0;color:#888;font-size:18px;cursor:pointer;padding:0 2px";
  close.addEventListener("click", dismiss);
  el.appendChild(close);
  document.body.appendChild(el);
}
