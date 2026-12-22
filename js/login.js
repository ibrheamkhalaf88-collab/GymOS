// ============================================================
// login.js — Sign-in logic (email/password + Google OAuth)
// ============================================================
import { APP_BASE } from './config.js';
import { computeAccess, READONLY } from './access.js';
import { isNativeApp, startNativeGoogleOAuth, armNativeOAuthReturn } from './native-oauth.js';
import { getDeviceId } from './license.js';
import { writeSession } from './session.js';
import { store } from './store.js';

const $    = (sel, root = document) => root.querySelector(sel);
const msg  = $('#loginMsg');
const btn  = $('#loginBtn');
const form = $('#loginForm');
const googleBtn = $('#googleBtn');
const forgotLink = $('#forgotLink');
const resendBtn = $('#resendConfirmBtn');
let loading = false;

// Get return URL from query params (for redirect after login).
// ?return= is user-controlled and this value ends up in `location.href = returnUrl`
// (email/password path) and in the OAuth redirectTo, so `?return=https://evil.com`
// or `?return=//evil.com` used to bounce a freshly logged-in user off-site.
// Allowlist the app's own pages; anything else becomes app.html.
const RETURN_ALLOWED = ['app.html', 'onboarding.html', 'activate.html', 'index.html'];
const urlParams = new URLSearchParams(window.location.search);
const wantReturn = urlParams.get('return');
const returnUrl = RETURN_ALLOWED.includes(wantReturn) ? wantReturn : 'app.html';

/* ?reason= explainer — activate.js bounces an unauthenticated visitor here with a
   reason code; until now they faced a bare form with no clue why. Bilingual
   (Arabic first), static strings only. The existing ?return= allowlist above is
   untouched — this only renders a notice above the form. */
const REASON_NOTICES = {
  login_required: { ar: 'سجّل الدخول للمتابعة', en: 'Sign in to continue' },
  request_code: { ar: 'أدخل الكود بعد تسجيل الدخول', en: 'Enter your code after signing in' },
  trial: { ar: 'أنشئ حسابك لتفعيل التجربة', en: 'Create your account to start the trial' },
};
(function showReasonNotice() {
  const notice = REASON_NOTICES[urlParams.get('reason')];
  const el = document.getElementById('reasonNotice');
  if (!notice || !el) return;
  el.innerHTML = `
    <p class="text-sm font-medium leading-relaxed" dir="rtl" style="color:#e2e4cf;">${notice.ar}</p>
    <p class="arabic-text text-xs mt-1 leading-relaxed" dir="ltr" style="color:#8e9379;">${notice.en}</p>`;
  el.classList.remove('hidden');
})();

/* Resend the signup confirmation email when login reports an unconfirmed
   inbox. Throttled 30s so it can't be used as a mail spammer. */
