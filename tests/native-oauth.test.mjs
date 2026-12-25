// Static guards for the native (APK) Google OAuth flow. Root cause of the
// "Google declines inside the app / endless spinner" bug: Google refuses
// OAuth from embedded WebViews (403 disallowed_useragent), so the APK must
// open the system browser and come back through the deep link.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const native = readFileSync(new URL("../js/native-oauth.js", import.meta.url), "utf8");
const login = readFileSync(new URL("../js/login.js", import.meta.url), "utf8");
const signup = readFileSync(new URL("../js/signup.js", import.meta.url), "utf8");
const manifest = readFileSync(new URL("../android/app/src/main/AndroidManifest.xml", import.meta.url), "utf8");
const callback = readFileSync(new URL("../auth/callback.html", import.meta.url), "utf8");

test("native-oauth: system browser flow (no in-WebView redirect)", () => {
  assert.match(native, /skipBrowserRedirect: true/) // WebView never leaves the app
  assert.match(native, /browser\.open\(\{ url: data\.url \}\)/); // Chrome Custom Tab
});

test("native-oauth: deep link is the app's own scheme", () => {
  assert.match(native, /com\.digitalpulse\.gym:\/\/auth\/callback\.html/);
});

test("native-oauth: deep link forwards query/hash to the bundled callback page", () => {
  assert.match(native, /location\.replace\('auth\/callback\.html'/);
  assert.match(native, /getLaunchUrl/); // cold-start path (process killed in Custom Tab)
  assert.match(native, /dp_oauth_deeplink_handled/); // no double-forward loop
});

test("login + signup: native branch opens the system browser, web keeps in-page redirect", () => {
  for (const [name, src] of [["login", login], ["signup", signup]]) {
    assert.match(src, /from '\.\/native-oauth\.js'/, `${name}.js imports native-oauth`);
    assert.match(src, /if \(isNativeApp\(\)\)/, `${name}.js has the native branch`);
    assert.match(src, /await startNativeGoogleOAuth\(/, `${name}.js starts the Custom Tab flow`);
    assert.match(src, /armNativeOAuthReturn\(\)/, `${name}.js arms the deep-link listener`);
    assert.match(src, /redirectTo: oauthReturnUrl\(returnUrl\)/, `${name}.js keeps the web redirect`);
  }
});

test("AndroidManifest: deep-link intent filter is registered", () => {
  assert.match(manifest, /android\.intent\.action\.VIEW/);
  assert.match(manifest, /android\.intent\.category\.BROWSABLE/);
  assert.match(manifest, /android:scheme="com\.digitalpulse\.gym"/);
});

test("callback page still completes PKCE exchange (deep link lands there)", () => {
  assert.match(callback, /exchangeCodeForSession\(code\)/);
});

// ---------------------------------------------------------------------------
// Regression: "Google login from the APK finishes on the WEBSITE" (2026-11).
// The browser callback page used to finish the login itself as soon as it saw
// a session, so the user ended logged-in in Chrome while the APK stayed logged
// out ("تمام" → website home page). The APK marks its redirect with native=1 and
// the browser side must always hand the result back to the app. A redirect
// straight to the app's scheme is not used: Chrome can block it with no tap, and
// then the user has nothing to press.
// ---------------------------------------------------------------------------
test("native-oauth: APK redirect is marked with native=1", () => {
  assert.match(native, /auth\/callback\.html\?native=1/);
  assert.match(native, /redirectTo: landingPage/);
});

test("native-oauth: account chooser goes through queryParams (supabase-js ignores a bare prompt)", () => {
  assert.match(native, /queryParams: \{ prompt: 'select_account' \}/);
});

test("callback page: APK login shows a real link back to the app before anything loads", () => {
  const link = callback.indexOf("openAppLink");
  const moduleScript = callback.indexOf('<script type="module">');
  assert.ok(link > -1 && link < moduleScript, "the link is built before the module script");
  assert.match(callback, /if \(window\.__dpAppHandoff\) return true;/);
});

test("callback page: native-originated flow hands off to the app BEFORE completing", () => {
  assert.match(callback, /async function handOffToAppIfRequested\(\)/);
  assert.match(callback, /if \(params\.get\('native'\) !== '1'\) return false;/);
  const guard = callback.indexOf("if (await handOffToAppIfRequested()) return;");
  const complete = callback.indexOf("await completeWithUser(user)");
  assert.ok(guard > -1, "handleCallback calls the hand-off guard");
  assert.ok(complete > -1, "callback still completes the login for native pages");
  assert.ok(guard < complete, "hand-off guard runs before any local completion");
});

test("callback page: hand-off uses an Android intent URL with the app package", () => {
  assert.match(callback, /intent:\/\/auth\/callback\.html/);
  assert.match(callback, /package=com\.digitalpulse\.gym/);
  assert.match(callback, /S\.browser_fallback_url=/);
});

test("callback page: adopts a session forwarded from the browser (no PKCE verifier)", () => {
  assert.match(callback, /supabase\.auth\.setSession\(\{/);
  assert.match(callback, /refresh_token: hashTokens\(\)\.refresh_token/);
});

// Supabase sends people only to the GitHub address; a Google login started on any
// other home of the app used to end on the old site's front page, signed out.
test("Google login: every site returns through an allowed address and lands back on itself", async () => {
  const { oauthReturnUrl } = await import("../js/config.js");
  const relay = readFileSync(new URL("../auth/return.html", import.meta.url), "utf8").match(/<script>([\s\S]*?)<\/script>/)[1];
  const land = (address, extra = "&code=abc") => {
    const url = new URL(address + extra);
    let to = "";
    new Function("location", "URLSearchParams", relay)({ search: url.search, hash: url.hash, replace: (u) => { to = u; } }, URLSearchParams);
    return to;
  };
  const github = "https://ibrheamkhalaf88-collab.github.io/GymOS/";
  assert.equal(oauthReturnUrl("app.html", github), `${github}auth/callback.html?return=app.html`);
  for (const base of ["https://digitalpulsegym.pages.dev/", "app://bundle/"]) {
    const address = oauthReturnUrl("app.html", base);
    assert.ok(address.startsWith(`${github}auth/return.html?`));
    assert.equal(land(address), `${base}auth/callback.html?return=app.html&code=abc`);
  }
  assert.equal(land(`${github}auth/return.html?site=pages`, "&error=access_denied"), "https://digitalpulsegym.pages.dev/auth/callback.html?error=access_denied");
  for (const site of ["https://evil.com", "//evil.com", "constructor", ""]) {
    assert.equal(land(`${github}auth/return.html?site=${encodeURIComponent(site)}`), "../login.html", "never to an address from the URL");
  }
});
