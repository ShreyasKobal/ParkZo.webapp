import test from "node:test";
import assert from "node:assert/strict";
import {
  handleCancelCheckout,
  handleCreateCheckout,
  handleGetCheckout,
  handleQuote,
} from "../../lib/booking/handlers.js";
import {
  BOOKING, LOC, OTHER, TOKEN, USER,
  captureErrors, makeDeps, read, req, validCheckout, validQuote,
} from "./helpers.mjs";

// Uniform way to call each endpoint.
const endpoints = {
  quote: (r, d) => handleQuote(r, d),
  checkout: (r, d) => handleCreateCheckout(r, d),
  get: (r, d) => handleGetCheckout(r, { id: BOOKING }, d),
  cancel: (r, d) => handleCancelCheckout(r, { id: BOOKING }, d),
};
const bodies = { quote: validQuote(), checkout: validCheckout(), get: undefined, cancel: undefined };
const methods = { quote: "POST", checkout: "POST", get: "GET", cancel: "POST" };

const okBooking = { id: BOOKING, code: "PZ-2026-000001", status: "pending" };
const okCheckoutRpc = (reused = false) => ({
  data: {
    ok: true, reused, server_now: "2026-12-20T04:00:00Z",
    booking: { ...okBooking, amount: 40, currency: "INR" },
    hold: { id: "h1", expires_at: "2026-12-20T04:05:00Z" },
  },
  error: null,
});

// ------------------------------- authentication -----------------------------
for (const name of Object.keys(endpoints)) {
  test(`auth: ${name} - no Authorization header -> 401, no database call`, async () => {
    const deps = makeDeps();
    const r = await read(await endpoints[name](req(methods[name], bodies[name], { token: null }), deps));
    assert.equal(r.status, 401);
    assert.equal(r.body.error.code, "unauthenticated");
    assert.equal(r.headers.get("cache-control"), "no-store");
    assert.equal(deps.calls.rpc.length, 0);
  });

  test(`auth: ${name} - bad/expired token -> 401, no database call`, async () => {
    const deps = makeDeps();
    const r = await read(await endpoints[name](req(methods[name], bodies[name], { token: "forged" }), deps));
    assert.equal(r.status, 401);
    assert.equal(deps.calls.rpc.length, 0);
    assert.deepEqual(deps.calls.getUser, ["forged"]);
  });

  test(`auth: ${name} - Supabase Auth outage -> retryable 503, not 401`, async () => {
    const deps = makeDeps({ auth: async () => ({ data: null, error: { status: 502, message: "bad gateway" } }) });
    const r = await read(await endpoints[name](req(methods[name], bodies[name]), deps));
    assert.equal(r.status, 503);
    assert.equal(r.body.error.code, "temporarily_unavailable");
    assert.equal(r.body.error.retryable, true);
    assert.equal(deps.calls.rpc.length, 0);
  });

  test(`auth: ${name} - getUser throwing (network) -> retryable 503`, async () => {
    const deps = makeDeps({ auth: async () => { throw new Error("fetch failed"); } });
    const r = await read(await endpoints[name](req(methods[name], bodies[name]), deps));
    assert.equal(r.status, 503);
    assert.equal(deps.calls.rpc.length, 0);
  });

  test(`config: ${name} - missing anon/URL config -> 503 booking_service_not_configured`, async () => {
    const deps = makeDeps({ noAuthConfig: true });
    const r = await read(await endpoints[name](req(methods[name], bodies[name]), deps));
    assert.equal(r.status, 503);
    assert.equal(r.body.error.code, "booking_service_not_configured");
  });

  test(`config: ${name} - missing SUPABASE_SECRET_KEY -> 503, nothing leaked`, async () => {
    const deps = makeDeps({ noRpcConfig: true });
    const r = await read(await endpoints[name](req(methods[name], bodies[name]), deps));
    assert.equal(r.status, 503);
    assert.equal(r.body.error.code, "booking_service_not_configured");
    assert.doesNotMatch(JSON.stringify(r.body), /SUPABASE|secret|key/i);
  });
}

test("auth: malformed Authorization schemes are rejected", async () => {
  for (const header of ["Basic abc", "Bearer", "Bearer a b", "bearer", TOKEN, ""]) {
    const deps = makeDeps();
    const request = new Request("http://localhost/x", { method: "POST", headers: { authorization: header }, body: JSON.stringify(validQuote()) });
    const r = await read(await handleQuote(request, deps));
    assert.equal(r.status, 401, `header: "${header}"`);
    assert.equal(deps.calls.getUser.length, 0);
  }
});

test("auth: the token is verified with getUser(token) and 'bearer' is case-insensitive", async () => {
  const deps = makeDeps({ rpc: async () => okCheckoutRpc() });
  const request = new Request("http://localhost/x", {
    method: "POST", headers: { authorization: `bearer ${TOKEN}` }, body: JSON.stringify(validCheckout()),
  });
  const r = await read(await handleCreateCheckout(request, deps));
  assert.equal(r.status, 201);
  assert.deepEqual(deps.calls.getUser, [TOKEN]);
});

test("auth: a verified user without a valid id is rejected", async () => {
  const deps = makeDeps({ auth: async () => ({ data: { user: { id: "not-a-uuid" } }, error: null }) });
  const r = await read(await handleQuote(req("POST", validQuote()), deps));
  assert.equal(r.status, 401);
});

