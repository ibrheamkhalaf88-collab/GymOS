// The sums on the money page and in the trainers' files.
import { test } from "node:test";
import assert from "node:assert/strict";
import { bySection, monthSummary, monthlyHistory, unpaidBills, salaryOwed, debtors, trainerStats, changePct, periodBounds, statement, fridgeAccount } from "../js/finance.js";

const at = (y, m, d) => new Date(y, m - 1, d, 12).getTime();
const NOW = at(2026, 12, 20);
const row = (type, amount, date, o = {}) => ({ id: `${type}${amount}${date}`, type, amount, date, ...o });
const ledger = [
  row("revenue", 300, at(2026, 12, 2), { category: "subscriptions", method: "cash", trainerId: "t1" }),
  row("revenue", 100, at(2026, 12, 31), { category: "pos", method: "card" }),
  row("expense", 150, at(2026, 12, 5), { category: "rent", method: "cash", billId: "b1" }),
  row("revenue", 200, at(2026, 11, 30), { category: "subscriptions", trainerId: "t1" }),
  row("expense", 50, at(2025, 12, 31), { category: "rent" }),
];

test("a month's summary counts only its own days and compares with the month before", () => {
  const s = monthSummary(ledger, 0, NOW);
  assert.deepEqual([s.revenue, s.expenses, s.net], [400, 150, 250]);
  assert.deepEqual(s.previous, { revenue: 200, expenses: 0, net: 200 });
  assert.equal(s.year.net, 450, "last year's rent is not in this year");
  assert.deepEqual(s.revenueBy, [["subscriptions", 300], ["pos", 100]]);
  assert.deepEqual(Object.fromEntries(s.methodBy), { cash: 150, card: 100 });
  assert.equal(monthSummary(ledger, -12, NOW).expenses, 50);
  assert.equal(changePct(400, 200), 100);
  assert.equal(changePct(400, 0), null);
});

test("history runs oldest to newest and ends at the chosen month", () => {
  const h = monthlyHistory(ledger, 3, 0, NOW);
  assert.deepEqual(h.map((x) => x.net), [0, 200, 250]);
});

test("a fixed bill is due until a payment for it is recorded this month", () => {
  const bills = [{ id: "b1", day: 1, amount: 150 }, { id: "b2", day: 31, amount: 40 }, { id: "b3", day: 10, amount: 5 }];
  assert.deepEqual(unpaidBills(bills, ledger, NOW).map((b) => [b.id, b.overdue]), [["b3", true], ["b2", false]]);
  const feb = unpaidBills([bills[1]], [], at(2027, 2, 3))[0];
  assert.equal(new Date(feb.dueAt).getDate(), 28, "day 31 falls on the last day of a short month");
});

test("salary: advances since the last payment come off, and any excess carries over", () => {
  const t = { id: "t1", salary: 300, lastPaidAt: at(2026, 11, 20) };
  const adv = (n, d) => row("expense", n, d, { category: "advance", trainerId: "t1" });
  assert.equal(salaryOwed(t, [adv(80, at(2026, 11, 10))]).amount, 300, "already settled with the last salary");
  assert.deepEqual(salaryOwed(t, [adv(100, at(2026, 12, 1))]), { advances: 100, amount: 200, carry: 0 });
  assert.deepEqual(salaryOwed(t, [adv(350, at(2026, 12, 1))]), { advances: 350, amount: 0, carry: 50 });
  assert.equal(salaryOwed({ ...t, advanceCarry: 50 }, []).amount, 250);
});

test("debtors are listed largest first; trainers are credited with their own members only", () => {
  assert.deepEqual(debtors([{ id: 1, dueAmount: 5 }, { id: 2 }, { id: 3, dueAmount: "20" }]).map((m) => m.id), [3, 1]);
  const members = [
    { id: "a", trainerId: "t1", createdAt: at(2026, 12, 3) }, { id: "b", trainerId: "t1", createdAt: at(2026, 10, 3) },
    { id: "c", trainerId: "t2", createdAt: at(2026, 12, 3) }, { id: "d", createdAt: at(2026, 12, 3) },
  ];
  const s = trainerStats("t1", members, ledger, NOW);
  assert.deepEqual([s.month, s.total, s.revenueMonth, s.revenueTotal], [1, 2, 300, 500]);
});

