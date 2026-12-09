// Authentication for the booking Route Handlers.
//
// The browser sends its existing Supabase access token as
//     Authorization: Bearer <access_token>
// The token is verified by Supabase Auth (auth.getUser(token)); the booking
// user id is taken ONLY from the verified user. Nothing in the request body,
// query string or other headers can supply or override it.

import { isUuid } from "./validation.js";

const MAX_TOKEN_LENGTH = 4096;

export function extractBearerToken(request) {
  const header = request.headers.get("authorization");
  if (typeof header !== "string") return null;
  const match = /^Bearer ([^\s]+)$/i.exec(header.trim());
  if (!match) return null;
  const token = match[1];
  if (token.length > MAX_TOKEN_LENGTH) return null;
  return token;
}

// Supabase Auth error codes / names that mean "try again later", whatever the
// HTTP status says.
const RETRYABLE_CODES = new Set([
  "over_request_rate_limit",
  "over_email_send_rate_limit",
  "over_sms_send_rate_limit",
  "request_timeout",
  "unexpected_failure",
]);
const RETRYABLE_NAMES = new Set(["AuthRetryableFetchError", "AuthUnknownError"]);

// Decides whether a getUser() error means "this credential is bad" or "Auth is
// temporarily unavailable". Only genuine credential failures are 401:
//   * rate limit (429), request timeout (408), 5xx, no HTTP status (network),
//     and the retryable codes/names above  -> auth_unavailable (retryable)
//   * every other 4xx (401/403 invalid, expired or revoked token, missing
//     session, ...) -> unauthenticated
// A 429 must NEVER be reported as an invalid token.
export function classifyAuthError(error) {
  const status = Number(error?.status);
  const code = typeof error?.code === "string" ? error.code : "";
  const name = typeof error?.name === "string" ? error.name : "";

  if (RETRYABLE_CODES.has(code) || RETRYABLE_NAMES.has(name)) {
    return "auth_unavailable";
  }
  if (!Number.isInteger(status) || status === 0) return "auth_unavailable";
  if (status === 408 || status === 429 || status >= 500) return "auth_unavailable";
  if (status >= 400 && status < 500) return "unauthenticated";
  return "auth_unavailable";
}

// Resolves to one of:
//   { ok: true, userId }
//   { ok: false, reason: "unauthenticated" }      -> 401
//   { ok: false, reason: "auth_unavailable" }     -> 503 (Supabase Auth down)
export async function authenticate(request, authClient) {
  const token = extractBearerToken(request);
  if (!token) return { ok: false, reason: "unauthenticated" };

  let result;
  try {
    result = await authClient.auth.getUser(token);
  } catch {
    return { ok: false, reason: "auth_unavailable" };
  }

  const { data, error } = result ?? {};
  if (error) return { ok: false, reason: classifyAuthError(error) };

  const userId = data?.user?.id;
  if (!isUuid(userId)) return { ok: false, reason: "unauthenticated" };
  return { ok: true, userId };
}
