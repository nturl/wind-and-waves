import { NextResponse } from "next/server";
import { SPOTS } from "@/lib/spots";
import { fetchAllSpots } from "@/lib/wind";

// Force per-request execution. Without this, Next.js statically prerenders this
// parameterless GET at build time and Vercel serves that frozen snapshot forever
// — the client polls every 5 min but only ever re-fetches the build-time file,
// so the dashboard showed deploy-day wind under a "LIVE" badge.
export const dynamic = "force-dynamic";

let cache: { data: unknown; ts: number } = { data: null, ts: 0 };
const CACHE_TTL = 5 * 60 * 1000; // 5 min — matches the client poll + "refreshes every 5 min" copy

// Include X-Fetched-At (the real upstream-fetch time) so the client can show the
// true data age instead of "now", and no-store so no CDN layer can freeze it again.
function windJson(data: unknown, hit: boolean, ts: number) {
  return NextResponse.json(data, {
    headers: {
      "X-Cache":       hit ? "HIT" : "MISS",
      "X-Fetched-At":  new Date(ts).toISOString(),
      "Cache-Control": "no-store",
    },
  });
}

export async function GET() {
  if (cache.data && Date.now() - cache.ts < CACHE_TTL) {
    return windJson(cache.data, true, cache.ts);
  }

  const results = await fetchAllSpots(SPOTS);

  cache = { data: results, ts: Date.now() };
  return windJson(results, false, cache.ts);
}
