// Test helpers: fake Supabase clients. No network, no database.
import { NotConfiguredError } from "../../lib/booking/serverClients.js";

export const USER = "11111111-1111-4111-8111-111111111111";
export const OTHER = "22222222-2222-4222-8222-222222222222";
export const LOC = "33333333-3333-4333-8333-333333333333";
export const BOOKING = "44444444-4444-4444-8444-444444444444";
export const TOKEN = "good.token.value";

// opts.auth:  async (token) => ({ data, error })   (default: verifies TOKEN)
// opts.rpc:   async (fn, args) => ({ data, error }) (default: throws)
// opts.noAuthConfig / opts.noRpcConfig: simulate missing env configuration.
export function makeDeps(opts = {}) {
  const calls = { rpc: [], getUser: [] };
  const auth =
    opts.auth ??
    (async (token) =>
      token === TOKEN
        ? { data: { user: { id: USER } }, error: null }
        : { data: { user: null }, error: { status: 401, message: "invalid JWT" } });
  const rpc =
    opts.rpc ??
    (async () => {
      throw new Error("rpc must not be called in this test");
    });
  return {
    calls,
    getAuthClient() {
      if (opts.noAuthConfig) throw new NotConfiguredError("missing");
      return {
        auth: {
          getUser: async (token) => {
            calls.getUser.push(token);
            return auth(token);
          },
        },
      };
    },
    getRpcClient() {
      if (opts.noRpcConfig) throw new NotConfiguredError("missing");
      return {
        rpc: async (fn, args) => {
          calls.rpc.push({ fn, args });
          return rpc(fn, args);
        },
      };
    },
  };
}

export function req(method, body, { token = TOKEN, headers = {}, url } = {}) {
  const h = { ...headers };
  if (token !== null) h.authorization = `Bearer ${token}`;
  const init = { method, headers: h };
  if (body !== undefined) {
    init.body = typeof body === "string" ? body : JSON.stringify(body);
    h["content-type"] = "application/json";
  }
  return new Request(url ?? "http://localhost/api/bookings/x", init);
}

export async function read(res) {
  return { status: res.status, headers: res.headers, body: await res.json() };
}

export const validQuote = () => ({
  location_id: LOC,
  vehicle_type: "2_wheeler",
  start_time: "2026-12-20T10:00:00+05:30",
  end_time: "2026-12-20T12:00:00+05:30",
});

export const validCheckout = () => ({
  ...validQuote(),
  is_for_self: true,
  driver_name: "Asha Rao",
  driver_phone: "+919812345678",
  vehicle_number: "MH12AB1234",
});

// Silences and records console.error from the handlers.
export function captureErrors(t) {
  const logged = [];
  t.mock.method(console, "error", (...a) => logged.push(a.join(" ")));
  return logged;
}