if (resendBtn) {
  resendBtn.addEventListener('click', async () => {
    const email = $('#email').value.trim();
    if (!email.includes('@')) { setMsg('Enter your email first / أدخل بريدك أولاً'); return; }
    resendBtn.disabled = true;
    setMsg('');
    try {
      const { supabase: sb } = await import('./supabase-client.js');
      const { error } = sb ? await Promise.race([
        sb.auth.resend({ type: 'signup', email }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Resend confirmation timed out')), 10000))
      ]) : { error: new Error('offline') };
      setMsg(error
        ? 'Could not resend — try again in a minute / تعذر الإرسال — جرّب بعد دقيقة'
        : '✉️ تم إرسال إيميل التأكيد — افتح بريدك وتحقق من السبام / Confirmation email sent', error ? '#ff3366' : '#CCFF00');
    } catch { setMsg('No connection / لا اتصال'); }
    setTimeout(() => { resendBtn.disabled = false; }, 30000);
  });
}

/* -------- helpers -------- */
function setMsg(text, color = '#ff3366') {
  msg.textContent = text;
  msg.style.color = color;
}

async function setLoading(on) {
  loading = on;
  btn.disabled = on;
  if (on) {
    btn.innerHTML = `<div class="flex items-center gap-2">
      <svg class="animate-spin h-5 w-5" viewBox="0 0 24 24">
        <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4" fill="none"/>
        <path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"/>
      </svg> Processing...</div>`;
  } else {
    btn.innerHTML = `
      <div class="flex flex-col items-center">
        <span>SIGN IN</span>
        <span class="text-xs opacity-80" dir="rtl">تسجيل الدخول</span>
      </div>
      <svg class="h-5 w-5" fill="currentColor" viewBox="0 0 20 20"><path fill-rule="evenodd" d="M10.293 3.293a1 1 0 011.414 0l6 6a1 1 0 010 1.414l-6 6a1 1 0 01-1.414-1.414L14.586 11H3a1 1 0 110-2h11.586l-4.293-4.293a1 1 0 010-1.414z" clip-rule="evenodd"/></svg>`;
  }
}

/* -------- Check if user already has an active session -------- */
// 30 days, matching the licence/subscription horizon — the previous 24h window
// made paying users re-login daily for no reason. The app itself re-verifies
// access via access.js, so a stale-but-valid session is harmless.
const SESSION_AUTOLOGIN_MS = 30 * 24 * 60 * 60 * 1000;
function checkExistingSession() {
  // Sent here on purpose to sign in again: bouncing back would loop.
  if (urlParams.has('reason')) return false;
  const currentUser = JSON.parse(localStorage.getItem('dp_current_user'));
  if (currentUser && currentUser.loginAt && (Date.now() - currentUser.loginAt < SESSION_AUTOLOGIN_MS)) {
    const subCheck = checkSubscription(currentUser);
    if (subCheck.ok) { window.location.href = 'app.html'; return true; }
    // Session exists but subscription expired — show clear message instead of silent fail
    if (subCheck.access && subCheck.access.state === READONLY) {
      // Don't auto-redirect, let user see the login form with a clear message
      setMsg(subCheck.message || 'Free trial ended — enter activation code / انتهت الفترة المجانية — أدخل كود التفعيل', '#ff3366');
    }
  }
  return false;
}

/* Single source of truth for "may this account use the app".
   Delegates to access.js so the login page, the app and the store
   can never disagree about whether a trial has lapsed. */
function checkSubscription(user) {
  if (!user) return { ok: false, reason: 'no_user' };
  if (user.email === 'admin@gym.local' || user.email === 'ibrheamshady@gmail.com') return { ok: true, reason: 'admin' };
  if (user.subscription === 'none' || !user.subscription) {
    return { ok: false, reason: 'no_subscription', message: 'Your subscription has expired.' };
  }
  const a = computeAccess({ user });
  if (a.state === 'full') return { ok: true, reason: a.reason, daysLeft: a.daysLeft };
  return {
    ok: false,
    reason: a.reason,
    access: a,
    // Suspended ≠ expired (contract §1): an admin suspension gets its own
    // message, it must never read as "your subscription ended".
    message: a.reason === 'suspended'
      ? 'Account suspended — contact your administrator / الحساب موقوف إدارياً — تواصل مع الإدارة'
      : a.reason === 'trial_expired'
      ? 'Free trial ended / انتهت الفترة المجانية'
      : 'Subscription expired / انتهى الاشتراك',
  };
}

/* A lapsed trial used to leave the user staring at a red line on the
   form with nowhere to go. Open the gate instead: it explains what is
   still available and gives them the activation-code button. */
function storeUserSession(user) {
  // Phase B: session.js is the single writer/normaliser for dp_current_user
  // (and it keeps dp_user_email / dp_user_id in sync with it).
  store.ensureCodeSession(); // rows of an older session-less licence stay with that licence
  writeSession(user);
}

function mapSupabaseAuthError(err) {
  const code = (err?.code || err?.message || '').toLowerCase();
  if (code.includes('invalid_credentials') || code.includes('invalid login credentials') || code.includes('invalid_login_credentials') || code.includes('wrong password')) {
    return 'Invalid email or password / كلمة السر أو البريد غير صحيح';
  }
  if (code.includes('email not confirmed') || code.includes('email_not_confirmed')) {
    return 'Email not confirmed — check your inbox / البريد غير مؤكد — راجع بريدك';
  }
  if (code.includes('over_request_rate_limit') || code.includes('rate limit')) {
    return 'Too many attempts — try again later / محاولات كثيرة — حاول لاحقاً';
  }
  return `Login failed — ${err?.message || 'unknown error'}`;
}

/* -------- Email / Password login -------- */
form.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (loading) return;
  const email    = $('#email').value.trim();
  const password = $('#password').value;
  if (!email || !password) { setMsg('All fields are required / جميع الحقول مطلوبة'); return; }
  // No strength check at sign-in: it is for choosing a password. Here it only
  // locked out people whose existing password (or admin-issued one) had no digit.

  /* ---- Licence code + password ----
     Trial/activation accounts are identified by their code and live behind
     /api/auth/login — they have no email. Accepting the code here too means a
     trial user who "created an account" can actually sign back in from the
     login page instead of hearing "not found". */
  if (!email.includes('@')) {
    const code = email.toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (code.length !== 6) { setMsg('Enter an email or a 6-character code / أدخل بريدك أو كود التفعيل (6 خانات)'); return; }
    setLoading(true); setMsg('');
    try {
      const { codesDb } = await import('./db.js');
      const res = await codesDb.verifyClientLogin(code, password);
      if (res.ok) {
        const { installCodeLicence } = await import('./cloud-link.js');
        installCodeLicence(res.record, { login: true });
        setMsg('👋 Welcome back! / أهلاً بعودتك', '#CCFF00');
        setTimeout(() => { window.location.href = 'app.html'; }, 600);
        return;
      }
      const errors = {
        NOT_FOUND: 'Code not found / الكود غير موجود',
        NOT_ACTIVATED: 'This code was never activated / الكود لم يُفعّل بعد',
        NO_PASSWORD: 'No password set for this code / لا توجد كلمة سر لهذا الكود',
        WRONG_PASSWORD: 'Wrong code or password / الكود أو كلمة السر خاطئة',
        RATE_LIMITED: `Too many attempts — wait ${Math.ceil((res.secs || 60) / 60)} min / محاولات كثيرة`,
        SUSPENDED: 'Account suspended by administrator',
        SUB_EXPIRED: 'Your subscription has expired',
        ACTIVATION_DISABLED: 'Code activation disabled',

        NETWORK: 'No connection — check your internet / لا يوجد اتصال — افحص الشبكة',
      };
      setMsg(errors[res.error] || `Login failed (${res.error}) / فشل الدخول`);
    } catch (e) {
      console.error('[login] code login error:', e);
      setMsg('No connection / لا اتصال');
    }
    setLoading(false);
    return;
  }

  // Wrap entire login flow in try-catch to prevent stuck spinner
  try {
    await doEmailPasswordLogin(email, password, returnUrl);
  } catch (e) {
    console.error('[login] Unexpected error:', e);
    setMsg('Login error — please try again / خطأ في تسجيل الدخول — حاول مرة ثانية');
    setLoading(false);
  }
});