test("SECURITY: user id comes only from the verified session, never from the request", async () => {
  const deps = makeDeps({ rpc: async () => okCheckoutRpc() });
  const body = { ...validCheckout(), user_id: OTHER, p_user_id: OTHER, booked_by: OTHER, userId: OTHER };
  const request = req("POST", body, {
    headers: { "x-user-id": OTHER, "x-supabase-user": OTHER },
    url: `http://localhost/api/bookings/checkout?user_id=${OTHER}&p_user_id=${OTHER}`,
  });
  const r = await read(await handleCreateCheckout(request, deps));
  assert.equal(r.status, 201);
  assert.equal(deps.calls.rpc.length, 1);
  assert.equal(deps.calls.rpc[0].args.p_user_id, USER);
  assert.ok(!JSON.stringify(deps.calls.rpc[0].args).includes(OTHER));
});

// -------------------------------- invalid input -----------------------------
test("invalid input: every bad checkout field is a 400 with a field name, before any RPC", async () => {
  const bad = [
    ["location_id", { location_id: "x" }],
    ["vehicle_type", { vehicle_type: "bus" }],
    ["start_time", { start_time: "2026-12-20T10:00:00" }],
    ["end_time", { end_time: "2026-02-30T10:00:00Z" }],
    ["is_for_self", { is_for_self: undefined }],
    ["driver_name", { driver_name: "A" }],
    ["driver_name", { driver_name: "x".repeat(101) }],
    ["driver_phone", { driver_phone: "12345" }],
    ["vehicle_number", { vehicle_number: "A" }],
  ];
  for (const [field, patch] of bad) {
    const deps = makeDeps();
    const r = await read(await handleCreateCheckout(req("POST", { ...validCheckout(), ...patch }), deps));
    assert.equal(r.status, 400, field);
    assert.equal(r.body.error.code, "invalid_request");
    assert.equal(r.body.error.field, field);
    assert.equal(deps.calls.rpc.length, 0);
  }
});

test("invalid input: unparseable / non-object / oversized bodies -> 400", async () => {
  for (const body of ["{nope", "[]", "null", "123", '"str"', "", JSON.stringify({ x: "a".repeat(9000) })]) {
    for (const fn of [handleQuote, handleCreateCheckout]) {
      const deps = makeDeps();
      const r = await read(await fn(req("POST", body), deps));
      assert.equal(r.status, 400, body.slice(0, 20));
      assert.equal(r.body.error.code, "invalid_request");
      assert.equal(deps.calls.rpc.length, 0);
    }
  }
});

test("invalid input: over-precise timestamps -> field-specific 400, nothing truncated or sent to the RPC", async () => {
  for (const [field, value] of [
    ["start_time", "2026-12-20T10:00:00.123456+05:30"],
    ["end_time", "2026-12-20T12:00:00.1239Z"],
  ]) {
    for (const [fn, body] of [[handleQuote, validQuote()], [handleCreateCheckout, validCheckout()]]) {
      const deps = makeDeps();
      const r = await read(await fn(req("POST", { ...body, [field]: value }), deps));
      assert.equal(r.status, 400);
      assert.equal(r.body.error.code, "invalid_request");
      assert.equal(r.body.error.field, field);
      assert.match(r.body.error.message, /3 fractional-second digits/);
      assert.equal(deps.calls.rpc.length, 0);
    }
  }
  // Millisecond precision passes through exactly.
  const deps = makeDeps({ rpc: async () => okCheckoutRpc() });
  await handleCreateCheckout(req("POST", { ...validCheckout(), start_time: "2026-12-20T10:00:00.123+05:30", end_time: "2026-12-20T12:00:00.123+05:30" }), deps);
  assert.equal(deps.calls.rpc[0].args.p_start_time, "2026-12-20T04:30:00.123Z");
  assert.equal(deps.calls.rpc[0].args.p_end_time, "2026-12-20T06:30:00.123Z");
});

test("invalid input: legitimate joiners in a driver name reach the RPC unchanged; control characters are a 400", async () => {
  const name = "\u09B0\u200D\u09CD\u09AF\u09BE\u09AE";
  let deps = makeDeps({ rpc: async () => okCheckoutRpc() });
  let r = await read(await handleCreateCheckout(req("POST", { ...validCheckout(), driver_name: name }), deps));
  assert.equal(r.status, 201);
  assert.equal(deps.calls.rpc[0].args.p_driver_name, name);

  for (const bad of ["Asha\u0000Rao", "Asha\u202ERao", "Asha\u200BRao", "\u200DAsha"]) {
    deps = makeDeps();
    r = await read(await handleCreateCheckout(req("POST", { ...validCheckout(), driver_name: bad }), deps));
    assert.equal(r.status, 400);
    assert.equal(r.body.error.field, "driver_name");
    assert.equal(deps.calls.rpc.length, 0);
  }
});

test("invalid input: quote validates location/vehicle/times", async () => {
  for (const patch of [{ location_id: "1" }, { vehicle_type: "x" }, { start_time: "now" }, { end_time: 5 }]) {
    const deps = makeDeps();
    const r = await read(await handleQuote(req("POST", { ...validQuote(), ...patch }), deps));
    assert.equal(r.status, 400);
    assert.equal(deps.calls.rpc.length, 0);
  }
});

