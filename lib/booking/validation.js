// Input validation for the booking Route Handlers.
//
// Everything here is PURE (no I/O) so it can be tested without a server.
// The rules mirror what the database enforces (booking_drivers_* constraints
// in migration 20260928120000), so a bad value is rejected with a friendly,
// field-specific message BEFORE any RPC is called.
//
// Each validator returns { ok: true, value } or
//                        { ok: false, field, message }.

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ISO 8601 with a REQUIRED explicit offset (Z or +hh:mm). A timestamp with no
// offset would be read in the server's timezone, which is ambiguous.
// Fractional seconds: at most 3 digits (milliseconds). JavaScript Date keeps
// only milliseconds, so finer precision would be silently truncated; it is
// rejected instead.
const ISO_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;
// Same shape but with 4+ fractional digits, to give a precise error message.
const ISO_TOO_PRECISE_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{4,}(?:Z|[+-]\d{2}:\d{2})$/;

const VEHICLE_TYPES = ["2_wheeler", "4_wheeler"];

// Same pattern as booking_drivers_phone_format.
const PHONE_RE = /^\+?[0-9]{7,15}$/;
// Same pattern as booking_drivers_vehicle_number_format (applied after the
// same upper-casing / whitespace normalisation the database performs).
const PLATE_RE = /^[A-Z0-9][A-Z0-9 -]{3,14}$/;

export function isUuid(value) {
  return typeof value === "string" && UUID_RE.test(value);
}

function fail(field, message) {
  return { ok: false, field, message };
}

function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function validateLocationId(value) {
  if (!isUuid(value)) {
    return fail("location_id", "A valid parking location is required");
  }
  return { ok: true, value: value.toLowerCase() };
}

export function validateVehicleType(value) {
  if (!VEHICLE_TYPES.includes(value)) {
    return fail("vehicle_type", "Vehicle type must be 2_wheeler or 4_wheeler");
  }
  return { ok: true, value };
}

// Accepts an ISO 8601 string WITH an offset. Returns the canonical UTC string
// (toISOString) so the database always receives an unambiguous instant.
export function validateTimestamp(value, field) {
  const label = field === "start_time" ? "Start time" : "End time";
  if (typeof value !== "string" || value.length > 40) {
    return fail(field, `${label} is required`);
  }
  if (ISO_TOO_PRECISE_RE.test(value)) {
    return fail(
      field,
      `${label} may have at most 3 fractional-second digits (milliseconds)`
    );
  }
  const m = ISO_RE.exec(value);
  if (!m) {
    return fail(
      field,
      `${label} must be an ISO 8601 date-time with a timezone, e.g. 2026-12-20T10:00:00+05:30`
    );
  }
  const [, y, mo, d, h, mi, s] = m;
  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  // Date.parse silently rolls 30 Feb over to 2 Mar, so check the calendar.
  if (
    year < 2000 ||
    year > 2100 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth(year, month) ||
    Number(h) > 23 ||
    Number(mi) > 59 ||
    (s !== undefined && Number(s) > 59)
  ) {
    return fail(field, `${label} is not a valid date and time`);
  }
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) {
    return fail(field, `${label} is not a valid date and time`);
  }
  return { ok: true, value: new Date(ms).toISOString() };
}

const ZWNJ = "\u200C";
const ZWJ = "\u200D";
const isJoiner = (c) => c === ZWNJ || c === ZWJ;
const isLetterOrMark = (c) => c !== undefined && /^[\p{L}\p{M}]$/u.test(c);

// The five documented LEGACY Malayalam chillu letters are written
// consonant + virama (U+0D4D) + ZWJ: nna, na, ra, la, lla. Unicode now has
// atomic characters for them (U+0D7A-U+0D7E, plain letters), but older text and
// keyboards still produce the legacy sequences, so both are accepted and the
// submitted value is stored exactly as given (never rewritten).
const MALAYALAM_VIRAMA = "\u0D4D";
const LEGACY_CHILLU_CONSONANTS = new Set([
  "\u0D23", // ണ  nna  (atomic: U+0D7A)
  "\u0D28", // ന  na   (atomic: U+0D7B)
  "\u0D30", // ര  ra   (atomic: U+0D7C)
  "\u0D32", // ല  la   (atomic: U+0D7D)
  "\u0D33", // ള  lla  (atomic: U+0D7E)
]);