/* -------- Core email/password login logic (extracted for error handling) -------- */
async function doEmailPasswordLogin(email, password, returnUrl) {
  setLoading(true); setMsg('');
  if (resendBtn) resendBtn.classList.add('hidden');
  // Try Supabase first (lazy-loaded)
  let supabase = null;
  try { const { supabase: sb } = await import('./supabase-client.js'); supabase = sb; } catch { /* offline */ }
  if (supabase) {
    let credError = false;
    try {
      // Hard timeout: after a sign-out, supabase-js's Web Locks can deadlock the
      // next signInWithPassword on slow devices — the user then stares at
      // "signing you in" forever. A racing timeout surfaces a real message instead.
      const SIGNIN_TIMEOUT_MS = 15000;
      const USER_TIMEOUT_MS = 8000;
      
      const { error } = await Promise.race([
        supabase.auth.signInWithPassword({ email, password }),
        new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error("Request timed out — check your internet / انتهت المهلة — افحص الشبكة"), { code: "over_request_timeout" })), SIGNIN_TIMEOUT_MS))
      ]);
      if (error) {
        // Real auth failure (wrong password, unconfirmed email, …) — surface it,
        // do NOT silently fall back to a demo account.
        credError = true;
        throw error;
      }
      // Separate timeout for getUser - don't reuse the signIn deadline
      const { data: { user: supUser } } = await Promise.race([
        supabase.auth.getUser(),
        new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error("User fetch timed out / انتهت مهلة جلب بيانات المستخدم"), { code: "user_fetch_timeout" })), USER_TIMEOUT_MS))
      ]);
      if (!supUser) { credError = true; throw new Error('No user'); }
      const sub = supUser.user_metadata?.subscription || 'trial';
      // Never invent a fresh 30 days when metadata lacks subEnd — that let any
      // email account without subscription data renew its trial on every login.
      // No expiry on record = not currently covered; the gate explains how to
      // activate, and a later login with valid metadata restores full access.
      const subEnd = supUser.user_metadata?.subEnd ? new Date(supUser.user_metadata.subEnd).getTime() : 0;
      const result = { ok: true, user: { id: supUser.id, email: supUser.email, name: supUser.user_metadata?.name || supUser.email.split('@')[0], status: 'active', subscription: sub, subStart: supUser.user_metadata?.subStart || Date.now(), subEnd: subEnd, subTier: supUser.user_metadata?.subTier || 'trial' } };
      // Adopt the server code bound to this account so this device syncs the
      // same gym data as every other device (was: email logins never synced).
      storeUserSession(result.user);
      try { const { linkCloudIdentity } = await import('./cloud-link.js'); await linkCloudIdentity(supabase); } catch {}
      window.location.href = returnUrl;
      return;
    } catch (err) {
      if (err?.code === "over_request_timeout" || err?.code === "user_fetch_timeout") {
        // Sign-in hung (Web Locks after sign-out, or dead network). Never leave
        // the spinner running.
        setMsg(err.message);
        setLoading(false);
        return;
      }
      if (credError) {
        console.warn('[login] Supabase rejected credentials:', err?.message || err);
        setMsg(mapSupabaseAuthError(err));
        // Unconfirmed email = the #1 "my account is stuck" case. Offer a way out.
        const rc = (err?.code || err?.message || '').toLowerCase();
        if (resendBtn) {
          const isUnconfirmed = rc.includes('email not confirmed') || rc.includes('email_not_confirmed');
          resendBtn.classList.toggle('hidden', !isUnconfirmed);
        }
        setLoading(false);
        return;
      }
      console.warn('[login] sign-in did not complete:', err?.message || err);
    }
  }
  setMsg('لا يوجد اتصال بالإنترنت — أعد المحاولة / No internet connection — please try again');
  setLoading(false);
}

