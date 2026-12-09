import test from "node:test";
import assert from "node:assert/strict";
import {
  validateCheckoutBody,
  validateDriverName,
  validateDriverPhone,
  validateQuoteBody,
  validateTimestamp,
  validateVehicleNumber,
} from "../../lib/booking/validation.js";
import { LOC, validCheckout, validQuote } from "./helpers.mjs";

test("driver name: length 2..100 counted in characters, trimmed and collapsed", () => {
  assert.equal(validateDriverName("  Asha   Rao ").value, "Asha Rao");
  assert.equal(validateDriverName("Jo").ok, true);
  assert.equal(validateDriverName("J").ok, false);
  assert.equal(validateDriverName("  A  ").ok, false);
  assert.equal(validateDriverName("a".repeat(100)).ok, true);
  assert.equal(validateDriverName("a".repeat(101)).ok, false);
  // 100 astral characters = 200 UTF-16 units but 100 characters for Postgres.
  assert.equal(validateDriverName("𠮷".repeat(100)).ok, true);
  assert.equal(validateDriverName("𠮷".repeat(101)).ok, false);
  assert.equal(validateDriverName("Zoë Müller-Åström").ok, true);
  assert.equal(validateDriverName("12345").ok, false); // needs a letter
  assert.equal(validateDriverName("Asha\u0000Rao").ok, false); // control char
  assert.equal(validateDriverName(42).ok, false);
  assert.equal(validateDriverName(undefined).ok, false);
});

test("driver phone: separators stripped, database format enforced", () => {
  assert.equal(validateDriverPhone("+91 98123-45678").value, "+919812345678");
  assert.equal(validateDriverPhone("(022) 2345 6789").value, "02223456789");
  assert.equal(validateDriverPhone("9812345678").ok, true);
  assert.equal(validateDriverPhone("123456").ok, false); // 6 digits
  assert.equal(validateDriverPhone("1234567890123456").ok, false); // 16 digits
  assert.equal(validateDriverPhone("+1234567").ok, true);
  assert.equal(validateDriverPhone("98123abc45").ok, false);
  assert.equal(validateDriverPhone("++919812345678").ok, false);
  assert.equal(validateDriverPhone("").ok, false);
  assert.equal(validateDriverPhone(9812345678).ok, false);
});

test("vehicle number: upper-cased, spaces collapsed, database format enforced", () => {
  assert.equal(validateVehicleNumber(" mh 12  ab 1234 ").value, "MH 12 AB 1234");
  assert.equal(validateVehicleNumber("MH12AB1234").value, "MH12AB1234");
  assert.equal(validateVehicleNumber("AB-12").ok, true); // 5 chars
  assert.equal(validateVehicleNumber("AB1").ok, false); // 3 chars
  assert.equal(validateVehicleNumber("A".repeat(15)).ok, true);
  assert.equal(validateVehicleNumber("A".repeat(16)).ok, false);
  assert.equal(validateVehicleNumber("-MH12AB").ok, false); // must start alnum
  assert.equal(validateVehicleNumber("MH12 AB!34").ok, false);
  assert.equal(validateVehicleNumber("").ok, false);
  assert.equal(validateVehicleNumber(null).ok, false);
});

test("timestamps: explicit offset required, calendar checked, normalised to UTC", () => {
  assert.equal(
    validateTimestamp("2026-12-20T10:00:00+05:30", "start_time").value,
    "2026-12-20T04:30:00.000Z"
  );
  assert.equal(validateTimestamp("2026-12-20T10:00Z", "start_time").ok, true);
  assert.equal(validateTimestamp("2026-12-20T10:00:00.123Z", "end_time").ok, true);
  for (const bad of [
    "2026-12-20T10:00:00", // no offset
    "2026-12-20", // date only
    "2026-02-30T10:00:00Z", // not a real day
    "2026-13-01T10:00:00Z",
    "2026-12-20T24:00:00Z",
    "2026-12-20T10:60:00Z",
    "1999-12-20T10:00:00Z", // out of sane range
    "2101-01-01T10:00:00Z",
    "tomorrow",
    "",
    " 2026-12-20T10:00:00Z",
  ]) {
    assert.equal(validateTimestamp(bad, "start_time").ok, false, bad);
  }
  assert.equal(validateTimestamp(1766200000000, "start_time").ok, false);
  assert.equal(validateTimestamp(null, "end_time").ok, false);
  assert.equal(validateTimestamp("2024-02-29T10:00:00Z", "start_time").ok, true); // leap day
  assert.equal(validateTimestamp("2026-02-29T10:00:00Z", "start_time").ok, false);
});

