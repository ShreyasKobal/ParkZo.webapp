// Browser-side helpers for the "Book this parking" price check.
// Pure functions only (no Supabase import), so they run in node tests.
// The server (POST /api/bookings/quote) is the only source of truth for
// price and availability; nothing here calculates a price.

// ParkZo's booking rules use one fixed timezone for the MVP: Asia/Kolkata
// (IST, UTC+05:30, no daylight saving). Times the visitor picks are IST.
export const IST_OFFSET = "+05:30";
const IST_OFFSET_MS = 330 * 60 * 1000;

// The database rule: bookings must be at least 1 hour. The server checks it
// too (and each location's maximum); this only gives a faster, clearer message.
export const MIN_DURATION_MINUTES = 60;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

// Next half-hour boundary in IST, at least 15 minutes from now.
// Returns { date: "YYYY-MM-DD", time: "HH:MM" }.
export function defaultStart(nowMs = Date.now()) {
  const half = 30 * 60 * 1000;
  const istMs = nowMs + IST_OFFSET_MS + 15 * 60 * 1000;
  const rounded = new Date(Math.ceil(istMs / half) * half);
  const iso = rounded.toISOString();
  return { date: iso.slice(0, 10), time: iso.slice(11, 16) };
}

export function todayIst(nowMs = Date.now()) {
  return new Date(nowMs + IST_OFFSET_MS).toISOString().slice(0, 10);
}

function parseIst(date, time) {
  if (!DATE_RE.test(date || "") || !TIME_RE.test(time || "")) return { ok: false };
  const iso = date + "T" + time + ":00" + IST_OFFSET;
  const ms = Date.parse(iso);
  if (Number.isNaN(ms) ||
      new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 10) !== date) {
    return { ok: false };
  }
  return { ok: true, ms, iso };
}

export function addMinutesIst(date, time, minutes) {
  const p = parseIst(date, time);
  if (!p.ok) return { date, time };
  const iso = new Date(p.ms + IST_OFFSET_MS + minutes * 60 * 1000).toISOString();
  return { date: iso.slice(0, 10), time: iso.slice(11, 16) };
}

// Builds exact IST start/end values. Server remains authoritative for rules
// and 30-minute billing blocks.
export function buildQuoteWindow(startDate, startTime, endDate, endTime) {
  if (!DATE_RE.test(startDate || "")) return { ok: false, message: "Pick a start date." };
  if (!TIME_RE.test(startTime || "")) return { ok: false, message: "Pick a start time." };
  if (!DATE_RE.test(endDate || "")) return { ok: false, message: "Pick an end date." };
  if (!TIME_RE.test(endTime || "")) return { ok: false, message: "Pick an end time." };
  const start = parseIst(startDate, startTime);
  if (!start.ok) return { ok: false, message: "The start date isn't valid." };
  const end = parseIst(endDate, endTime);
  if (!end.ok) return { ok: false, message: "The end date isn't valid." };
  if (end.ms <= start.ms) {
    return { ok: false, message: "The end time must be after the start time." };
  }
  if (end.ms - start.ms < MIN_DURATION_MINUTES * 60 * 1000) {
    return { ok: false, message: "Bookings must be at least 1 hour long." };
  }
  return { ok: true, value: { start_time: start.iso, end_time: end.iso } };
}

export function formatDuration(minutes) {
  const total = Math.round(Number(minutes));
  if (!Number.isFinite(total) || total < 0) return "";
  const h = Math.floor(total / 60);
  const m = total % 60;
  if (h && m) return h + " hr " + m + " min";
  if (h) return h + " hr";
  return m + " min";
}

const MESSAGES = Object.freeze({
  unauthenticated: "Your login has expired. Please log in again.",
  invalid_request: "Some booking details look wrong. Please check them.",
  invalid_window: "The end time must be after the start time.",
  min_duration: "Bookings must be at least 1 hour long.",
  max_duration: null,
  too_far_ahead: null,
  in_past: "That start time has already passed. Pick a later time.",
  outside_hours: "This parking is closed for part of that time.",
  location_unavailable: "This parking isn't open for booking right now.",
  booking_service_not_configured: "Booking isn't switched on yet. Please check back soon.",
  temporarily_unavailable: "We couldn't reach the booking service. Please try again in a moment.",
  internal_error: "Something went wrong on our side. Please try again.",
});
const GENERIC_ERROR = "Something went wrong. Please try again.";

export function quoteErrorMessage(code, serverMessage) {
  if (typeof code !== "string" || !Object.hasOwn(MESSAGES, code)) return GENERIC_ERROR;
  if (MESSAGES[code]) return MESSAGES[code];
  return typeof serverMessage === "string" && serverMessage ? serverMessage : GENERIC_ERROR;
}

export async function getAccessToken(authClient) {
  try {
    const { data, error } = await authClient.getSession();
    if (error) throw error;
    const token = data?.session?.access_token;
    if (typeof token === "string" && token) return { ok: true, token };
    return { ok: false, code: "unauthenticated", message: MESSAGES.unauthenticated };
  } catch {
    return { ok: false, code: "session_error", message: "We couldn't check your login. Please try again." };
  }
}

export async function requestQuote({ fetchImpl = fetch, token, body, signal }) {
  let res;
  try {
    res = await fetchImpl("/api/bookings/quote", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
      body: JSON.stringify(body),
      cache: "no-store",
      signal,
    });
  } catch (err) {
    if (err && err.name === "AbortError") return { ok: false, code: "aborted", message: "" };
    return { ok: false, code: "network", message: "You seem to be offline. Check your connection and try again." };
  }
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  if (res.ok && data && data.ok === true && data.quote) return { ok: true, quote: data.quote };
  const code = data?.error?.code ?? null;
  return { ok: false, code, message: quoteErrorMessage(code, data?.error?.message) };
}

export function formatAmount(amount) {
  const n = Number(amount);
  if (!Number.isFinite(n)) return "";
  return "₹" + n.toLocaleString("en-IN", {
    minimumFractionDigits: Number.isInteger(n) ? 0 : 2,
    maximumFractionDigits: 2,
  });
}

// What a logged-out visitor is offered, from the PUBLIC availability the
// details page already has ("right now through the next hour"). `state` is
// getAvailabilityState(): "available" | "limited" | "full" | "unset".
// Returns { kind, label, note }; label null means no login button.
export function loggedOutAction(state, availableSlots) {
  if (state === "full") {
    return {
      kind: "full",
      label: null,
      note: "This car park is full right now. Spots may free up later, so check back soon.",
    };
  }
  if (state === "limited") {
    const n = Number(availableSlots);
    return {
      kind: "hurry",
      label: "Log in to book quickly",
      note: `Only ${n} ${n === 1 ? "spot" : "spots"} left right now.`,
    };
  }
  return {
    kind: "login",
    label: "Log in to book",
    note: "Log in to check the price for your time.",
  };
}

// The button under each car park's bar on the /parking list.
export function listCta(state) {
  if (state === "full") return { kind: "later", label: "Check a later time" };
  if (state === "limited") return { kind: "hurry", label: "Book quickly" };
  return { kind: "book", label: "Book a slot" };
}