/* -------- Forgot password -------- */
forgotLink.addEventListener('click', async (e) => {
  e.preventDefault();
  const email = $('#email').value.trim();
  if (!email) {
    setMsg('Enter your email first / أدخل بريدك أولاً');
    return;
  }
  try {
    let supabase = null;
    try { const { supabase: sb } = await import('./supabase-client.js'); supabase = sb; } catch { /* offline */ }
    if (!supabase) throw new Error('offline');
    const { error } = await supabase.auth.resetPasswordForEmail(email, { redirectTo: `${APP_BASE}reset-password.html` });
    if (error) throw error;
    // Confirm AFTER the request actually went out, naming the user's own
    // email so they know which inbox to check. The old line claimed "sent"
    // before the request even left — a false success when offline.
    setMsg(`✅ تم إرسال إيميل إلى بريدك (${email}) — تحقق من بريدك / Check your inbox`, '#CCFF00');
  } catch (err) {
    console.error(err);
    setMsg('Could not send reset email — try again later / تعذر إرسال إيميل الاستعادة');
  }
});

/* -------- Google OAuth -------- */
// The Google button used to give zero feedback: setLoading() only repaints
// the main SIGN IN button, so for several seconds of OAuth setup the user
// saw a dead button, tapped again, and concluded the page hung. Give the
// Google button its own spinner and a self-clearing "still here?" note.
const GOOGLE_IDLE_HTML = googleBtn ? googleBtn.innerHTML : "";
let googleWatchdog = null;
function setGoogleLoading(on) {
  if (!googleBtn) return;
  googleBtn.disabled = on;
  googleBtn.classList.toggle("loading", on);
  googleBtn.innerHTML = on
    ? `<div class="flex items-center gap-2">
        <svg class="animate-spin h-5 w-5" viewBox="0 0 24 24">
          <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4" fill="none"/>
          <path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"/>
        </svg> Opening Google… / جاري فتح جوجل…</div>`
    : GOOGLE_IDLE_HTML;
}