test("periods follow the calendar and can be stepped back", () => {
  const p = (...a) => { const { start, end } = periodBounds(...a); return [start, end - 1].map((t) => new Date(t).toLocaleDateString("en-CA")); };
  assert.deepEqual(p("day", -1, NOW), ["2026-12-19", "2026-12-19"]);
  assert.deepEqual(p("week", 0, NOW), ["2026-12-19", "2026-12-25"], "Saturday to Friday");
  assert.deepEqual(p("quarter", -1, NOW), ["2026-07-01", "2026-09-30"]);
  assert.deepEqual(p("month", -10, at(2026, 12, 31)), ["2026-02-01", "2026-02-28"]);
  assert.deepEqual(p("year", 0, NOW), ["2026-01-01", "2026-12-31"]);
  assert.deepEqual(p("custom", 0, NOW, at(2026, 5, 9), at(2026, 5, 2)), ["2026-05-02", "2026-05-09"]);
});

test("statement: every line adds up, subscriptions are told apart, and the balance carries over", () => {
  const sub = (amount, m, d, o) => row("revenue", amount, at(2026, m, d), { category: "subscriptions", method: "cash", ...o });
  const all = [
    sub(100, 12, 2, { description: "Membership: A" }), sub(60, 12, 3, { description: "Renewal: B" }), sub(20, 12, 4, { debt: true }),
    row("expense", 50, at(2026, 12, 5), { category: "rent" }),
    sub(30, 11, 3, { description: "Renewal: B" }), sub(500, 11, 28, { description: "Membership: C" }),
  ];
  const s = statement(all, periodBounds("month", 0, NOW), periodBounds("month", -1, NOW), NOW);
  assert.deepEqual(s.revenueLines.map((x) => [x.key, x.amount, x.before]), [["new", 100, 0], ["renewal", 60, 30], ["debt", 20, 0]]);
  assert.deepEqual([s.revenue, s.expenses, s.net, s.margin], [180, 50, 130, 72]);
  assert.equal(s.previous.revenue, 30, "a running month is compared with the same days, not the whole month before");
  assert.deepEqual([s.opening, s.closing], [530, 660]);
  const byMethod = statement(all, periodBounds("month", 0, NOW), periodBounds("month", -1, NOW), NOW, (l) => l.method);
  assert.deepEqual(byMethod.revenueLines.map((x) => [x.key, x.amount]), [["cash", 180]]);
});

test("the fridge has its own account: sales, today's sales, stock and profit", () => {
  const rows = [
    row("revenue", 12, at(2026, 12, 20), { category: "fridge" }), row("revenue", 8, at(2026, 12, 3), { category: "fridge" }),
    row("expense", 15, at(2026, 12, 2), { category: "fridge-stock" }), ...ledger,
  ];
  assert.deepEqual(fridgeAccount(rows, NOW), { sold: 20, today: 12, stock: 15, profit: 5 });
});

test("bySection: each section's items and sums, the shared ones apart, and all of them together", () => {
  const r = (type, category, amount, s, description = "") => ({ type, category, amount, s, description });
  const out = bySection([
    r("revenue", "subscriptions", 30, "male", "Membership: A"), r("revenue", "subscriptions", 50, "female", "Membership: B"),
    r("revenue", "fridge", 5, "female"), r("expense", "rent", 60, ""), r("expense", "salary", 20, "male"),
  ], (l) => l.s);
  assert.deepEqual(out.revenue[0], { type: "revenue", key: "new", all: 80, male: 30, female: 50 });
  assert.deepEqual(out.expense.map((x) => [x.key, x.all]), [["rent", 60], ["salary", 20]]);
  assert.deepEqual(out.totals, { all: { in: 85, out: 80 }, male: { in: 30, out: 20 }, female: { in: 55, out: 0 }, "": { in: 0, out: 60 } });
  assert.deepEqual(bySection([], () => "").totals, { all: { in: 0, out: 0 } });
});
