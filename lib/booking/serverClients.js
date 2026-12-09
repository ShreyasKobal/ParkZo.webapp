// SERVER-ONLY Supabase clients for the booking Route Handlers.
//
// * authClient  - anon key. Used ONLY to verify the browser's access token via
//                 auth.getUser(token). It never touches the database.
// * rpcClient   - privileged key (SUPABASE_SECRET_KEY). Used ONLY to call the
//                 seven Step 5 RPCs, which are granted to service_role only.
//
// SUPABASE_SECRET_KEY has NO NEXT_PUBLIC_ prefix, so Next.js never bundles it
// into browser code. This file is imported only by app/api/** Route Handlers.
// Do not import it from any "use client" file.
//
// The "server-only" import below is a build-time guard: if a Client Component
// (directly or indirectly) imports this file, `next build` fails instead of
// bundling the privileged-key code for the browser.

import "server-only";
import { createClient } from "@supabase/supabase-js";

export class NotConfiguredError extends Error {
  constructor(message) {
    super(message);
    this.name = "NotConfiguredError";
  }
}

const CLIENT_OPTIONS = {
  auth: {
    persistSession: false,
    autoRefreshToken: false,
    detectSessionInUrl: false,
  },
};

let cachedAuth = null; // { key, client }
let cachedRpc = null;

function cached(slot, key, make) {
  if (slot && slot.key === key) return slot;
  return { key, client: make() };
}

export function getAuthClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !anon) {
    throw new NotConfiguredError("Supabase URL or anon key is missing");
  }
  cachedAuth = cached(cachedAuth, `${url}|${anon}`, () =>
    createClient(url, anon, CLIENT_OPTIONS)
  );
  return cachedAuth.client;
}

export function getRpcClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const secret = process.env.SUPABASE_SECRET_KEY;
  if (!url || !secret) {
    throw new NotConfiguredError("Supabase URL or SUPABASE_SECRET_KEY is missing");
  }
  cachedRpc = cached(cachedRpc, `${url}|${secret}`, () =>
    createClient(url, secret, CLIENT_OPTIONS)
  );
  return cachedRpc.client;
}

export const defaultDeps = Object.freeze({ getAuthClient, getRpcClient });
