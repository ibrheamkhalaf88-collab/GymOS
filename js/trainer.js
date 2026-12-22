// ============================================================
// Trainers' page — opened from the personal link the gym owner sends.
// The server decides what a trainer sees: their own members whose subscription
// ended or is frozen, and how many they registered. Nothing about money.
// ============================================================

import { appConfig } from "./config.js";
import { PLANS, SECTIONS, uid } from "./store.js";
import { escapeHtml, fmt, showToast } from "./ui.js";

// The link's token stays in the address, so a home-screen shortcut keeps it.
const TOKEN_KEY = "dpt_token";
const token = location.hash.slice(1) || localStorage.getItem(TOKEN_KEY) || "";
if (token) localStorage.setItem(TOKEN_KEY, token);
const whose = token.slice(-24); // another trainer's link on this phone gets its own copy
const VIEW_KEY = `dpt_view_${whose}`;
const QUEUE_KEY = `dpt_queue_${whose}`; // registrations made without internet
const page = document.getElementById("page");

const load = (key, fallback) => { try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; } };
const save = (key, value) => localStorage.setItem(key, JSON.stringify(value));
let view = load(VIEW_KEY, null);
let online = true;

class ApiError extends Error {
  constructor(code, status) { super(code); this.code = code; this.status = status; }
}
async function api(path, body) {
  let res;
  try {
    res = await fetch(`${appConfig.apiUrl}${path}`, {
      method: body ? "POST" : "GET",
      headers: { "Content-Type": "application/json", apikey: appConfig.supabaseAnonKey, Authorization: `Bearer ${token}` },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout?.(15000),
    });
  } catch { throw new ApiError("OFFLINE", 0); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(data.error || "FAILED", res.status);
  return data;
}

function showView(next) {
  view = next;
  save(VIEW_KEY, view);
  online = true;
  render();
}

const MESSAGES = {
  UNAUTHORIZED: "الرابط غير صحيح. اطلب من صاحب النادي يبعتلك رابطك من جديد.",
  LINK_DISABLED: "صاحب النادي أوقف هذا الرابط. اطلب منه رابط جديد.",
  GYM_INACTIVE: "حساب النادي متوقف حالياً. راجع صاحب النادي.",
};

let running = null;
let again = false;
// One run at a time; a registration saved during a run gets a run of its own.
function refresh() {
  if (running) { again = true; return running; }
  running = sync().finally(() => { running = null; });
  return running;
}
async function sync() {
  try {
    // Oldest first. One the server refuses for good must not block the rest.
    for (const item of load(QUEUE_KEY, [])) {
      try { await api("/api/trainer/members", item); }
      catch (e) {
        if (e.code !== "BAD_REQUEST") throw e;
        showToast(`ما انقبل تسجيل ${item.name} — سجّله من جديد`, "err", 5000);
      }
      save(QUEUE_KEY, load(QUEUE_KEY, []).filter((q) => q.id !== item.id));
    }
    if (again) { again = false; return await sync(); }
    showView(await api("/api/trainer/me"));
  } catch (e) {
    if (MESSAGES[e.code]) {
      localStorage.removeItem(VIEW_KEY); // the owner closed the page: their members' names go too
      view = null;
      return blocked(MESSAGES[e.code]);
    }
    online = false;
    if (view) render();
    else blocked("ما في اتصال بالإنترنت. افتح الصفحة لما يرجع النت.", true);
  }
}

function blocked(text, retry = false) {
  page.innerHTML = `
    <div class="text-center py-24">
      <span class="material-symbols-outlined text-muted text-5xl">${retry ? "wifi_off" : "link_off"}</span>
      <p class="mt-4 text-on-surface">${text}</p>
      ${retry ? `<button id="retry" class="btn-primary mt-6">حاول مرة ثانية</button>` : ""}
    </div>`;
  document.getElementById("retry")?.addEventListener("click", refresh);
}

const phoneDigits = (p) => String(p || "").replace(/\D/g, "").replace(/^00/, "");
function memberRow(m, note) {
  const wa = phoneDigits(m.phone);
  return `
    <div class="flex items-center justify-between gap-3 border-t border-outline-variant/50 py-3">
      <div class="min-w-0">
        <p class="font-bold truncate">${escapeHtml(m.name)}</p>
        <p class="text-xs text-muted">${note}</p>
      </div>
      ${wa ? `<a href="https://wa.me/${wa}" target="_blank" rel="noopener" class="btn-secondary text-xs px-3 py-2 shrink-0">💬 واتساب</a>` : ""}
    </div>`;
}
const list = (title, rows, empty) => `
  <section class="bg-surface cyber-border rounded-xl p-4">
    <h2 class="font-bold mb-2">${title}</h2>
    ${rows.join("") || `<p class="text-sm text-muted py-2">${empty}</p>`}
  </section>`;

function render() {
  if (document.getElementById("form")) return; // never replace a form someone is filling in
  const waiting = load(QUEUE_KEY, []);
  page.innerHTML = `
    <header>
      <p class="text-xs text-muted">${escapeHtml(view.gym || "Digital Pulse")}</p>
      <h1 class="text-2xl font-bold">أهلاً ${escapeHtml(view.trainer)} 👋</h1>
    </header>
    ${online ? "" : `<p class="text-xs text-accent">بدون إنترنت — هذه آخر بيانات محفوظة</p>`}
    ${waiting.length ? `<p class="bg-accent/10 border border-accent/40 rounded-xl p-3 text-sm">⏳ ${waiting.length} تسجيل محفوظ على جوالك (${escapeHtml(waiting.map((w) => w.name).join("، "))}) — بينبعت لحاله لما يرجع النت</p>` : ""}
    <div class="grid grid-cols-2 gap-3 text-center">
      <div class="bg-surface cyber-border rounded-xl p-4"><p class="text-3xl font-bold text-primary">${view.registeredMonth}</p><p class="text-xs text-muted">سجّلت هذا الشهر</p></div>
      <div class="bg-surface cyber-border rounded-xl p-4"><p class="text-3xl font-bold">${view.registeredTotal}</p><p class="text-xs text-muted">كل متدربيك</p></div>
    </div>
    <button id="add" class="btn-primary w-full">➕ تسجيل عضو جديد</button>
    ${list(`⚠️ انتهى اشتراكهم (${view.ended.length})`, view.ended.map((m) => memberRow(m, `انتهى ${fmt.date(m.expiresAt)}`)), "ما في حدا من متدربيك انتهى اشتراكه")}
    ${list(`❄️ متوقفين (${view.frozen.length})`, view.frozen.map((m) => memberRow(m, `اشتراكه مجمّد${m.remainingDays != null ? ` — باقي له ${Number(m.remainingDays)} يوم` : ""}`)), "ما في حدا من متدربيك متوقف")}
    ${list("🆕 آخر من سجّلت", view.latest.map((m) => `<p class="flex justify-between gap-3 border-t border-outline-variant/50 py-2 text-sm"><span class="truncate">${escapeHtml(m.name)}</span><span class="text-muted shrink-0">${fmt.date(m.createdAt)}</span></p>`), "لسا ما سجّلت حدا")}`;
  document.getElementById("add").onclick = openForm;
}

function openForm() {
  const price = (key) => Number(view.prices?.[key] ?? PLANS.find((p) => p.key === key).defaultPrice);
  const label = "text-xs text-muted";
  page.innerHTML = `
    <h1 class="text-2xl font-bold">تسجيل عضو جديد</h1>
    <form id="form" class="bg-surface cyber-border rounded-xl p-4 flex flex-col gap-4">
      <div><label class="${label}" for="name">الاسم</label><input id="name" name="name" required maxlength="60" autocomplete="off" class="dp-field mt-1" /></div>
      <div><label class="${label}" for="phone">رقم الجوال</label><input id="phone" name="phone" type="tel" dir="ltr" maxlength="20" autocomplete="off" class="dp-field mt-1" /></div>
      <div class="grid grid-cols-2 gap-3">
        <div><label class="${label}" for="plan">الباقة</label><select id="plan" name="plan" class="dp-field mt-1">
          ${PLANS.map((p) => `<option value="${p.key}">${p.ar} — $${price(p.key)}</option>`).join("")}</select></div>
        <div><label class="${label}" for="days">المدة (أيام)</label><input id="days" name="days" type="number" min="1" max="1095" value="30" required dir="ltr" class="dp-field mt-1" /></div>
        <div><label class="${label}" for="paid">دفع كاش ($)</label><input id="paid" name="paidAmount" type="number" min="0" step="any" value="${price(PLANS[0].key)}" required dir="ltr" class="dp-field mt-1" /></div>
        <div><label class="${label}" for="due">باقي عليه ($)</label><input id="due" name="dueAmount" type="number" min="0" step="any" value="0" required dir="ltr" class="dp-field mt-1" /></div>
      </div>
      ${view.split ? `<div><label class="${label}" for="gender">القسم</label><select id="gender" name="gender" required class="dp-field mt-1">
        <option value="">اختر القسم</option>
        ${Object.entries(SECTIONS).map(([k, n]) => `<option value="${k}" ${k === view.section ? "selected" : ""}>${n}</option>`).join("")}</select></div>` : ""}
      <div class="flex gap-3">
        <button type="button" id="cancel" class="btn-secondary flex-1">رجوع</button>
        <button type="submit" class="btn-primary flex-1">تسجيل</button>
      </div>
    </form>`;
  const form = document.getElementById("form");
  const close = () => { form.remove(); render(); };
  form.elements.plan.onchange = (e) => { form.elements.paidAmount.value = price(e.target.value); };
  document.getElementById("cancel").onclick = close;
  form.onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    const name = String(fd.get("name")).trim();
    if (!name) return;
    // Saved on the phone first, sent second: a dropped connection loses nothing,
    // and the id makes a repeat harmless.
    save(QUEUE_KEY, [...load(QUEUE_KEY, []), {
      id: uid("m"), at: Date.now(), name, phone: String(fd.get("phone")).trim(), plan: fd.get("plan"), days: Number(fd.get("days")),
      paidAmount: Number(fd.get("paidAmount")), dueAmount: Number(fd.get("dueAmount")),
      ...(fd.get("gender") ? { gender: fd.get("gender") } : {}),
    }]);
    close();
    await refresh();
    showToast(load(QUEUE_KEY, []).length ? `${name}: محفوظ على جوالك، بينبعت لما يرجع النت` : `${name}: تم التسجيل عند النادي`);
  };
}

if (!token) blocked(MESSAGES.UNAUTHORIZED);
else {
  if (view) render();
  refresh();
  window.addEventListener("online", refresh);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") refresh(); });
  window.addEventListener("hashchange", () => location.reload()); // another link opened in this tab
}
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => { /* works online without it */ });
