// ============================================================
// Finance — the sums behind the money page, reports and trainers.
// Pure functions over the stored rows; nothing here reads or writes storage.
// ============================================================

const DAY = 86400000;
const num = (v) => Number(v) || 0;
const sum = (rows) => rows.reduce((s, r) => s + num(r.amount), 0);

// key → [English, Arabic]. `auto` ones are recorded by their own screens
// (salary, advance…), so the manual form does not offer them.
export const CATEGORIES = {
  revenue: {
    subscriptions: ["Subscriptions", "اشتراكات"],
    pos: ["Sales", "بيع منتجات"],
    fridge: ["Drinks & fridge", "مشاريب وثلاجة"],
    training: ["Private training", "تدريب خاص"],
    "other-income": ["Other income", "دخل آخر"],
  },
  expense: {
    rent: ["Rent", "إيجار"],
    utilities: ["Utilities", "كهرباء وماء وإنترنت"],
    maintenance: ["Maintenance", "صيانة"],
    equipment: ["Equipment", "أجهزة ومعدات"],
    supplies: ["Supplies", "مشتريات ومستلزمات"],
    "fridge-stock": ["Fridge stock", "بضاعة الثلاجة"],
    marketing: ["Marketing", "دعاية وإعلان"],
    taxes: ["Taxes & fees", "ضرائب ورسوم"],
    "other-expense": ["Other expense", "مصروف آخر"],
    salary: ["Salary", "رواتب"],
    advance: ["Advance", "سلف"],
    failed: ["Failed payment", "فشل دفع"],
  },
};
export const AUTO_CATEGORIES = ["salary", "advance", "failed"];
export const categoryName = (key) => CATEGORIES.revenue[key] || CATEGORIES.expense[key] || [key || "—", key || "—"];

export const METHODS = { cash: "نقدي", card: "بطاقة", transfer: "تحويل" };

/** First and last instant of the month `offset` months from now. */
export function monthBounds(offset = 0, now = Date.now()) {
  const start = new Date(now); start.setDate(1); start.setHours(0, 0, 0, 0); start.setMonth(start.getMonth() + offset);
  const end = new Date(start); end.setMonth(start.getMonth() + 1);
  return { start: start.getTime(), end: end.getTime() };
}

export function totals(rows) {
  const revenue = sum(rows.filter((l) => l.type === "revenue"));
  const expenses = sum(rows.filter((l) => l.type === "expense"));
  return { revenue, expenses, net: revenue - expenses };
}

/** The fridge's own account: drinks sold minus the stock bought for it. */
export function fridgeAccount(rows, now = Date.now()) {
  const today = new Date(now).setHours(0, 0, 0, 0);
  const sales = rows.filter((l) => l.type === "revenue" && l.category === "fridge");
  const sold = sum(sales), stock = sum(rows.filter((l) => l.type === "expense" && l.category === "fridge-stock"));
  return { sold, today: sum(sales.filter((l) => l.date >= today)), stock, profit: sold - stock };
}

function groupBy(rows, key) {
  const out = new Map();
  rows.forEach((l) => out.set(l[key] || "", (out.get(l[key] || "") || 0) + num(l.amount)));
  return [...out].sort((a, b) => b[1] - a[1]);
}

/** Everything the money page says about one month. */
export function monthSummary(ledger, offset = 0, now = Date.now()) {
  const { start, end } = monthBounds(offset, now);
  const prev = monthBounds(offset - 1, now);
  const rows = ledger.filter((l) => l.date >= start && l.date < end);
  const yearStart = new Date(start); yearStart.setMonth(0);
  return {
    rows,
    ...totals(rows),
    previous: totals(ledger.filter((l) => l.date >= prev.start && l.date < prev.end)),
    year: totals(ledger.filter((l) => l.date >= yearStart.getTime() && l.date < end)),
    revenueBy: groupBy(rows.filter((l) => l.type === "revenue"), "category"),
    expenseBy: groupBy(rows.filter((l) => l.type === "expense"), "category"),
    // Money in minus money out, per way of paying.
    methodBy: groupBy(rows.map((l) => ({ ...l, amount: l.type === "expense" ? -num(l.amount) : num(l.amount) })), "method"),
  };
}

export const PERIODS = { day: "يوم", week: "أسبوع", month: "شهر", quarter: "3 شهور", year: "سنة", custom: "من – إلى" };

/** The calendar period `offset` steps from the current one. The week starts on
 *  Saturday. `custom` takes two days (first and last instants are filled in). */
export function periodBounds(kind, offset = 0, now = Date.now(), from = now, to = now) {
  const start = new Date(kind === "custom" ? Math.min(from, to) : now); start.setHours(0, 0, 0, 0);
  const end = new Date(kind === "custom" ? Math.max(from, to) : start); end.setHours(0, 0, 0, 0);
  if (kind === "custom") { end.setDate(end.getDate() + 1); return { start: start.getTime(), end: end.getTime() }; }
  if (kind === "day" || kind === "week") {
    const days = kind === "week" ? 7 : 1;
    start.setDate(start.getDate() - (days === 7 ? (start.getDay() + 1) % 7 : 0) + offset * days);
    end.setTime(start.getTime()); end.setDate(start.getDate() + days);
  } else {
    const months = { month: 1, quarter: 3, year: 12 }[kind];
    start.setDate(1);
    start.setMonth(Math.floor(start.getMonth() / months) * months + offset * months);
    end.setTime(start.getTime()); end.setMonth(start.getMonth() + months);
  }
  return { start: start.getTime(), end: end.getTime() };
}