test("normalisation: the RPC receives cleaned, canonical values", async () => {
  const deps = makeDeps({ rpc: async () => okCheckoutRpc() });
  await handleCreateCheckout(req("POST", {
    ...validCheckout(),
    location_id: LOC.toUpperCase(),
    driver_name: "  Asha   Rao ",
    driver_phone: "+91 98123-45678",
    vehicle_number: " mh 12  ab 1234 ",
    start_time: "2026-12-20T10:00:00+05:30",
    end_time: "2026-12-20T12:00:00+05:30",
  }), deps);
  assert.deepEqual(deps.calls.rpc[0], {
    fn: "create_checkout",
    args: {
      p_user_id: USER, p_location_id: LOC, p_vehicle_type: "2_wheeler",
      p_start_time: "2026-12-20T04:30:00.000Z", p_end_time: "2026-12-20T06:30:00.000Z",
      p_is_for_self: true, p_driver_name: "Asha Rao",
      p_driver_phone: "+919812345678", p_vehicle_number: "MH 12 AB 1234",
    },
  });
});

// ----------------------------------- quote ----------------------------------
test("quote: success maps to 200 and calls quote_booking once", async () => {
  const deps = makeDeps({ rpc: async () => ({ data: {
    valid: true, available: true, available_slots: 3, code: null, message: null,
    duration_minutes: 120, billable_blocks: 4, rate_per_hour: 20, amount: 40,
    currency: "INR", location_name: "Metro Lot",
  }, error: null }) });
  const r = await read(await handleQuote(req("POST", validQuote()), deps));
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.quote.amount, 40);
  assert.equal(r.body.quote.available, true);
  assert.equal(deps.calls.rpc.length, 1);
  assert.equal(deps.calls.rpc[0].fn, "quote_booking");
  assert.deepEqual(Object.keys(deps.calls.rpc[0].args).sort(),
    ["p_end_time", "p_location_id", "p_start_time", "p_vehicle_type"]);
});

test("quote: valid request but no free slot is 200 with available:false (not an error)", async () => {
  const deps = makeDeps({ rpc: async () => ({ data: {
    valid: true, available: false, available_slots: 0, code: "no_slots_available",
    message: "No slots available for the selected time", duration_minutes: 60,
    billable_blocks: 2, rate_per_hour: 20, amount: 20, currency: "INR", location_name: "L",
  }, error: null }) });
  const r = await read(await handleQuote(req("POST", validQuote()), deps));
  assert.equal(r.status, 200);
  assert.equal(r.body.quote.available, false);
  assert.equal(r.body.quote.code, "no_slots_available");
});

test("quote: broken booking rules -> 422 with the stable code", async () => {
  for (const code of ["invalid_window", "min_duration", "max_duration", "too_far_ahead", "in_past", "outside_hours"]) {
    const deps = makeDeps({ rpc: async () => ({ data: { valid: false, code, message: `msg ${code}` }, error: null }) });
    const r = await read(await handleQuote(req("POST", validQuote()), deps));
    assert.equal(r.status, 422, code);
    assert.deepEqual(r.body, { ok: false, error: { code, message: `msg ${code}` } });
  }
  const deps = makeDeps({ rpc: async () => ({ data: { valid: false, code: "location_unavailable", message: "closed" }, error: null }) });
  assert.equal((await handleQuote(req("POST", validQuote()), deps)).status, 404);
});

// ---------------------------------- checkout --------------------------------
test("checkout: a new checkout is 201 and keeps the 5-minute hold the RPC created", async () => {
  const deps = makeDeps({ rpc: async () => okCheckoutRpc(false) });
  const r = await read(await handleCreateCheckout(req("POST", validCheckout()), deps));
  assert.equal(r.status, 201);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.reused, false);
  assert.equal(r.body.booking.id, BOOKING);
  assert.equal(r.body.hold.expires_at, "2026-12-20T04:05:00Z"); // passed through untouched
  assert.equal(r.body.server_now, "2026-12-20T04:00:00Z");
  assert.equal(deps.calls.rpc.length, 1); // exactly one RPC = one transaction
  assert.equal(deps.calls.rpc[0].fn, "create_checkout");
});

test("checkout: identical retry is idempotent -> 200 reused:true, one RPC per request", async () => {
  const deps = makeDeps({ rpc: async () => okCheckoutRpc(true) });
  const a = await read(await handleCreateCheckout(req("POST", validCheckout()), deps));
  const b = await read(await handleCreateCheckout(req("POST", validCheckout()), deps));
  assert.equal(a.status, 200);
  assert.equal(a.body.reused, true);
  assert.deepEqual(a.body.hold, b.body.hold); // hold not extended or replaced
  assert.equal(deps.calls.rpc.length, 2);
  assert.deepEqual(deps.calls.rpc[0].args, deps.calls.rpc[1].args); // same arguments
});

test("checkout: business conflicts -> explicit 409s", async () => {
  let deps = makeDeps({ rpc: async () => ({ data: {
    ok: false, code: "checkout_in_progress", message: "You already have a checkout in progress",
    booking_id: BOOKING, hold_expires_at: "2026-12-20T04:05:00Z",
  }, error: null }) });
  let r = await read(await handleCreateCheckout(req("POST", validCheckout()), deps));
  assert.equal(r.status, 409);
  assert.equal(r.body.error.code, "checkout_in_progress");
  assert.equal(r.body.error.booking_id, BOOKING);
  assert.equal(r.body.error.hold_expires_at, "2026-12-20T04:05:00Z");

  deps = makeDeps({ rpc: async () => ({ data: { ok: false, code: "no_slots_available", message: "No slots available for the selected time" }, error: null }) });
  r = await read(await handleCreateCheckout(req("POST", validCheckout()), deps));
  assert.equal(r.status, 409);
  assert.equal(r.body.error.code, "no_slots_available");
});