googleBtn.addEventListener('click', async () => {
  if (loading) return;
  loading = true;
  setGoogleLoading(true);
  setMsg('');
  clearTimeout(googleWatchdog);
  googleWatchdog = setTimeout(() => {
    // Reaching this means the OAuth redirect never happened.
    setGoogleLoading(false);
    loading = false;
    setMsg('Taking too long — tap again or check your connection / لسه هنا؟ جرّب مرة ثانية أو افحص الشبكة');
  }, 10000);
  let supabase = null;
  try { const { supabase: sb } = await import('./supabase-client.js'); supabase = sb; } catch { /* offline */ }
  if (!supabase) { clearTimeout(googleWatchdog); setMsg('No connection / لا اتصال'); setGoogleLoading(false); loading = false; return; }

  // Native APK: Google refuses OAuth inside embedded WebViews (403
  // disallowed_useragent), so the in-page redirect flow can never finish.
  // Open the system browser instead; the deep link (com.digitalpulse.gym://)
  // brings the auth code back and the session completes asynchronously, so
  // swap the short watchdog for a patient one that just resets this button
  // if the user closes the browser without finishing.
  if (isNativeApp()) {
    clearTimeout(googleWatchdog);
    const nativeErr = await startNativeGoogleOAuth(returnUrl);
    if (nativeErr) {
      setMsg(nativeErr);
      setGoogleLoading(false);
      loading = false;
      return;
    }
    setMsg('أكمل تسجيل الدخول في المتصفح ثم عُد للتطبيق / Finish in your browser, then come back', '#CCFF00');
    googleWatchdog = setTimeout(() => { setGoogleLoading(false); loading = false; }, 60000);
    return;
  }

  // Web flow: redirect to Google OAuth with timeout
  const OAUTH_TIMEOUT_MS = 15000;
  const oauthPromise = supabase.auth.signInWithOAuth({
    provider: 'google',
    options: { prompt: 'select_account', redirectTo: `${APP_BASE}auth/callback.html?return=${encodeURIComponent(returnUrl)}` },
  });
  
  try {
    const { error } = await Promise.race([
      oauthPromise,
      new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error("Google OAuth timed out / انتهت مهلة تسجيل الدخول عبر جوجل"), { code: "oauth_timeout" })), OAUTH_TIMEOUT_MS))
    ]);
    if (error) {
      clearTimeout(googleWatchdog);
      console.error('Google OAuth error:', error);
      setMsg('Could not start Google login — try again');
      setGoogleLoading(false);
      loading = false;
      return;
    }
    // success path navigates away; the page (and timers) die with it.
    // If we reach here without redirect, something went wrong — watchdog will handle it.
  } catch (err) {
    clearTimeout(googleWatchdog);
    if (err?.code === "oauth_timeout") {
      setMsg(err.message);
      setGoogleLoading(false);
      loading = false;
      return;
    }
    console.error('Google OAuth error:', err);
    setMsg('Could not start Google login — try again');
    setGoogleLoading(false);
    loading = false;
    return;
  }
});

/* -------- Auto-redirect if session exists -------- */
if (checkExistingSession()) { /* auto-redirecting to app.html */ }

// Native APK: arm the deep-link return path for Google OAuth (system
// browser → com.digitalpulse.gym://auth/callback.html → auth/callback.html).
armNativeOAuthReturn();

/* -------- OTP login (passwordless) -------- */
// Toggle between password and OTP mode
const otpToggle = document.getElementById('otpLoginToggle');
const passField = document.getElementById('passField');
const otpField = document.getElementById('otpField');
const verifyLoginOtpBtn = document.getElementById('verifyLoginOtpBtn');
const backToPassBtn = document.getElementById('backToPassBtn');
const resendLoginOtpBtn = document.getElementById('resendLoginOtpBtn');

if (otpToggle) {
  otpToggle.addEventListener('click', () => {
    if (passField) passField.classList.add('hidden');
    if (otpField) otpField.classList.remove('hidden');
    sendLoginOtp();
  });
}

if (backToPassBtn) {
  backToPassBtn.addEventListener('click', () => {
    if (passField) passField.classList.remove('hidden');
    if (otpField) otpField.classList.add('hidden');
    setMsg('');
  });
}

// Auto-advance OTP boxes
document.querySelectorAll('#otpField .otp-box').forEach((box, idx, boxes) => {
  box.addEventListener('input', (e) => {
    const v = e.target.value.replace(/[^0-9]/g, '');
    e.target.value = v.slice(0, 1);
    if (v && idx < boxes.length - 1) boxes[idx + 1].focus();
  });
  box.addEventListener('keydown', (e) => {
    if (e.key === 'Backspace' && !box.value && idx > 0) boxes[idx - 1].focus();
  });
});