test("quote body: reads only the four allowed fields, ignores user ids", () => {
  const r = validateQuoteBody({ ...validQuote(), user_id: "attacker", booked_by: "x" });
  assert.equal(r.ok, true);
  assert.deepEqual(Object.keys(r.value).sort(), [
    "end_time", "location_id", "start_time", "vehicle_type",
  ]);
});

test("checkout body: reports the first failing field", () => {
  assert.equal(validateCheckoutBody(validCheckout()).ok, true);
  const cases = [
    [{ location_id: "nope" }, "location_id"],
    [{ vehicle_type: "truck" }, "vehicle_type"],
    [{ start_time: "x" }, "start_time"],
    [{ end_time: undefined }, "end_time"],
    [{ is_for_self: "yes" }, "is_for_self"],
    [{ driver_name: "A" }, "driver_name"],
    [{ driver_phone: "12" }, "driver_phone"],
    [{ vehicle_number: "!" }, "vehicle_number"],
  ];
  for (const [patch, field] of cases) {
    const r = validateCheckoutBody({ ...validCheckout(), ...patch });
    assert.equal(r.ok, false);
    assert.equal(r.field, field);
  }
  assert.equal(validateCheckoutBody(null).ok, false);
  assert.equal(validateCheckoutBody([]).ok, false);
  assert.equal(validateCheckoutBody("str").ok, false);
  assert.equal(validateCheckoutBody({ ...validCheckout(), location_id: LOC.toUpperCase() }).value.location_id, LOC);
});

// ---------------- driver name: joiners and control characters ---------------
test("driver name: legitimate ZWJ / ZWNJ inside names are accepted and preserved", () => {
  const names = {
    "Bengali (ZWJ)": "র\u200D্যাম", // র\u200D্যাম
    "Hindi (ZWNJ)": "क्\u200Cष", // क्\u200Cष
    "Hindi (ZWJ)": "क्\u200Dष",
    "Persian (ZWNJ)": "می\u200Cخواهم",
    "Sinhala (ZWJ)": "ශ්\u200Dරී",
    "Latin + ZWNJ between letters": "Ab\u200Ccd",
  };
  for (const [label, name] of Object.entries(names)) {
    const r = validateDriverName(name);
    assert.equal(r.ok, true, label);
    assert.equal(r.value, name, `${label}: value must be preserved byte-for-byte`);
  }
  // Joiners count as characters (Postgres char_length counts them too).
  const withJoiner = "ab\u200Ccd"; // 5 characters
  assert.equal(validateDriverName(withJoiner).value.length, 5);
});

test("driver name: joiners are accepted only between letters/marks", () => {
  for (const bad of [
    "\u200DAsha", // leading
    "Asha\u200D", // trailing
    "Asha\u200C\u200CRao", // doubled
    "Asha \u200CRao", // after a space
    "Asha\u200C Rao", // before a space
    "\u200C\u200D", // only joiners (also no letter)
  ]) {
    assert.equal(validateDriverName(bad).ok, false, JSON.stringify(bad));
  }
});