test("checkout: broken rules -> 422; unavailable location -> 404; RPC-side invalid_request -> 400 with field", async () => {
  const run = async (data) => read(await handleCreateCheckout(req("POST", validCheckout()),
    makeDeps({ rpc: async () => ({ data, error: null }) })));
  assert.equal((await run({ ok: false, code: "in_past", message: "m" })).status, 422);
  assert.equal((await run({ ok: false, code: "outside_hours", message: "m" })).status, 422);
  assert.equal((await run({ ok: false, code: "location_unavailable", message: "m" })).status, 404);
  const r = await run({ ok: false, code: "invalid_request", field: "driver_phone", message: "bad phone" });
  assert.equal(r.status, 400);
  assert.equal(r.body.error.field, "driver_phone");
});

test("checkout: lost slot race (23P01) and trigger refusal -> 409 slot_unavailable", async () => {
  for (const error of [
    { code: "23P01", message: 'conflicting key value violates exclusion constraint "bookings_no_overlap"' },
    { code: "P0001", message: "Slot no longer available" },
  ]) {
    const deps = makeDeps({ rpc: async () => ({ data: null, error }) });
    const r = await read(await handleCreateCheckout(req("POST", validCheckout()), deps));
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, "slot_unavailable");
    assert.doesNotMatch(JSON.stringify(r.body), /exclusion|constraint|bookings_no_overlap/);
  }
});

