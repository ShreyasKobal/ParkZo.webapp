import test from "node:test";
import assert from "node:assert/strict";
import {
  addMinutesIst,
  buildQuoteWindow,
  defaultStart,
  formatAmount,
  formatDuration,
  getAccessToken,
  listCta,
  loggedOutAction,
  quoteErrorMessage,
  requestQuote,
  todayIst,
} from "../../lib/booking/quoteClient.js";

const LOC = "33333333-3333-4333-8333-333333333333";

test("buildQuoteWindow: exact IST start and end, both with explicit offset", () => {
  const r = buildQuoteWindow("2026-12-22", "10:17", "2026-12-22", "11:52");
  assert.equal(r.ok, true);
  assert.equal(r.value.start_time, "2026-12-22T10:17:00+05:30");
  assert.equal(r.value.end_time, "2026-12-22T11:52:00+05:30");
});

test("buildQuoteWindow: end on a later date (overnight)", () => {
  const r = buildQuoteWindow("2026-12-22", "23:00", "2026-12-23", "01:30");
  assert.equal(r.ok, true);
  assert.equal(r.value.end_time, "2026-12-23T01:30:00+05:30");
});

test("buildQuoteWindow: minimum 1 hour, end after start", () => {
  assert.equal(buildQuoteWindow("2026-12-22", "10:00", "2026-12-22", "11:00").ok, true);
  const short = buildQuoteWindow("2026-12-22", "10:00", "2026-12-22", "10:59");
  assert.equal(short.ok, false);
  assert.match(short.message, /at least 1 hour/);
  const same = buildQuoteWindow("2026-12-22", "10:00", "2026-12-22", "10:00");
  assert.match(same.message, /after the start/);
  const before = buildQuoteWindow("2026-12-22", "10:00", "2026-12-21", "12:00");
  assert.match(before.message, /after the start/);
});

test("buildQuoteWindow: rejects missing or bad fields", () => {
  assert.equal(buildQuoteWindow("", "10:00", "2026-12-22", "12:00").ok, false);
  assert.equal(buildQuoteWindow("2026-12-22", "", "2026-12-22", "12:00").ok, false);
  assert.equal(buildQuoteWindow("2026-12-22", "10:00", "", "12:00").ok, false);
  assert.equal(buildQuoteWindow("2026-12-22", "10:00", "2026-12-22", "").ok, false);
  assert.equal(buildQuoteWindow("2026-12-22", "25:00", "2026-12-22", "12:00").ok, false);
  assert.equal(buildQuoteWindow("2026-02-31", "10:00", "2026-03-03", "12:00").ok, false);
  assert.equal(buildQuoteWindow("2026-02-27", "10:00", "2026-02-30", "12:00").ok, false);
});

test("addMinutesIst: default end is 2 hours after start, across midnight", () => {
  assert.deepEqual(addMinutesIst("2026-12-22", "10:30", 120), { date: "2026-12-22", time: "12:30" });
  assert.deepEqual(addMinutesIst("2026-12-22", "23:30", 120), { date: "2026-12-23", time: "01:30" });
});

test("formatDuration: hours and minutes", () => {
  assert.equal(formatDuration(95), "1 hr 35 min");
  assert.equal(formatDuration(120), "2 hr");
  assert.equal(formatDuration(30), "30 min");
  assert.equal(formatDuration(95.5), "1 hr 36 min");
});

test("defaultStart: next half hour in IST, at least 15 minutes ahead", () => {
  assert.deepEqual(defaultStart(Date.parse("2026-12-21T05:10:00Z")), { date: "2026-12-21", time: "11:00" });
  assert.deepEqual(defaultStart(Date.parse("2026-12-21T18:40:00Z")), { date: "2026-12-22", time: "00:30" });
  assert.equal(todayIst(Date.parse("2026-12-21T19:00:00Z")), "2026-12-22");
});

