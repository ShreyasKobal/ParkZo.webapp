// Thin Route Handler: all logic lives in lib/booking/handlers.js.
// Server-only (Node runtime); never cached.
import { handleGetCheckout } from "../../../../../lib/booking/handlers.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request, context) {
  return handleGetCheckout(request, await context.params);
}
