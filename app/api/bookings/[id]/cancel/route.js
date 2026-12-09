// Thin Route Handler: all logic lives in lib/booking/handlers.js.
// Server-only (Node runtime); never cached.
import { handleCancelCheckout } from "../../../../../lib/booking/handlers.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request, context) {
  return handleCancelCheckout(request, await context.params);
}