test("driver name: unsafe control / invisible / formatting characters are still rejected", () => {
  const unsafe = {
    NUL: "\u0000", BEL: "\u0007", ESC: "\u001B", DEL: "\u007F",
    "C1 NEL": "\u0085", "zero-width space": "\u200B", LRM: "\u200E", RLM: "\u200F",
    "RTL override": "\u202E", "bidi isolate": "\u2066", "word joiner": "\u2060",
    "soft hyphen": "\u00AD", "private use": "\uE000",
    "lone surrogate": "\uD800", "unassigned": "\u0378",
  };
  for (const [label, ch] of Object.entries(unsafe)) {
    assert.equal(validateDriverName(`Asha${ch}Rao`).ok, false, label);
    // Still rejected when a legitimate joiner is also present.
    assert.equal(validateDriverName(`As\u200Cha${ch}Rao`).ok, false, `${label} + joiner`);
  }
  // Tabs/newlines are whitespace and are collapsed to a single space (unchanged behaviour).
  assert.equal(validateDriverName("Asha\t\nRao").value, "Asha Rao");
  // JavaScript treats U+FEFF (BOM) as whitespace, so it is normalised to a plain
  // space and never reaches the database as an invisible character.
  assert.equal(validateDriverName("Asha\uFEFFRao").value, "Asha Rao");
});

// ---------------------------- timestamp precision ---------------------------
test("timestamps: at most 3 fractional digits; finer precision is rejected, never truncated", () => {
  // Accepted: 0-3 fractional digits, preserved exactly.
  assert.equal(validateTimestamp("2026-12-20T10:00:00Z", "start_time").value, "2026-12-20T10:00:00.000Z");
  assert.equal(validateTimestamp("2026-12-20T10:00:00.1Z", "start_time").value, "2026-12-20T10:00:00.100Z");
  assert.equal(validateTimestamp("2026-12-20T10:00:00.12Z", "start_time").value, "2026-12-20T10:00:00.120Z");
  assert.equal(validateTimestamp("2026-12-20T10:00:00.123Z", "start_time").value, "2026-12-20T10:00:00.123Z");
  assert.equal(validateTimestamp("2026-12-20T10:00:00.999+05:30", "end_time").value, "2026-12-20T04:30:00.999Z");
  // Rejected: 4, 5, 6 and more digits, with Z or an offset.
  for (const bad of [
    "2026-12-20T10:00:00.1234Z",
    "2026-12-20T10:00:00.12345Z",
    "2026-12-20T10:00:00.123456Z",
    "2026-12-20T10:00:00.1239999Z",
    "2026-12-20T10:00:00.123456+05:30",
    "2026-12-20T10:00:00.0000Z", // would truncate to .000 silently
  ]) {
    for (const field of ["start_time", "end_time"]) {
      const r = validateTimestamp(bad, field);
      assert.equal(r.ok, false, bad);
      assert.equal(r.field, field);
      assert.match(r.message, /at most 3 fractional-second digits/);
    }
  }
});

test("timestamps: every accepted value round-trips exactly (no silent truncation)", () => {
  for (const ms of ["", ".5", ".05", ".005", ".500", ".123", ".999", ".001"]) {
    for (const zone of ["Z", "+05:30", "-08:00"]) {
      const input = `2026-12-20T10:00:00${ms}${zone}`;
      const r = validateTimestamp(input, "start_time");
      assert.equal(r.ok, true, input);
      // The normalised UTC instant is the SAME instant as the input.
      assert.equal(Date.parse(r.value), Date.parse(input), input);
      // And it re-parses to itself.
      assert.equal(new Date(r.value).toISOString(), r.value, input);
    }
  }
});

// ------------------- Malayalam legacy chillu (consonant + virama + ZWJ) -----
const CHILLU = [
  // [name, consonant, atomic chillu]
  ["nna", "\u0D23", "\u0D7A"],
  ["na", "\u0D28", "\u0D7B"],
  ["ra", "\u0D30", "\u0D7C"],
  ["la", "\u0D32", "\u0D7D"],
  ["lla", "\u0D33", "\u0D7E"],
];
const VIRAMA = "\u0D4D";
const ZWJ_ = "\u200D";
const ZWNJ_ = "\u200C";
const A = "\u0D05\u0D35"; // two ordinary Malayalam letters, to build names

