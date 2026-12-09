// Request handlers for the Step 5 booking API. The Route Handler files under
// app/api/bookings/** are thin wrappers around these functions.
//
// Every handler:
//   1. verifies the browser access token (Authorization: Bearer ...) with
//      auth.getUser(token) and takes the user id ONLY from that verified user;
//   2. validates the input BEFORE touching the database;
//   3. makes exactly ONE privileged RPC call (= one database transaction);
//   4. translates the result into the stable response shapes in responses.js.
//
// `deps` lets tests inject fake Supabase clients. Production uses defaultDeps.

import { authenticate } from "./auth.js";
import {
  businessError,
  databaseError,
  internalError,
  invalidRequest,
  json,
  notConfigured,
  notFound,
  temporarilyUnavailable,
  unauthenticated,
} from "./responses.js";
import { defaultDeps, NotConfiguredError } from "./serverClients.js";
import {
  isUuid,
  validateCheckoutBody,
  validateQuoteBody,
} from "./validation.js";

const MAX_BODY_BYTES = 8 * 1024;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Reads and parses a small JSON body. Returns { ok, body } or { ok:false, response }.
//
// The 8 KB limit is counted in actual UTF-8 BYTES (not UTF-16 characters), and
// it is enforced WHILE streaming: the body is read chunk by chunk and the read
// is cancelled the moment the limit is exceeded, so an oversized or endless
// body is never buffered in memory. A Content-Length above the limit is
// rejected before reading anything.
async function readJsonBody(request) {
  const tooLarge = () => ({
    ok: false,
    response: invalidRequest("Request body is too large", "body"),
  });

  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return tooLarge();

  const bytes = new Uint8Array(MAX_BODY_BYTES);
  let total = 0;
  const stream = request.body;
  if (stream) {
    const reader = stream.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!(value instanceof Uint8Array)) throw new Error("unexpected chunk type");
        total += value.byteLength;
        if (total > MAX_BODY_BYTES) {
          // Stop pulling data; never hold more than the limit.
          await reader.cancel().catch(() => {});
          return tooLarge();
        }
        bytes.set(value, total - value.byteLength);
      }
    } catch {
      return { ok: false, response: invalidRequest("Request body could not be read", "body") };
    }
  }

  let text;
  try {
    // fatal: malformed UTF-8 is an error, never silently replaced.
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, total));
  } catch {
    return { ok: false, response: invalidRequest("Request body must be valid JSON", "body") };
  }
  try {
    return { ok: true, body: JSON.parse(text) };
  } catch {
    return { ok: false, response: invalidRequest("Request body must be valid JSON", "body") };
  }
}

// Step 1 shared by every endpoint: obtain the verified user id, or the
// response to send instead.
async function verifiedUser(request, deps) {
  let authClient;
  try {
    authClient = deps.getAuthClient();
  } catch (err) {
    if (err instanceof NotConfiguredError) return { response: notConfigured() };
    return { response: internalError() };
  }
  const auth = await authenticate(request, authClient);
  if (auth.ok) return { userId: auth.userId };
  if (auth.reason === "auth_unavailable") return { response: temporarilyUnavailable() };
  return { response: unauthenticated() };
}

// Makes the single privileged RPC call and normalises its outcome.
// Resolves to { result } (a plain object returned by the function) or
// { response } (an error response to send).
async function callRpc(deps, fn, args) {
  let rpcClient;
  try {
    rpcClient = deps.getRpcClient();
  } catch (err) {
    if (err instanceof NotConfiguredError) return { response: notConfigured() };
    return { response: internalError() };
  }

  let out;
  try {
    out = await rpcClient.rpc(fn, args);
  } catch (err) {
    return { response: databaseError(err) };
  }
  if (out?.error) return { response: databaseError(out.error) };
  if (!isPlainObject(out?.data)) return { response: databaseError({ message: "empty rpc result" }) };
  return { result: out.data };
}

