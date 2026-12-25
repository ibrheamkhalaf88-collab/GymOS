// Static guards for two entry-flow UX fixes:
// 1) First-timers from the landing "ابدأ" button must land on the LOGIN page
//    (sign in / create account / Google) — they don't have an activation code.
// 2) Forgot password uses an emailed code, not a link tied to one address.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const onboarding = readFileSync(new URL("../js/onboarding.js", import.meta.url), "utf8");
const login = readFileSync(new URL("../js/login.js", import.meta.url), "utf8");

test("onboarding: unlicensed finish goes to login, not the activation-code page", () => {
  assert.match(onboarding, /location\.replace\(hasActiveSession\(\) \? "app\.html" : "login\.html"\)/);
  assert.doesNotMatch(onboarding, /"activate\.html"/);
});

test("login: forgot-password opens the emailed-code page, which works from every address", () => {
  assert.match(readFileSync(new URL("../login.html", import.meta.url), "utf8"), /href="reset-password\.html" id="forgotLink"/);
  assert.doesNotMatch(login, /resetPasswordForEmail/);
});