test("Malayalam: all five legacy chillu sequences are accepted, in every position, value preserved", () => {
  assert.equal(CHILLU.length, 5);
  for (const [label, c] of CHILLU) {
    const legacy = c + VIRAMA + ZWJ_;
    const positions = {
      "whole name": legacy,
      "at the end of a name": `${A}${legacy}`,
      "end of a word, then a space and another word": `${A}${legacy} ${A}`,
      "mid-word, before a letter": `${A}${legacy}${A}`,
      "at the start of a name, before a letter": `${legacy}${A}`,
    };
    for (const [where, name] of Object.entries(positions)) {
      const r = validateDriverName(name);
      assert.equal(r.ok, true, `${label} ${where}`);
      assert.equal(r.value, name, `${label} ${where}: value must be preserved exactly`);
    }
  }
});

test("Malayalam: the five atomic chillu characters are accepted and kept distinct from the legacy form", () => {
  for (const [label, c, atomic] of CHILLU) {
    const atomicName = `${A}${atomic}`;
    const legacyName = `${A}${c}${VIRAMA}${ZWJ_}`;
    const ra = validateDriverName(atomicName);
    const rl = validateDriverName(legacyName);
    assert.equal(ra.ok, true, `${label} atomic`);
    assert.equal(rl.ok, true, `${label} legacy`);
    assert.equal(ra.value, atomicName); // not rewritten
    assert.equal(rl.value, legacyName); // not rewritten
    assert.notEqual(ra.value, rl.value); // the two encodings stay as submitted
    // Atomic chillu are ordinary letters and need no joiner at all.
    assert.ok(!ra.value.includes(ZWJ_));
  }
});

test("Malayalam: leading, trailing, doubled and malformed joiners around chillu are still rejected", () => {
  const [, na] = CHILLU[1];
  const [, ka] = ["ka", "\u0D15"]; // not a chillu consonant
  const bad = {
    "leading ZWJ before a chillu": `${ZWJ_}${na}${VIRAMA}${ZWJ_}`,
    "leading ZWJ": `${ZWJ_}${A}`,
    "doubled ZWJ after chillu": `${A}${na}${VIRAMA}${ZWJ_}${ZWJ_}`,
    "ZWNJ after chillu at the end": `${A}${na}${VIRAMA}${ZWNJ_}`,
    "ZWNJ then ZWJ after virama": `${A}${na}${VIRAMA}${ZWNJ_}${ZWJ_}`,
    "ZWJ then ZWNJ after chillu": `${A}${na}${VIRAMA}${ZWJ_}${ZWNJ_}`,
    "non-chillu consonant + virama + ZWJ at the end": `${A}${ka}${VIRAMA}${ZWJ_}`,
    "consonant + ZWJ (no virama) at the end": `${A}${na}${ZWJ_}`,
    "virama + ZWJ with no consonant at the end": `${A}${VIRAMA}${ZWJ_}`,
    "Devanagari virama + ZWJ at the end": `${A}\u0915\u094D${ZWJ_}`,
    "chillu consonant + Devanagari virama + ZWJ at the end": `${A}${na}\u094D${ZWJ_}`,
    "ZWJ alone after a space": `${A} ${ZWJ_}`,
    "ZWJ before a space (not after virama)": `${A}${ZWJ_} ${A}`,
    "only a joiner": ZWJ_,
  };
  for (const [label, name] of Object.entries(bad)) {
    assert.equal(validateDriverName(name).ok, false, label);
  }
  // A chillu does not excuse other control characters.
  assert.equal(validateDriverName(`${A}${na}${VIRAMA}${ZWJ_}\u200B`).ok, false);
  assert.equal(validateDriverName(`${A}${na}${VIRAMA}${ZWJ_}\u0000`).ok, false);
});