// Every ZWNJ/ZWJ must be justified, otherwise the name is rejected:
//   * between two letters/marks (e.g. Bengali ra+ZWJ+virama+ya, Hindi
//     ka+virama+ZWNJ+ssa, Persian mi+ZWNJ+khvaham), or
//   * a ZWJ completing a legacy Malayalam chillu (see above), which may end
//     the name, end a word, or be followed by more letters, but never by
//     another joiner.
// Leading, trailing, doubled, space-adjacent or otherwise malformed joiners
// (including a ZWNJ after a chillu, or ZWJ after any other virama at the end)
// are rejected.
function joinersAreValid(name) {
  const cps = [...name];
  for (let i = 0; i < cps.length; i += 1) {
    const c = cps[i];
    if (!isJoiner(c)) continue;
    const prev = cps[i - 1];
    const next = cps[i + 1];
    const between = isLetterOrMark(prev) && isLetterOrMark(next);
    const legacyChillu =
      c === ZWJ &&
      prev === MALAYALAM_VIRAMA &&
      LEGACY_CHILLU_CONSONANTS.has(cps[i - 2]) &&
      !isJoiner(next);
    if (!between && !legacyChillu) return false;
  }
  return true;
}

export function validateDriverName(value) {
  if (typeof value !== "string") {
    return fail("driver_name", "Driver name is required");
  }
  // Trim and collapse runs of whitespace; deterministic, so an identical
  // retry produces an identical stored value (checkout idempotency).
  const name = value.trim().replace(/\s+/g, " ");
  // Postgres char_length counts characters, not UTF-16 units.
  const length = [...name].length;
  if (length < 2 || length > 100) {
    return fail("driver_name", "Driver name must be 2 to 100 characters");
  }
  if (!/\p{L}/u.test(name)) {
    return fail("driver_name", "Driver name contains invalid characters");
  }
  // Reject control, unassigned, private-use and invisible formatting
  // characters (\p{C}: NUL, ESC, DEL, bidi overrides, zero-width space, BOM,
  // word joiner, ...) EXCEPT the two joiners that genuinely appear inside
  // names in Indian and other scripts: ZWNJ (U+200C) and ZWJ (U+200D).
  if (/\p{C}/u.test(name.replace(/[\u200C\u200D]/g, ""))) {
    return fail("driver_name", "Driver name contains invalid characters");
  }
  if (!joinersAreValid(name)) {
    return fail("driver_name", "Driver name contains invalid characters");
  }
  return { ok: true, value: name };
}

export function validateDriverPhone(value) {
  if (typeof value !== "string") {
    return fail("driver_phone", "Driver phone is required");
  }
  // Be friendly about common separators; the database wants digits only with
  // an optional leading +.
  const phone = value.trim().replace(/[\s().-]/g, "");
  if (!PHONE_RE.test(phone)) {
    return fail(
      "driver_phone",
      "Driver phone must be 7 to 15 digits with an optional leading +"
    );
  }
  return { ok: true, value: phone };
}

export function validateVehicleNumber(value) {
  if (typeof value !== "string") {
    return fail("vehicle_number", "Vehicle number is required");
  }
  const plate = value.trim().replace(/\s+/g, " ").toUpperCase();
  if (!PLATE_RE.test(plate)) {
    return fail(
      "vehicle_number",
      "Vehicle number must be 4 to 15 characters: letters, digits, spaces or hyphens"
    );
  }
  return { ok: true, value: plate };
}

export function validateIsForSelf(value) {
  if (typeof value !== "boolean") {
    return fail("is_for_self", "Booking type (myself or someone else) is required");
  }
  return { ok: true, value };
}

function isPlainObject(body) {
  return body !== null && typeof body === "object" && !Array.isArray(body);
}

// Runs validators in order and returns the first failure.
function collect(steps) {
  const out = {};
  for (const [key, result] of steps) {
    if (!result.ok) return result;
    out[key] = result.value;
  }
  return { ok: true, value: out };
}

// Body of POST /api/bookings/quote. Any other field (including a user id) is
// ignored; only these four are ever read.
export function validateQuoteBody(body) {
  if (!isPlainObject(body)) {
    return fail("body", "Request body must be a JSON object");
  }
  return collect([
    ["location_id", validateLocationId(body.location_id)],
    ["vehicle_type", validateVehicleType(body.vehicle_type)],
    ["start_time", validateTimestamp(body.start_time, "start_time")],
    ["end_time", validateTimestamp(body.end_time, "end_time")],
  ]);
}

// Body of POST /api/bookings/checkout. Any user id supplied by the client is
// ignored: the booking user comes only from the verified session.
export function validateCheckoutBody(body) {
  if (!isPlainObject(body)) {
    return fail("body", "Request body must be a JSON object");
  }
  return collect([
    ["location_id", validateLocationId(body.location_id)],
    ["vehicle_type", validateVehicleType(body.vehicle_type)],
    ["start_time", validateTimestamp(body.start_time, "start_time")],
    ["end_time", validateTimestamp(body.end_time, "end_time")],
    ["is_for_self", validateIsForSelf(body.is_for_self)],
    ["driver_name", validateDriverName(body.driver_name)],
    ["driver_phone", validateDriverPhone(body.driver_phone)],
    ["vehicle_number", validateVehicleNumber(body.vehicle_number)],
  ]);
}