function getLoginOtpCode() {
  return Array.from(document.querySelectorAll('#otpField .otp-box')).map((b) => b.value).join('');
}

// Verify OTP login
if (verifyLoginOtpBtn) {
  verifyLoginOtpBtn.addEventListener('click', async () => {
    const email = $('#email').value.trim().toLowerCase();
    const code = getLoginOtpCode();
    if (!email || !email.includes('@')) { setMsg('Enter your email first / أدخل بريدك أولاً'); return; }
    if (code.length !== 6) { setMsg('Enter full 6-digit code / أدخل الرمز كاملاً'); return; }
    setLoading(true); setMsg('');
    try {
      const { appConfig } = await import('./config.js');
      const res = await fetch(`${appConfig.apiUrl}/api/auth/verify-otp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, code, deviceId: getDeviceId() }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message || data.error || 'Verification failed');
      const { setJwt } = await import('./db.js');
      setJwt(data.token);
      storeUserSession(data.user);
      const { license } = await import('./license.js');
      license.save(data.record);
      localStorage.setItem('dp_license_mode', 'online');
      localStorage.setItem('dp_cloud', '1');
      setMsg('✓ Welcome! / أهلاً بك', '#CCFF00');
      setTimeout(() => { window.location.href = returnUrl; }, 800);
    } catch (err) {
      setMsg(`Invalid code — ${err?.message || 'try again'} / رمز خاطئ`);
      document.querySelectorAll('#otpField .otp-box').forEach((b) => { b.value = ''; });
    } finally {
      setLoading(false);
    }
  });
}

/* The code is sent when the user switches to this mode, or finishes typing the
   address in it — once per address. Asking again is an explicit tap on Resend. */
let otpSentTo = '';
async function sendLoginOtp({ resend = false } = {}) {
  if (!otpField || otpField.classList.contains('hidden')) return;
  const email = $('#email').value.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    setMsg('Enter your email first / أدخل بريدك أولاً');
    return;
  }
  if (email === otpSentTo && !resend) return;
  otpSentTo = email;
  if (resendLoginOtpBtn) resendLoginOtpBtn.disabled = true;
  setMsg('Sending code… / جاري إرسال الرمز…', '#CCFF00');
  try {
    const { appConfig } = await import('./config.js');
    const res = await fetch(`${appConfig.apiUrl}/api/auth/send-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email }),
    });
    if (res.status === 429) { setMsg('Too many codes — try again later / طلبات كثيرة — حاول لاحقاً'); return; }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    setMsg(`✓ Code sent to ${email} / تم إرسال الرمز`, '#CCFF00');
  } catch {
    otpSentTo = ''; // nothing went out: leaving the field again may retry
    setMsg('Failed to send code / فشل الإرسال');
  } finally {
    setTimeout(() => { if (resendLoginOtpBtn) resendLoginOtpBtn.disabled = false; }, 15000);
  }
}
resendLoginOtpBtn?.addEventListener('click', () => sendLoginOtp({ resend: true }));
$('#email')?.addEventListener('blur', () => { if ($('#email').value.trim()) sendLoginOtp(); });

/* -------- Safety net: force-unfreeze loading after 30s (last resort) -------- */
setTimeout(() => {
  if (loading) {
    console.warn('[login] Safety net triggered: loading was stuck for 30s, forcing reset');
    loading = false;
    setLoading(false);
    setMsg('Something went wrong — please refresh and try again / حدث خطأ — يرجى تحديث الصفحة والمحاولة مرة ثانية');
  }
}, 30000);

/* -------- Global error handler (prevents silent failures) -------- */
window.addEventListener('error', (e) => {
  console.error('[login] Uncaught error:', e.error || e.message);
  if (loading) {
    loading = false;
    setLoading(false);
    setMsg('An error occurred — please refresh and try again / حدث خطأ — يرجى تحديث الصفحة والمحاولة مرة ثانية');
  }
});

window.addEventListener('unhandledrejection', (e) => {
  console.error('[login] Unhandled rejection:', e.reason);
  if (loading) {
    loading = false;
    setLoading(false);
    setMsg('An error occurred — please refresh and try again / حدث خطأ — يرجى تحديث الصفحة والمحاولة مرة ثانية');
  }
});