// ---------------------------------------------------------------------------
// POST /api/bookings/quote  ->  quote_booking
// ---------------------------------------------------------------------------
export async function handleQuote(request, deps = defaultDeps) {
  const user = await verifiedUser(request, deps);
  if (user.response) return user.response;

  const parsed = await readJsonBody(request);
  if (!parsed.ok) return parsed.response;
  const v = validateQuoteBody(parsed.body);
  if (!v.ok) return invalidRequest(v.message, v.field);

  const { result, response } = await callRpc(deps, "quote_booking", {
    p_location_id: v.value.location_id,
    p_vehicle_type: v.value.vehicle_type,
    p_start_time: v.value.start_time,
    p_end_time: v.value.end_time,
  });
  if (response) return response;

  // A broken booking rule is { valid:false, code, message }.
  if (result.valid !== true) return businessError(result);

  // "No slots free" is NOT an error for a quote: 200 with available:false.
  return json({
    ok: true,
    quote: {
      available: result.available === true,
      available_slots: result.available_slots,
      code: result.code ?? null,
      message: result.message ?? null,
      duration_minutes: result.duration_minutes,
      billable_blocks: result.billable_blocks,
      rate_per_hour: result.rate_per_hour,
      amount: result.amount,
      currency: result.currency,
      location_name: result.location_name,
    },
  });
}

// ---------------------------------------------------------------------------
// POST /api/bookings/checkout  ->  create_checkout
// ---------------------------------------------------------------------------
export async function handleCreateCheckout(request, deps = defaultDeps) {
  const user = await verifiedUser(request, deps);
  if (user.response) return user.response;

  const parsed = await readJsonBody(request);
  if (!parsed.ok) return parsed.response;
  const v = validateCheckoutBody(parsed.body);
  if (!v.ok) return invalidRequest(v.message, v.field);

  const { result, response } = await callRpc(deps, "create_checkout", {
    p_user_id: user.userId, // from the verified session ONLY
    p_location_id: v.value.location_id,
    p_vehicle_type: v.value.vehicle_type,
    p_start_time: v.value.start_time,
    p_end_time: v.value.end_time,
    p_is_for_self: v.value.is_for_self,
    p_driver_name: v.value.driver_name,
    p_driver_phone: v.value.driver_phone,
    p_vehicle_number: v.value.vehicle_number,
  });
  if (response) return response;

  if (result.ok !== true) return businessError(result);

  // 201 for a newly created checkout, 200 when an identical live checkout was
  // returned again (the RPC is idempotent; the 5-minute hold is not extended).
  const reused = result.reused === true;
  return json(
    {
      ok: true,
      reused,
      server_now: result.server_now,
      booking: result.booking,
      hold: result.hold,
    },
    reused ? 200 : 201
  );
}

// ---------------------------------------------------------------------------
// GET /api/bookings/[id]/checkout  ->  get_checkout
// ---------------------------------------------------------------------------
export async function handleGetCheckout(request, params, deps = defaultDeps) {
  const user = await verifiedUser(request, deps);
  if (user.response) return user.response;

  // A malformed id can never match a booking.
  if (!isUuid(params?.id)) return notFound();

  const { result, response } = await callRpc(deps, "get_checkout", {
    p_booking_id: params.id.toLowerCase(),
    p_user_id: user.userId, // owner check happens inside the RPC
  });
  if (response) return response;

  if (result.ok !== true) return businessError(result);

  return json({
    ok: true,
    checkout: {
      server_now: result.server_now,
      effective_status: result.effective_status,
      seconds_remaining: result.seconds_remaining,
      booking: result.booking,
      hold: result.hold,
      driver: result.driver,
    },
  });
}

// ---------------------------------------------------------------------------
// POST /api/bookings/[id]/cancel  ->  cancel_checkout
// ---------------------------------------------------------------------------
export async function handleCancelCheckout(request, params, deps = defaultDeps) {
  const user = await verifiedUser(request, deps);
  if (user.response) return user.response;

  if (!isUuid(params?.id)) return notFound();

  const { result, response } = await callRpc(deps, "cancel_checkout", {
    p_booking_id: params.id.toLowerCase(),
    p_user_id: user.userId, // owner check happens inside the RPC
  });
  if (response) return response;

  if (result.ok !== true) return businessError(result);

  // outcome: cancelled | already_cancelled | expired (an already-expired hold
  // ends as "expired", never "cancelled").
  return json({
    ok: true,
    outcome: result.outcome,
    booking: result.booking,
  });
}
