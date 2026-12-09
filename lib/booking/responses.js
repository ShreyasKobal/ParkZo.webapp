// JSON responses and error translation for the booking Route Handlers.
//
// Every error the browser sees has the same stable shape:
//   { ok: false, error: { code, message, field?, retryable? } }
// `code` is a fixed, documented string the frontend can switch on. Raw
// PostgreSQL errors, SQLSTATEs, hints and stack traces are NEVER returned;
// unexpected ones are logged on the server (code + short message only).

const NO_STORE = { "Cache-Control": "no-store" };

export function json(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...NO_STORE,
      ...extraHeaders,
    },
  });
}

export function errorResponse(
  status,
  code,
  message,
  { field, retryable, extra, headers } = {}
) {
  const error = { code, message };
  if (field) error.field = field;
  if (retryable) error.retryable = true;
  if (extra) Object.assign(error, extra);
  return json({ ok: false, error }, status, headers);
}

// ---- Fixed error responses used by several endpoints -----------------------

export const unauthenticated = () =>
  errorResponse(
    401,
    "unauthenticated",
    "Please sign in to continue",
    { headers: { "WWW-Authenticate": "Bearer" } }
  );

export const invalidRequest = (message, field) =>
  errorResponse(400, "invalid_request", message, { field });

export const notFound = () =>
  errorResponse(404, "not_found", "Booking not found");

export const notConfigured = () =>
  errorResponse(
    503,
    "booking_service_not_configured",
    "Booking is not available right now",
    { retryable: false }
  );

export const temporarilyUnavailable = () =>
  errorResponse(
    503,
    "temporarily_unavailable",
    "We're busy right now. Please try again in a moment.",
    { retryable: true, headers: { "Retry-After": "2" } }
  );

export const internalError = () =>
  errorResponse(
    500,
    "internal_error",
    "Something went wrong. Please try again."
  );

// ---- Business outcomes returned by the RPCs as { ok:false, code } ----------

// code -> [HTTP status, stable API code]
const RULE_CODES = {
  invalid_window: 422,
  min_duration: 422,
  max_duration: 422,
  too_far_ahead: 422,
  in_past: 422,
  outside_hours: 422,
};

const RPC_BUSINESS_STATUS = {
  ...RULE_CODES,
  location_unavailable: 404,
  invalid_vehicle_type: 400,
  invalid_request: 400,
  no_slots_available: 409,
  checkout_in_progress: 409,
  not_found: 404,
  not_cancellable: 409,
};

// Friendly text per code. The RPC's own message is used only when it is one
// of these known codes AND a string; unknown codes fall back to a generic one.
export function businessError(result) {
  const code = typeof result?.code === "string" ? result.code : "";
  const status = RPC_BUSINESS_STATUS[code];
  if (!status) {
    logUnexpected("rpc_unknown_business_code", code);
    return internalError();
  }
  const message =
    typeof result.message === "string" && result.message
      ? result.message
      : "The request could not be completed";

  const extra = {};
  if (code === "checkout_in_progress") {
    // Lets the client resume the checkout that already exists.
    if (typeof result.booking_id === "string") extra.booking_id = result.booking_id;
    if (typeof result.hold_expires_at === "string")
      extra.hold_expires_at = result.hold_expires_at;
  }
  if (code === "not_cancellable" && typeof result.status === "string") {
    extra.booking_status = result.status;
  }
  const field =
    code === "invalid_request" && typeof result.field === "string"
      ? result.field
      : undefined;
  return errorResponse(status, code, message, { field, extra });
}

// ---- Errors thrown/returned by supabase-js for a failed RPC ---------------

function logUnexpected(kind, detail) {
  // Server log only. Never includes the request body, token or user id.
  console.error(
    `[booking-api] ${kind}${detail ? `: ${String(detail).slice(0, 200)}` : ""}`
  );
}

// Translates a supabase-js PostgrestError (or a thrown network error) into a
// stable response. Expected cases are explicit; everything else is a generic
// 500 and logged.
export function databaseError(error) {
  const sqlstate = typeof error?.code === "string" ? error.code : "";
  const message = typeof error?.message === "string" ? error.message : "";

  // Lost the race for the slot (exclusion constraint) or a trigger refusing
  // a slot that is no longer available.
  if (
    sqlstate === "23P01" ||
    (sqlstate === "P0001" && message === "Slot no longer available")
  ) {
    return errorResponse(
      409,
      "slot_unavailable",
      "That slot was just taken. Please try again."
    );
  }

  // One-active-checkout-per-user index backstop. ONLY this exact unique index
  // means "checkout in progress"; any other uniqueness violation is an
  // unexpected error (generic 500 below). The constraint name is read from the
  // PostgreSQL message and is never returned to the browser.
  if (sqlstate === "23505") {
    const violated = /^duplicate key value violates unique constraint "([^"]+)"/.exec(
      message
    )?.[1];
    if (violated === "slot_holds_one_active_per_user") {
      return errorResponse(
        409,
        "checkout_in_progress",
        "You already have a checkout in progress"
      );
    }
  }

  // lock_not_available (5s lock_timeout), deadlock_detected,
  // serialization_failure: the RPCs are idempotent, so retrying is safe.
  if (sqlstate === "55P03" || sqlstate === "40P01" || sqlstate === "40001") {
    return temporarilyUnavailable();
  }

  // A driver-detail CHECK constraint the API validation did not catch.
  if (sqlstate === "23514") {
    return invalidRequest("Some of the details provided are not valid");
  }

  // Network trouble reaching Supabase (no SQLSTATE): idempotent, so retryable.
  if (
    !sqlstate &&
    /fetch failed|network|timeout|ECONN|ENOTFOUND|EAI_AGAIN/i.test(message)
  ) {
    logUnexpected("network", message);
    return temporarilyUnavailable();
  }

  logUnexpected(`database ${sqlstate || "no-code"}`, message);
  return internalError();
}