test("checkout: uniqueness conflict (23505) -> 409 checkout_in_progress, no raw detail", async (t) => {
  captureErrors(t);
  const deps = makeDeps({ rpc: async () => ({ data: null, error: {
    code: "23505", message: 'duplicate key value violates unique constraint "slot_holds_one_active_per_user"',
    details: `Key (user_id)=(${USER}) already exists.`,
  } }) });
  const r = await read(await handleCreateCheckout(req("POST", validCheckout()), deps));
  assert.equal(r.status, 409);
  assert.equal(r.body.error.code, "checkout_in_progress");
  assert.doesNotMatch(JSON.stringify(r.body), /duplicate|unique|Key \(|slot_holds/);
});

test("retryable lock errors (55P03, 40P01, 40001) -> 503 retryable with Retry-After, on every RPC endpoint", async () => {
  for (const code of ["55P03", "40P01", "40001"]) {
    for (const name of Object.keys(endpoints)) {
      const deps = makeDeps({ rpc: async () => ({ data: null, error: { code, message: "canceling statement due to lock timeout" } }) });
      const r = await read(await endpoints[name](req(methods[name], bodies[name]), deps));
      assert.equal(r.status, 503, `${name} ${code}`);
      assert.equal(r.body.error.code, "temporarily_unavailable");
      assert.equal(r.body.error.retryable, true);
      assert.equal(r.headers.get("retry-after"), "2");
      assert.doesNotMatch(JSON.stringify(r.body), /lock timeout|canceling/);
    }
  }
});

test("a CHECK-constraint error the validators missed (23514) -> friendly 400", async () => {
  const deps = makeDeps({ rpc: async () => ({ data: null, error: { code: "23514", message: 'violates check constraint "booking_drivers_name_len"' } }) });
  const r = await read(await handleCreateCheckout(req("POST", validCheckout()), deps));
  assert.equal(r.status, 400);
  assert.equal(r.body.error.code, "invalid_request");
  assert.doesNotMatch(JSON.stringify(r.body), /booking_drivers|constraint/);
});

test("network failure calling the RPC -> retryable 503", async (t) => {
  captureErrors(t);
  const deps = makeDeps({ rpc: async () => { throw new TypeError("fetch failed"); } });
  const r = await read(await handleCreateCheckout(req("POST", validCheckout()), deps));
  assert.equal(r.status, 503);
  assert.equal(r.body.error.retryable, true);
});

test("unexpected database errors -> generic 500; nothing raw is returned; token never logged", async (t) => {
  const logged = captureErrors(t);
  const secretish = 'relation "public.bookings" permission denied for function create_checkout stack at Object.<anonymous> (/var/task/x.js:1:1)';
  for (const error of [
    { code: "42501", message: secretish },
    { code: "PGRST202", message: "Could not find the function public.create_checkout in the schema cache" },
    { code: "XX000", message: secretish },
    { message: secretish },
  ]) {
    const deps = makeDeps({ rpc: async () => ({ data: null, error }) });
    const r = await read(await handleCreateCheckout(req("POST", validCheckout()), deps));
    assert.equal(r.status, 500);
    assert.deepEqual(r.body, { ok: false, error: { code: "internal_error", message: "Something went wrong. Please try again." } });
  }
  assert.ok(logged.length >= 4); // logged server-side
  assert.ok(!logged.join("\n").includes(TOKEN));
});

test("malformed RPC payloads are a generic 500", async (t) => {
  captureErrors(t);
  for (const data of [null, "str", [], { ok: true }.toString()]) {
    const deps = makeDeps({ rpc: async () => ({ data, error: null }) });
    assert.equal((await handleCreateCheckout(req("POST", validCheckout()), deps)).status, 500);
  }
  const deps = makeDeps({ rpc: async () => ({ data: { ok: false, code: "surprise_code", message: "raw" }, error: null }) });
  const r = await read(await handleCreateCheckout(req("POST", validCheckout()), deps));
  assert.equal(r.status, 500);
  assert.equal(r.body.error.code, "internal_error");
});

// ---------------------------------- get checkout ----------------------------
test("get: owner sees the checkout; RPC called with the verified user id", async () => {
  const deps = makeDeps({ rpc: async () => ({ data: {
    ok: true, server_now: "t", effective_status: "pending", seconds_remaining: 200,
    booking: okBooking, hold: { id: "h", status: "active", expires_at: "e" },
    driver: { name: "Asha Rao", phone: "+919812345678", vehicle_number: "MH12AB1234" },
  }, error: null }) });
  const r = await read(await handleGetCheckout(req("GET"), { id: BOOKING.toUpperCase() }, deps));
  assert.equal(r.status, 200);
  assert.equal(r.body.checkout.effective_status, "pending");
  assert.equal(r.body.checkout.seconds_remaining, 200);
  assert.deepEqual(deps.calls.rpc, [{ fn: "get_checkout", args: { p_booking_id: BOOKING, p_user_id: USER } }]);
});

test("get: another user's booking -> 404 not_found (never 403, never data)", async () => {
  const deps = makeDeps({ rpc: async () => ({ data: { ok: false, code: "not_found", message: "Booking not found" }, error: null }) });
  const r = await read(await handleGetCheckout(req("GET"), { id: BOOKING }, deps));
  assert.equal(r.status, 404);
  assert.deepEqual(r.body, { ok: false, error: { code: "not_found", message: "Booking not found" } });
  assert.equal(deps.calls.rpc[0].args.p_user_id, USER);
});

test("get/cancel: malformed id -> 404 without any RPC", async () => {
  for (const id of ["abc", "", undefined, "1234", "../../etc", "44444444-4444-4444-8444-44444444444"]) {
    let deps = makeDeps();
    let r = await read(await handleGetCheckout(req("GET"), { id }, deps));
    assert.equal(r.status, 404);
    assert.equal(deps.calls.rpc.length, 0);
    deps = makeDeps();
    r = await read(await handleCancelCheckout(req("POST"), { id }, deps));
    assert.equal(r.status, 404);
    assert.equal(deps.calls.rpc.length, 0);
  }
});

// ------------------------------------ cancel --------------------------------
test("cancel: all three successful outcomes are 200 and passed through", async () => {
  for (const outcome of ["cancelled", "already_cancelled", "expired"]) {
    const deps = makeDeps({ rpc: async () => ({ data: { ok: true, outcome, booking: { ...okBooking, status: outcome === "cancelled" || outcome === "already_cancelled" ? "cancelled" : "expired" } }, error: null }) });
    const r = await read(await handleCancelCheckout(req("POST"), { id: BOOKING }, deps));
    assert.equal(r.status, 200);
    assert.equal(r.body.outcome, outcome);
    assert.deepEqual(deps.calls.rpc, [{ fn: "cancel_checkout", args: { p_booking_id: BOOKING, p_user_id: USER } }]);
  }
});

test("cancel: an expired hold is reported as expired, never cancelled", async () => {
  const deps = makeDeps({ rpc: async () => ({ data: { ok: true, outcome: "expired", booking: { ...okBooking, status: "expired" } }, error: null }) });
  const r = await read(await handleCancelCheckout(req("POST"), { id: BOOKING }, deps));
  assert.equal(r.body.outcome, "expired");
  assert.equal(r.body.booking.status, "expired");
});

test("cancel: unauthorized access (someone else's booking) -> 404; confirmed booking -> 409", async () => {
  let deps = makeDeps({ rpc: async () => ({ data: { ok: false, code: "not_found", message: "Booking not found" }, error: null }) });
  let r = await read(await handleCancelCheckout(req("POST"), { id: BOOKING }, deps));
  assert.equal(r.status, 404);
  assert.equal(deps.calls.rpc[0].args.p_user_id, USER);

  deps = makeDeps({ rpc: async () => ({ data: { ok: false, code: "not_cancellable", message: "This booking can no longer be cancelled here", status: "confirmed" }, error: null }) });
  r = await read(await handleCancelCheckout(req("POST"), { id: BOOKING }, deps));
  assert.equal(r.status, 409);
  assert.equal(r.body.error.code, "not_cancellable");
  assert.equal(r.body.error.booking_status, "confirmed");
});

test("cancel: ignores any request body / user id", async () => {
  const deps = makeDeps({ rpc: async () => ({ data: { ok: true, outcome: "cancelled", booking: okBooking }, error: null }) });
  await handleCancelCheckout(req("POST", { user_id: OTHER, booked_by: OTHER }), { id: BOOKING }, deps);
  assert.equal(deps.calls.rpc[0].args.p_user_id, USER);
});

// -------------------------------- response hygiene --------------------------
test("every error response is JSON, no-store, and has the stable shape", async (t) => {
  captureErrors(t);
  const samples = [
    await handleQuote(req("POST", validQuote(), { token: null }), makeDeps()),
    await handleQuote(req("POST", "{"), makeDeps()),
    await handleCreateCheckout(req("POST", validCheckout()), makeDeps({ rpc: async () => ({ data: null, error: { code: "XX000", message: "boom" } }) })),
    await handleGetCheckout(req("GET"), { id: "x" }, makeDeps()),
  ];
  for (const res of samples) {
    assert.match(res.headers.get("content-type"), /application\/json/);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.equal(typeof body.error.code, "string");
    assert.equal(typeof body.error.message, "string");
    assert.ok(!("stack" in body.error));
  }
});

// ============ correction 1: only the known unique index is "in progress" ====
test("23505 on slot_holds_one_active_per_user -> 409 checkout_in_progress; nothing raw exposed", async (t) => {
  captureErrors(t);
  const deps = makeDeps({ rpc: async () => ({ data: null, error: {
    code: "23505",
    message: 'duplicate key value violates unique constraint "slot_holds_one_active_per_user"',
    details: `Key (user_id)=(${USER}) already exists.`, hint: null,
  } }) });
  const r = await read(await handleCreateCheckout(req("POST", validCheckout()), deps));
  assert.equal(r.status, 409);
  assert.deepEqual(r.body, { ok: false, error: { code: "checkout_in_progress", message: "You already have a checkout in progress" } });
  assert.doesNotMatch(JSON.stringify(r.body), /slot_holds|duplicate|unique|Key \(|user_id/);
});

test("23505 on ANY other constraint -> generic 500 internal_error, constraint name never exposed", async (t) => {
  const logged = captureErrors(t);
  const others = [
    'duplicate key value violates unique constraint "bookings_booking_code_key"',
    'duplicate key value violates unique constraint "booking_drivers_booking_id_key"',
    'duplicate key value violates unique constraint "slot_holds_one_active_per_user_x"', // look-alike name
    'duplicate key value violates unique constraint "SLOT_HOLDS_ONE_ACTIVE_PER_USER"',
    "duplicate key value violates unique constraint",         // no name at all
    'something else mentioning "slot_holds_one_active_per_user" in passing',
    "",
  ];
  for (const message of others) {
    const deps = makeDeps({ rpc: async () => ({ data: null, error: { code: "23505", message, details: `Key (x)=(${USER}) already exists.` } }) });
    const r = await read(await handleCreateCheckout(req("POST", validCheckout()), deps));
    assert.equal(r.status, 500, message);
    assert.deepEqual(r.body, { ok: false, error: { code: "internal_error", message: "Something went wrong. Please try again." } });
    const text = JSON.stringify(r.body);
    assert.doesNotMatch(text, /bookings_booking_code_key|booking_drivers|slot_holds|duplicate|unique|Key \(/i);
  }
  assert.ok(logged.length >= others.length); // logged on the server only
});

test("23505 behaviour is the same on every RPC endpoint", async (t) => {
  captureErrors(t);
  for (const name of Object.keys(endpoints)) {
    const deps = makeDeps({ rpc: async () => ({ data: null, error: { code: "23505", message: 'duplicate key value violates unique constraint "some_other_key"' } }) });
    const r = await read(await endpoints[name](req(methods[name], bodies[name]), deps));
    assert.equal(r.status, 500, name);
    assert.equal(r.body.error.code, "internal_error");
  }
});

// ============ correction 2: Supabase Auth error classification ==============
const authErr = (e) => makeDeps({ auth: async () => ({ data: { user: null }, error: e }) });

test("auth: invalid / expired credentials are 401 (never retryable)", async () => {
  for (const e of [
    { status: 401, message: "invalid JWT", code: "bad_jwt", name: "AuthApiError" },
    { status: 403, message: "session_not_found", code: "session_not_found", name: "AuthApiError" },
    { status: 403, message: "user_not_found", code: "user_not_found" },
    { status: 400, message: "Auth session missing!", name: "AuthSessionMissingError" },
    { status: 401, message: "token is expired", code: "bad_jwt" },
    { status: 422, message: "some other client error" },
    { status: 404, message: "not found" },
  ]) {
    const deps = authErr(e);
    const r = await read(await handleQuote(req("POST", validQuote()), deps));
    assert.equal(r.status, 401, JSON.stringify(e));
    assert.equal(r.body.error.code, "unauthenticated");
    assert.equal(r.body.error.retryable, undefined);
    assert.equal(deps.calls.rpc.length, 0);
  }
});

test("auth: a 429 rate limit is NEVER reported as an invalid token (retryable 503 on every endpoint)", async () => {
  for (const e of [
    { status: 429, message: "Too many requests", name: "AuthApiError" },
    { status: 429, message: "rate limit", code: "over_request_rate_limit", name: "AuthApiError" },
    { status: 429, message: "x" },
    { status: 400, message: "rate limit", code: "over_request_rate_limit" }, // code wins over status
  ]) {
    for (const name of Object.keys(endpoints)) {
      const deps = authErr(e);
      const r = await read(await endpoints[name](req(methods[name], bodies[name]), deps));
      assert.notEqual(r.status, 401, `${name} ${JSON.stringify(e)}`);
      assert.equal(r.status, 503);
      assert.equal(r.body.error.code, "temporarily_unavailable");
      assert.equal(r.body.error.retryable, true);
      assert.equal(r.headers.get("retry-after"), "2");
      assert.notEqual(r.body.error.code, "unauthenticated");
      assert.equal(deps.calls.rpc.length, 0);
    }
  }
});

test("auth: request timeouts, 5xx and network failures are retryable 503, not 401", async () => {
  for (const e of [
    { status: 408, message: "Request Timeout" },
    { status: 504, message: "Gateway Timeout" },
    { status: 500, message: "Internal" },
    { status: 502, message: "Bad Gateway" },
    { status: 503, message: "Service Unavailable" },
    { status: 0, message: "fetch failed", name: "AuthRetryableFetchError" },
    { message: "network down", name: "AuthRetryableFetchError" }, // no status at all
    { status: undefined, message: "???", name: "AuthUnknownError" },
    { status: 400, message: "timed out", code: "request_timeout" },
    { status: 400, message: "boom", code: "unexpected_failure" },
    { status: "weird", message: "non-numeric status" },
  ]) {
    const deps = authErr(e);
    const r = await read(await handleCreateCheckout(req("POST", validCheckout()), deps));
    assert.equal(r.status, 503, JSON.stringify(e));
    assert.equal(r.body.error.code, "temporarily_unavailable");
    assert.equal(r.body.error.retryable, true);
    assert.equal(deps.calls.rpc.length, 0);
  }
});

test("classifyAuthError: table of outcomes", async () => {
  const { classifyAuthError } = await import("../../lib/booking/auth.js");
  assert.equal(classifyAuthError({ status: 429 }), "auth_unavailable");
  assert.equal(classifyAuthError({ status: 401 }), "unauthenticated");
  assert.equal(classifyAuthError({ status: 403 }), "unauthenticated");
  assert.equal(classifyAuthError({ status: 408 }), "auth_unavailable");
  assert.equal(classifyAuthError({ status: 500 }), "auth_unavailable");
  assert.equal(classifyAuthError({}), "auth_unavailable");
  assert.equal(classifyAuthError(null), "auth_unavailable");
  assert.equal(classifyAuthError({ status: 429, code: "bad_jwt" }), "auth_unavailable");
});

// ============ correction 3: request body limit in real UTF-8 bytes ==========
const LIMIT = 8 * 1024;
const enc = new TextEncoder();

// A valid checkout body padded with an ignored field to exactly `bytes` bytes.
function paddedBody(bytes, filler = "a") {
  const base = { ...validCheckout(), pad: "" };
  const fixed = enc.encode(JSON.stringify(base)).length;
  const fillerBytes = enc.encode(filler).length;
  const pad = bytes - fixed;
  // Multibyte filler first, then plain ASCII to land on the exact byte count.
  base.pad = filler.repeat(Math.floor(pad / fillerBytes)) + "a".repeat(pad % fillerBytes);
  const text = JSON.stringify(base);
  assert.equal(enc.encode(text).length, bytes);
  return text;
}

function streamRequest(chunks, { headers = {} } = {}) {
  const stats = { pulled: 0, cancelled: false, chunksRead: 0 };
  let i = 0;
  const stream = new ReadableStream({
    pull(controller) {
      const chunk = chunks(i++);
      if (chunk === null) { controller.close(); return; }
      stats.pulled += chunk.length; stats.chunksRead += 1;
      controller.enqueue(chunk);
    },
    cancel() { stats.cancelled = true; },
  });
  const request = new Request("http://localhost/api/bookings/checkout", {
    method: "POST", body: stream, duplex: "half",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...headers },
  });
  return { request, stats };
}

test("body limit: exactly 8192 bytes is accepted, 8193 is rejected", async () => {
  let deps = makeDeps({ rpc: async () => okCheckoutRpc() });
  let r = await read(await handleCreateCheckout(req("POST", paddedBody(LIMIT)), deps));
  assert.equal(r.status, 201);
  deps = makeDeps();
  r = await read(await handleCreateCheckout(req("POST", paddedBody(LIMIT + 1)), deps));
  assert.equal(r.status, 400);
  assert.deepEqual(r.body, { ok: false, error: { code: "invalid_request", message: "Request body is too large", field: "body" } });
  assert.equal(deps.calls.rpc.length, 0);
});

test("body limit: counted in UTF-8 BYTES, not characters (multibyte Unicode)", async () => {
  // 3-byte characters: the character count stays far below 8192 while the byte count exceeds it.
  const over = paddedBody(8193 + 2, "€"); // 8195 bytes, only ~2.8k characters of padding
  assert.ok(over.length < LIMIT, "fewer than 8192 UTF-16 characters");
  assert.ok(enc.encode(over).length > LIMIT, "more than 8192 bytes");
  let deps = makeDeps();
  let r = await read(await handleCreateCheckout(req("POST", over), deps));
  assert.equal(r.status, 400);
  assert.equal(r.body.error.message, "Request body is too large");
  assert.equal(deps.calls.rpc.length, 0);

  // 4-byte characters (astral): 2 UTF-16 units each, 4 bytes each.
  const astral = paddedBody(8192 + 4, "😀");
  deps = makeDeps();
  r = await read(await handleCreateCheckout(req("POST", astral), deps));
  assert.equal(r.status, 400);
  assert.equal(r.body.error.message, "Request body is too large");

  // The same multibyte filler just INSIDE the limit is accepted.
  const inside = paddedBody(8192 - 2, "€"); // 8190 bytes of multibyte padding
  assert.ok(enc.encode(inside).length <= LIMIT);
  deps = makeDeps({ rpc: async () => okCheckoutRpc() });
  r = await read(await handleCreateCheckout(req("POST", inside), deps));
  assert.equal(r.status, 201);

  // Quote endpoint uses the same reader.
  deps = makeDeps();
  r = await read(await handleQuote(req("POST", JSON.stringify({ ...validQuote(), pad: "€".repeat(3000) })), deps));
  assert.equal(r.status, 400);
  assert.equal(r.body.error.message, "Request body is too large");
});

test("body limit: a multibyte driver name still round-trips to the RPC", async () => {
  const deps = makeDeps({ rpc: async () => okCheckoutRpc() });
  const name = "Zoë Müller 张伟";
  const r = await read(await handleCreateCheckout(req("POST", { ...validCheckout(), driver_name: name }), deps));
  assert.equal(r.status, 201);
  assert.equal(deps.calls.rpc[0].args.p_driver_name, name);
});

test("body limit: an endless streamed body is cancelled early, never read in full", async () => {
  const chunk = new Uint8Array(1024).fill(0x61); // 1 KB 'a' chunks, forever
  const { request, stats } = streamRequest(() => chunk);
  const deps = makeDeps();
  const r = await read(await handleCreateCheckout(request, deps));
  assert.equal(r.status, 400);
  assert.equal(r.body.error.message, "Request body is too large");
  assert.equal(stats.cancelled, true, "the stream must be cancelled");
  // 8 KB allowed + at most a couple of chunks of read-ahead; nowhere near unbounded.
  assert.ok(stats.pulled <= LIMIT + 4 * 1024, `pulled ${stats.pulled} bytes`);
  assert.equal(deps.calls.rpc.length, 0);
});

test("body limit: a large single chunk over the limit is rejected immediately", async () => {
  const { request, stats } = streamRequest((i) => (i === 0 ? new Uint8Array(LIMIT + 1).fill(0x20) : null));
  const r = await read(await handleCreateCheckout(request, makeDeps()));
  assert.equal(r.status, 400);
  assert.equal(r.body.error.message, "Request body is too large");
  assert.ok(stats.pulled <= LIMIT + 1 + 4 * 1024);
});

test("body limit: a declared Content-Length over the limit is rejected before any byte is read", async () => {
  const { request, stats } = streamRequest(() => new Uint8Array(10).fill(0x20), { headers: { "content-length": String(LIMIT + 1) } });
  const r = await read(await handleCreateCheckout(request, makeDeps()));
  assert.equal(r.status, 400);
  assert.equal(r.body.error.message, "Request body is too large");
  // The handler never started reading the body (the runtime may pre-buffer a
  // chunk on its own when the stream is created, which is not the handler).
  assert.equal(request.bodyUsed, false);
  assert.ok(stats.chunksRead <= 1);
});

test("body limit: a streamed body that stays within the limit is parsed normally (multiple chunks)", async () => {
  const text = enc.encode(JSON.stringify(validCheckout()));
  const mid = Math.floor(text.length / 2);
  const parts = [text.slice(0, mid), text.slice(mid)];
  const { request } = streamRequest((i) => parts[i] ?? null);
  const deps = makeDeps({ rpc: async () => okCheckoutRpc() });
  const r = await read(await handleCreateCheckout(request, deps));
  assert.equal(r.status, 201);
  assert.equal(deps.calls.rpc.length, 1);
});

test("body limit: a multibyte character split across chunks is decoded correctly", async () => {
  const body = enc.encode(JSON.stringify({ ...validCheckout(), driver_name: "Zoë 张伟 Rao" }));
  const cut = body.indexOf(0xe5) + 1; // split inside the 3-byte '张'
  const parts = [body.slice(0, cut), body.slice(cut)];
  const { request } = streamRequest((i) => parts[i] ?? null);
  const deps = makeDeps({ rpc: async () => okCheckoutRpc() });
  const r = await read(await handleCreateCheckout(request, deps));
  assert.equal(r.status, 201);
  assert.equal(deps.calls.rpc[0].args.p_driver_name, "Zoë 张伟 Rao");
});

test("body JSON contract preserved: invalid UTF-8, empty, non-JSON and non-object bodies are the same 400s", async () => {
  const bad = [
    new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]), // invalid UTF-8 inside braces
    new Uint8Array([0xc3, 0x28]),             // truncated sequence
    new Uint8Array(0),                         // empty
    enc.encode("{nope"),
    enc.encode("[]"),
    enc.encode("null"),
  ];
  for (const bytes of bad) {
    const request = new Request("http://localhost/x", { method: "POST", headers: { authorization: `Bearer ${TOKEN}` }, body: bytes.length ? bytes : undefined });
    const deps = makeDeps();
    const r = await read(await handleCreateCheckout(request, deps));
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, "invalid_request");
    assert.equal(r.body.error.field, "body");
    assert.equal(deps.calls.rpc.length, 0);
  }
  // No body at all (GET-style POST) is also a plain 400.
  const r = await read(await handleQuote(new Request("http://localhost/x", { method: "POST", headers: { authorization: `Bearer ${TOKEN}` } }), makeDeps()));
  assert.equal(r.status, 400);
  assert.equal(r.body.error.field, "body");
});

test("a Malayalam legacy-chillu driver name reaches the RPC exactly as submitted", async () => {
  const name = "അവന്\u200D"; // ends with na + virama + ZWJ
  const deps = makeDeps({ rpc: async () => okCheckoutRpc() });
  const r = await read(await handleCreateCheckout(req("POST", { ...validCheckout(), driver_name: name }), deps));
  assert.equal(r.status, 201);
  assert.equal(deps.calls.rpc[0].args.p_driver_name, name);
});