/** The line of the statement a row belongs to: its category, with the
 *  subscriptions told apart into new members, renewals and settled debts. */
export function sourceOf(l) {
  if (l.category !== "subscriptions") return l.category || "";
  if (l.debt) return "debt";
  return /^Renewal:/.test(l.description || "") ? "renewal" : /^Membership:/.test(l.description || "") ? "new" : "subscriptions";
}

/** The whole financial statement of a period. `previous` covers the period
 *  before it; while the period is still running, only as many days of it. */
export function statement(ledger, { start, end }, previous, now = Date.now(), keyOf = sourceOf) {
  const prevEnd = now >= start && now < end ? Math.min(previous.end, previous.start + (now - start)) : previous.end;
  const rows = ledger.filter((l) => l.date >= start && l.date < end).sort((a, b) => b.date - a.date);
  const before = ledger.filter((l) => l.date >= previous.start && l.date < prevEnd);
  const lines = (type) => {
    const out = new Map();
    const line = (l) => {
      const key = keyOf(l) || "";
      if (!out.has(key)) out.set(key, { key, amount: 0, before: 0, rows: [] });
      return out.get(key);
    };
    rows.filter((l) => l.type === type).forEach((l) => { const x = line(l); x.amount += num(l.amount); x.rows.push(l); });
    before.filter((l) => l.type === type).forEach((l) => { line(l).before += num(l.amount); });
    return [...out.values()].sort((a, b) => b.amount - a.amount || b.before - a.before);
  };
  const t = totals(rows);
  const opening = totals(ledger.filter((l) => l.date < start)).net;
  return {
    rows, ...t, previous: totals(before), revenueLines: lines("revenue"), expenseLines: lines("expense"),
    margin: t.revenue > 0 ? Math.round((t.net / t.revenue) * 100) : null,
    opening, closing: opening + t.net,
  };
}

/** Money in and out per section: `lines` item by item, `totals` for each section
 *  and under "all" for everything. `sectionOf(row)` names the row's section. */
export function bySection(rows, sectionOf) {
  const lines = new Map(), sums = { all: { in: 0, out: 0 } };
  rows.forEach((l) => {
    const type = l.type === "expense" ? "expense" : "revenue", way = type === "expense" ? "out" : "in";
    const key = type === "expense" ? l.category || "" : sourceOf(l), id = `${type}:${key}`, s = sectionOf(l);
    if (!lines.has(id)) lines.set(id, { type, key, all: 0 });
    const line = lines.get(id);
    sums[s] ||= { in: 0, out: 0 };
    for (const k of [s, "all"]) { line[k] = (line[k] || 0) + num(l.amount); sums[k][way] += num(l.amount); }
  });
  const sorted = [...lines.values()].sort((a, b) => b.all - a.all);
  return { revenue: sorted.filter((x) => x.type === "revenue"), expense: sorted.filter((x) => x.type === "expense"), totals: sums };
}

/** Oldest first, ending with the month at `offset`. */
export function monthlyHistory(ledger, months = 6, offset = 0, now = Date.now()) {
  return Array.from({ length: months }, (_, i) => {
    const { start, end } = monthBounds(offset - (months - 1 - i), now);
    return { start, ...totals(ledger.filter((l) => l.date >= start && l.date < end)) };
  });
}

/** Change against the previous month in percent, or null when there is nothing to compare with. */
export const changePct = (now, before) => (before > 0 ? Math.round(((now - before) / before) * 100) : null);

/** Members who still owe money, largest debt first. */
export const debtors = (members) =>
  members.filter((m) => num(m.dueAmount) > 0).sort((a, b) => num(b.dueAmount) - num(a.dueAmount));

/** Fixed monthly expenses not paid yet this month. */
export function unpaidBills(bills, ledger, now = Date.now()) {
  const { start, end } = monthBounds(0, now);
  const lastDay = new Date(end - DAY / 2).getDate();
  const paid = new Set(ledger.filter((l) => l.billId && l.date >= start && l.date < end).map((l) => l.billId));
  return bills.filter((b) => !paid.has(b.id)).map((b) => {
    const due = new Date(start); due.setDate(Math.min(num(b.day) || 1, lastDay));
    return { ...b, dueAt: due.getTime(), overdue: now >= due.getTime() + DAY };
  }).sort((a, b) => a.dueAt - b.dueAt);
}

/** The next salary payment: the salary minus the advances taken since the last one.
 *  `carry` is what they still owe when the advances exceed the salary. */
export function salaryOwed(trainer, ledger) {
  const since = num(trainer.lastPaidAt);
  const advances = num(trainer.advanceCarry)
    + sum(ledger.filter((l) => l.category === "advance" && l.trainerId === trainer.id && l.date > since));
  const left = num(trainer.salary) - advances;
  return { advances, amount: Math.max(0, left), carry: Math.max(0, -left) };
}

/** What a trainer brought in: members credited to them, and their payments. */
export function trainerStats(trainerId, members, ledger, now = Date.now()) {
  const { start } = monthBounds(0, now);
  const own = members.filter((m) => m.trainerId === trainerId).sort((a, b) => num(b.createdAt) - num(a.createdAt));
  const income = ledger.filter((l) => l.type === "revenue" && l.trainerId === trainerId);
  return {
    members: own,
    total: own.length,
    month: own.filter((m) => num(m.createdAt) >= start).length,
    revenueMonth: sum(income.filter((l) => l.date >= start)),
    revenueTotal: sum(income),
  };
}
