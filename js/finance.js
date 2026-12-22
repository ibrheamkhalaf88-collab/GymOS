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
    training: ["Private training", "تدريب خاص"],
    "other-income": ["Other income", "دخل آخر"],
  },
  expense: {
    rent: ["Rent", "إيجار"],
    utilities: ["Utilities", "كهرباء وماء وإنترنت"],
    maintenance: ["Maintenance", "صيانة"],
    equipment: ["Equipment", "أجهزة ومعدات"],
    supplies: ["Supplies", "مشتريات ومستلزمات"],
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
