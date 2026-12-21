import { NextResponse } from "next/server";
import { analyzeConditions, getRegionalSummaries } from "@/lib/gemini";
import { SPOTS, SpotWithWind } from "@/lib/spots";
import { fetchAllSpots } from "@/lib/wind";
import { clientIp, rateLimited } from "@/lib/aiGuard";

// Cache Gemini results for 20 min — no need to call on every page load
let cache: { verdicts: unknown; summaries: unknown; ts: number } | null = null;
const TTL = 20 * 60 * 1000;
// Readings are kept 5 min on their own: a Gemini failure caches no verdicts, and
// each POST would otherwise refetch every station.
let readings: { spots: Promise<SpotWithWind[]>; ts: number } | null = null;

export async function POST(req: Request) {
  if (!process.env.GEMINI_API_KEY) {
    return NextResponse.json({ error: "GEMINI_API_KEY not configured" }, { status: 503 });
  }

  if (cache && Date.now() - cache.ts < TTL) {
    return NextResponse.json({ verdicts: cache.verdicts, summaries: cache.summaries, cached: true });
  }
  if (rateLimited(clientIp(req.headers))) {
    return NextResponse.json({ error: "Too many requests, try again later" }, { status: 429 });
  }

  try {
    // The answer is cached for every visitor, so build it from our own
    // readings, never from the request body.
    if (!readings || Date.now() - readings.ts >= 5 * 60 * 1000) {
      readings = { spots: fetchAllSpots(SPOTS), ts: Date.now() };
    }
    const spots = await readings.spots;
    const [verdicts, summaries] = await Promise.all([
      analyzeConditions(spots),
      getRegionalSummaries(spots),
    ]);

    cache = { verdicts, summaries, ts: Date.now() };
    return NextResponse.json({ verdicts, summaries, cached: false });
  } catch (err) {
    console.error("Gemini conditions error:", err);
    return NextResponse.json({ error: (err as Error).message }, { status: 500 });
  }
}
