// Wiring + secret-handling checks on the real Route Handler files.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const route = (p) => pathToFileURL(path.join(ROOT, "app/api/bookings", p, "route.js")).href;

function withEnv(env, fn) {
  const keys = ["NEXT_PUBLIC_SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_ANON_KEY", "SUPABASE_SECRET_KEY"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  Object.assign(process.env, env);
  return Promise.resolve(fn()).finally(() => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
  });
}

test("each route file exports exactly its method, Node runtime, never cached", async () => {
  const expected = { quote: "POST", checkout: "POST", "[id]/checkout": "GET", "[id]/cancel": "POST" };
  for (const [p, method] of Object.entries(expected)) {
    const mod = await import(route(p));
    assert.equal(typeof mod[method], "function", `${p} ${method}`);
    for (const other of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
      if (other !== method) assert.equal(mod[other], undefined, `${p} must not export ${other}`);
    }
    assert.equal(mod.runtime, "nodejs");
    assert.equal(mod.dynamic, "force-dynamic");
  }
});

test("routes with no server configuration -> 503 booking_service_not_configured", async () => {
  await withEnv({}, async () => {
    const q = await import(route("quote"));
    const res = await q.POST(new Request("http://x/api/bookings/quote", { method: "POST" }));
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error.code, "booking_service_not_configured");
  });
});

test("routes with configuration but no token -> 401 (no network needed)", async () => {
  await withEnv({ NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:9", NEXT_PUBLIC_SUPABASE_ANON_KEY: "anon" }, async () => {
    const ctx = { params: Promise.resolve({ id: "44444444-4444-4444-8444-444444444444" }) };
    const calls = [
      (await import(route("quote"))).POST(new Request("http://x", { method: "POST", body: "{}" })),
      (await import(route("checkout"))).POST(new Request("http://x", { method: "POST", body: "{}" })),
      (await import(route("[id]/checkout"))).GET(new Request("http://x"), ctx),
      (await import(route("[id]/cancel"))).POST(new Request("http://x", { method: "POST" }), ctx),
    ];
    for (const res of await Promise.all(calls)) {
      assert.equal(res.status, 401);
      assert.equal((await res.json()).error.code, "unauthenticated");
    }
  });
});

test("SECRET HANDLING: SUPABASE_SECRET_KEY is referenced only by the server client file and never NEXT_PUBLIC", () => {
  const hits = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (["node_modules", ".next", ".git"].includes(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { walk(full); continue; }
      if (!/\.(js|mjs|jsx|ts|tsx|json|html|css)$/.test(e.name)) continue;
      if (full.includes(`${path.sep}tests${path.sep}`)) continue;
      const text = fs.readFileSync(full, "utf8");
      // Always "/" separators, so the comparison below also works on Windows.
      if (/SUPABASE_SECRET_KEY|service_role/i.test(text)) hits.push(path.relative(ROOT, full).split(path.sep).join("/"));
      assert.ok(!/NEXT_PUBLIC_[A-Z_]*(SECRET|SERVICE)/i.test(text), `${full} exposes a NEXT_PUBLIC secret`);
    }
  };
  walk(ROOT);
  // Only the server-only client factory may read the key.
  assert.deepEqual(hits.filter((h) => !h.startsWith("supabase/")), ["lib/booking/serverClients.js"]);
});

test("SECRET HANDLING: no client component imports the server-only modules", () => {
  const offenders = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (["node_modules", ".next", ".git", "tests"].includes(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { walk(full); continue; }
      if (!/\.(js|jsx|ts|tsx)$/.test(e.name)) continue;
      const text = fs.readFileSync(full, "utf8");
      if (/^["']use client["']/m.test(text) && /booking\/(serverClients|handlers|auth)/.test(text)) offenders.push(full);
    }
  };
  walk(path.join(ROOT, "app")); walk(path.join(ROOT, "components")); walk(path.join(ROOT, "lib"));
  assert.deepEqual(offenders, []);
});

test("the legacy booking pages and parking_bookings are not referenced by the new API", () => {
  for (const f of ["validation", "responses", "serverClients", "auth", "handlers"]) {
    const text = fs.readFileSync(path.join(ROOT, `lib/booking/${f}.js`), "utf8");
    assert.ok(!/parking_bookings|razorpay|payments?\b/i.test(text.replace(/\/\/.*$/gm, "")), f);
  }
});

test("SERVER-ONLY GUARD: serverClients.js imports 'server-only' before anything else", () => {
  const text = fs.readFileSync(path.join(ROOT, "lib/booking/serverClients.js"), "utf8");
  const imports = text.split(/\r?\n/).filter((l) => /^import\s/.test(l)); // LF or CRLF
  assert.equal(imports[0], 'import "server-only";');
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.ok(pkg.dependencies["server-only"], "server-only must be a dependency");
});

test("SERVER-ONLY GUARD is live: outside a server context the module refuses to load; in the test (react-server) condition it loads", () => {
  const file = pathToFileURL(path.join(ROOT, "lib/booking/serverClients.js")).href;
  const code = `import(${JSON.stringify(file)}).then(()=>console.log("LOADED"),e=>{console.log("REFUSED:"+e.message);process.exit(3)})`;
  // Default conditions = what a browser/Client Component graph would see.
  const plain = spawnSync(process.execPath, ["-e", code], { encoding: "utf8" });
  assert.equal(plain.status, 3, plain.stdout + plain.stderr);
  assert.match(plain.stdout, /REFUSED:.*Client Component/);
  // The condition the npm test script passes (what Next uses for server code).
  const server = spawnSync(process.execPath, ["--conditions=react-server", "-e", code], { encoding: "utf8" });
  assert.equal(server.status, 0, server.stdout + server.stderr);
  assert.match(server.stdout, /LOADED/);
  // And this very test process loads it fine.
  assert.ok(process.execArgv.some((a) => a.includes("react-server")));
});

test(".env.local.example: exactly the three keys, placeholders only, secret not public", () => {
  const text = fs.readFileSync(path.join(ROOT, ".env.local.example"), "utf8");
  const entries = Object.fromEntries(
    text.split(/\r?\n/).filter((l) => /^[A-Z_]+=/.test(l)).map((l) => l.split(/=(.*)/s).slice(0, 2)) // LF or CRLF
  );
  assert.deepEqual(Object.keys(entries).sort(), [
    "NEXT_PUBLIC_SUPABASE_ANON_KEY", "NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_SECRET_KEY",
  ]);
  assert.equal(entries.NEXT_PUBLIC_SUPABASE_URL, "https://YOUR-PROJECT-REF.supabase.co");
  assert.equal(entries.NEXT_PUBLIC_SUPABASE_ANON_KEY, "your-supabase-anon-key");
  assert.equal(entries.SUPABASE_SECRET_KEY, "your-supabase-secret-key");
  // No JWT-looking or sb_ keys, and no real project hostname.
  assert.doesNotMatch(text, /eyJ[A-Za-z0-9_-]{10,}|sb_(secret|publishable)_|wapnwkqyhvdkvbqtstwt/);
  assert.ok(!/NEXT_PUBLIC_[A-Z_]*(SECRET|SERVICE)/.test(text));
});