test("quoteErrorMessage: friendly text, server text only for limit codes", () => {
  assert.match(quoteErrorMessage("in_past"), /already passed/);
  assert.equal(
    quoteErrorMessage("max_duration", "Booking exceeds the maximum duration of 720 minutes for this location"),
    "Booking exceeds the maximum duration of 720 minutes for this location"
  );
  assert.match(quoteErrorMessage("booking_service_not_configured"), /isn't switched on/);
  assert.match(quoteErrorMessage("weird_code", "raw db text"), /Something went wrong/);
});

test("quoteErrorMessage: inherited property names are not known codes", () => {
  for (const name of ["toString", "constructor", "__proto__", "hasOwnProperty", "valueOf", "isPrototypeOf"]) {
    assert.equal(quoteErrorMessage(name), "Something went wrong. Please try again.", name);
    assert.equal(quoteErrorMessage(name, "server text"), "Something went wrong. Please try again.", name);
  }
  assert.equal(quoteErrorMessage(null), "Something went wrong. Please try again.");
  assert.equal(quoteErrorMessage(42), "Something went wrong. Please try again.");
  assert.equal(quoteErrorMessage("max_duration"), "Something went wrong. Please try again.");
});

function fakeFetch(status, payload, seen) {
  return async (url, init) => {
    if (seen) seen.push({ url, init });
    return { ok: status >= 200 && status < 300, status, json: async () => payload };
  };
}

test("requestQuote: sends Bearer token and JSON body, returns quote", async () => {
  const seen = [];
  const quote = { available: true, available_slots: 3, amount: 80, rate_per_hour: 40, duration_minutes: 120 };
  const body = { location_id: LOC, vehicle_type: "4_wheeler", start_time: "2026-12-22T10:30:00+05:30", end_time: "2026-12-22T07:00:00.000Z" };
  const r = await requestQuote({ fetchImpl: fakeFetch(200, { ok: true, quote }, seen), token: "tok", body });
  assert.deepEqual(r, { ok: true, quote });
  assert.equal(seen[0].url, "/api/bookings/quote");
  assert.equal(seen[0].init.method, "POST");
  assert.equal(seen[0].init.headers.Authorization, "Bearer tok");
  assert.deepEqual(JSON.parse(seen[0].init.body), body);
});

test("requestQuote: available:false is still a success", async () => {
  const r = await requestQuote({ fetchImpl: fakeFetch(200, { ok: true, quote: { available: false } }), token: "t", body: {} });
  assert.equal(r.ok, true);
  assert.equal(r.quote.available, false);
});

test("requestQuote: API error codes become friendly messages", async () => {
  const r = await requestQuote({
    fetchImpl: fakeFetch(503, { ok: false, error: { code: "booking_service_not_configured", message: "x" } }),
    token: "t",
    body: {},
  });
  assert.equal(r.ok, false);
  assert.equal(r.code, "booking_service_not_configured");
  assert.match(r.message, /isn't switched on/);
});

test("requestQuote: network failure and non-JSON never throw", async () => {
  const offline = await requestQuote({ fetchImpl: async () => { throw new TypeError("fetch failed"); }, token: "t", body: {} });
  assert.equal(offline.code, "network");
  const html = await requestQuote({
    fetchImpl: async () => ({ ok: false, status: 502, json: async () => { throw new SyntaxError("bad"); } }),
    token: "t",
    body: {},
  });
  assert.equal(html.ok, false);
  assert.match(html.message, /Something went wrong/);
});

test("formatAmount: Indian rupee format", () => {
  assert.equal(formatAmount(80), "₹80");
  assert.equal(formatAmount(62.5), "₹62.50");
  assert.equal(formatAmount(125000), "₹1,25,000");
});

test("loggedOutAction: no login button when the car park is full", () => {
  const a = loggedOutAction("full", 0);
  assert.equal(a.kind, "full");
  assert.equal(a.label, null);
  assert.match(a.note, /full right now/);
});

test("loggedOutAction: few spots left asks to book quickly", () => {
  assert.deepEqual(loggedOutAction("limited", 1), {
    kind: "hurry",
    label: "Log in to book quickly",
    note: "Only 1 spot left right now.",
  });
  assert.equal(loggedOutAction("limited", 2).note, "Only 2 spots left right now.");
});

test("loggedOutAction: plenty of spots or unknown shows the normal button", () => {
  assert.equal(loggedOutAction("available", 8).label, "Log in to book");
  assert.equal(loggedOutAction("unset", 0).label, "Log in to book");
});

test("listCta: Book a slot, Book quickly, or Check a later time when full", () => {
  assert.deepEqual(listCta("available"), { kind: "book", label: "Book a slot" });
  assert.deepEqual(listCta("unset"), { kind: "book", label: "Book a slot" });
  assert.deepEqual(listCta("limited"), { kind: "hurry", label: "Book quickly" });
  assert.deepEqual(listCta("full"), { kind: "later", label: "Check a later time" });
});
