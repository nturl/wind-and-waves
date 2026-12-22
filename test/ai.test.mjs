// Run: node --test   (Node 22.15+). No network: axios, fetch, Gemini and React are stubbed.
import { registerHooks, createRequire } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { test, mock, afterEach } from "node:test";
import assert from "node:assert/strict";

process.env.TZ = "UTC"; // what Vercel runs in

const ts = createRequire(import.meta.url)("typescript");
const root = new URL("../", import.meta.url);

const STUBS = {
  axios: "export default { get: (...a) => globalThis.__get(...a) };",
  // Just enough React to call a component as a function and run its hooks.
  react: `export const useState = (v) => globalThis.__hooks.useState(v);
    export const useRef = (v) => globalThis.__hooks.useRef(v);
    export const useEffect = (f) => globalThis.__hooks.useEffect(f);`,
  "react/jsx-runtime": `export const jsx = (type, props) => ({ type, props });
    export const jsxs = jsx; export const Fragment = "fragment";`,
  "next/server": "export const NextResponse = { json: (data, init) => Response.json(data, init) };",
  "@/lib/gemini": `export const analyzeConditions = async (spots) => {
      if (globalThis.__geminiDown) throw new Error("API key not valid");
      return spots.map((s) => ({ spotId: s.id, avg: s.wind?.avg }));
    };
    export const getRegionalSummaries = async () => [];
    export const chat = async () => "ok"; export const recommendKiteSize = async () => ({});`,
};

registerHooks({
  resolve(spec, ctx, next) {
    if (Object.hasOwn(STUBS, spec)) return { url: `stub:${spec}`, shortCircuit: true };
    const base = spec.startsWith("@/") ? new URL(spec.slice(2), root)
      : spec.startsWith(".") && /\.tsx?$/.test(ctx.parentURL ?? "") ? new URL(spec, ctx.parentURL) : null;
    if (base) {
      for (const ext of [".ts", ".tsx"]) {
        if (existsSync(new URL(base.href + ext))) return { url: base.href + ext, shortCircuit: true };
      }
    }
    return next(spec, ctx);
  },
  load(url, ctx, next) {
    if (url.startsWith("stub:")) return { format: "module", source: STUBS[url.slice(5)], shortCircuit: true };
    if (!/\.tsx?$/.test(url)) return next(url, ctx);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

globalThis.__get = async (url) => { throw new Error(`unexpected request: ${url}`); };
const upstream = (handler) => { globalThis.__get = async (url, opts) => ({ data: handler(url, opts?.params ?? {}) }); };
const clock = (iso) => mock.timers.enable({ apis: ["Date"], now: Date.parse(iso) });
afterEach(() => mock.timers.reset());

const PR_SPOT = { id: "t", name: "Test", location: "PR", lat: 18.4, lon: -66.0, region: "PR", type: "kite" };

// Calls a component like React would, keeping hook state between renders.
function mount(Component) {
  const slots = [];
  let i = 0;
  const effects = [];
  const slot = (make) => { const k = i++; if (!(k in slots)) slots[k] = make(); return [slots[k], k]; };
  globalThis.__hooks = {
    useState(init) {
      const [value, k] = slot(() => (typeof init === "function" ? init() : init));
      return [value, (next) => { slots[k] = typeof next === "function" ? next(slots[k]) : next; }];
    },
    useRef: (init) => slot(() => ({ current: init }))[0],
    useEffect: (fn) => { effects.push(fn); },
  };
  return { effects, render(props) { i = 0; effects.length = 0; return Component(props); } };
}
const nodes = (n) => Array.isArray(n) ? n.flatMap(nodes) : n && typeof n === "object" ? [n, ...nodes(n.props?.children)] : [n];
const text = (n) => nodes(n).filter((x) => typeof x === "string" || typeof x === "number").join("");

// The real lib/gemini.ts and Google SDK, with Google's HTTP endpoint stubbed.
async function askGemini(t, reply, run) {
  process.env.GEMINI_API_KEY = "test";
  const realFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, init) => {
    sent.push({ url: String(url), body: JSON.parse(init.body) });
    return Response.json({ candidates: [{ content: { role: "model", parts: [{ text: reply }] }, finishReason: "STOP" }] });
  };
  t.after(() => { globalThis.fetch = realFetch; delete process.env.GEMINI_API_KEY; });
  await run(await import("../lib/gemini.ts"));
  return sent;
}

test("D4/D5: every Gemini call uses a current model and caps its output", async (t) => {
  const spots = [{ id: "a", name: "A", region: "NC", type: "kite", wind: { avg: 15, gust: 18, directionText: "E" } }];
  const sent = await askGemini(t, "[]", async (g) => {
    await g.analyzeConditions(spots);
    await g.getRegionalSummaries(spots);
    await g.recommendKiteSize(180, 75, 15, 18, "A");
    await g.chat([{ role: "user", content: "hi" }], spots);
  });
  assert.equal(sent.length, 4);
  for (const { url, body } of sent) {
    assert.doesNotMatch(url, /gemini-2\./); // Google shut 2.0 Flash down on 2026-06-01
    assert.ok(body.generationConfig?.maxOutputTokens > 0, "output is capped");
  }
});

test("D5: a caller over the limit gets 429 from each AI route", async (t) => {
  process.env.GEMINI_API_KEY = "test";
  t.after(() => { delete process.env.GEMINI_API_KEY; });
  const { LIMITS, rateLimited } = await import("@/lib/aiGuard");
  for (let n = 0; n < LIMITS.requestsPerWindow; n++) rateLimited("7.7.7.7");
  for (const route of ["chat", "conditions", "kite-size"]) {
    const { POST } = await import(`@/app/api/ai/${route}/route`);
    const res = await POST(new Request("http://test/", { method: "POST", headers: { "x-forwarded-for": "7.7.7.7" }, body: "{}" }));
    assert.equal(res.status, 429, route);
  }
});

test("D4: a failed kite-size request says so instead of doing nothing", async (t) => {
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  const { default: SpotCard } = await import("@/components/SpotCard");
  const props = {
    spot: { ...PR_SPOT, wind: { avg: 15, gust: null, direction: 90, directionText: "E", timestamp: null, source: "hrrr" } },
    selected: true, onClick() {}, userProfile: { heightCm: 180, weightKg: 75 },
  };
  const button = (tree) => nodes(tree).find((n) => n?.type === "button" && text(n).includes("What kite"));
  for (const failure of [
    async () => ({ ok: false, json: async () => ({ error: "API key not valid" }) }),
    async () => { throw new TypeError("Failed to fetch"); },
  ]) {
    globalThis.fetch = failure;
    const card = mount(SpotCard);
    await button(card.render(props)).props.onClick({ stopPropagation() {} });
    const after = card.render(props);
    assert.match(text(after), /Couldn't get a kite size/);
    assert.ok(button(after), "the button is still there to retry");
  }
});

test("the chat box cannot hold a message the chat route would refuse", async () => {
  // A refused message stays in the history the panel resends, so every later turn would fail too.
  const { LIMITS } = await import("@/lib/aiGuard");
  const { default: GeminiChat } = await import("@/components/GeminiChat");
  const panel = mount(GeminiChat);
  nodes(panel.render({ spots: [] })).find((n) => n?.type === "button").props.onClick();
  const input = nodes(panel.render({ spots: [] })).find((n) => n?.type === "input");
  assert.equal(input.props.maxLength, LIMITS.messageChars);
});

// Fresh readings for every spot the app knows about.
const labels = (day, n) => Array.from({ length: n }, (_, i) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + i * 3_600_000).toISOString().slice(0, 16));
const ndbcRow = (iso, { wspd = "5.0", wvht = "MM", dpd = "MM" } = {}) =>
  `${iso.slice(0, 4)} ${iso.slice(5, 7)} ${iso.slice(8, 10)} ${iso.slice(11, 13)} ${iso.slice(14, 16)} 270 ${wspd} 7.0 ${wvht} ${dpd} MM MM 1015.0 10.0 MM MM MM MM MM`;
const ndbcFile = (...rows) => ["#YY  MM DD hh mm WDIR WSPD GST  WVHT   DPD", "#yr  mo dy hr mn degT m/s  m/s     m   sec", ...rows, ""].join("\n");
const noaaObs = (speed, timestamp) => ({ properties: { timestamp, windSpeed: { value: speed, unitCode: "wmoUnit:km_h-1" }, windGust: { value: null }, windDirection: { value: speed == null ? null : 80 } } });
const MODEL_NOW = { utc_offset_seconds: -18000, current: { time: "2026-12-21T17:45", wind_speed_10m: 13, wind_gusts_10m: 16, wind_direction_10m: 80 } };

const everySpot = (url, params) => {
  if (url.includes("ndbc")) return ndbcFile(ndbcRow(new Date().toISOString()));
  if (url.includes("weather.gov")) return noaaObs(20, new Date().toISOString());
  const item = url.includes("marine")
    ? { utc_offset_seconds: -18000, hourly: { time: labels("2026-12-21", 48), wave_height: Array(48).fill(1), wave_period: Array(48).fill(7), wave_direction: Array(48).fill(180) } }
    : MODEL_NOW;
  return String(params.latitude).includes(",") ? String(params.latitude).split(",").map(() => item) : item;
};

test("D6: a caller's forged spot data does not become the verdicts other visitors get", async (t) => {
  process.env.GEMINI_API_KEY = "test";
  t.after(() => { delete process.env.GEMINI_API_KEY; });
  clock("2026-12-21T22:50:00Z");
  upstream(everySpot);
  const { POST } = await import("@/app/api/ai/conditions/route");
  const post = (body) => POST(new Request("http://test/api/ai/conditions", { method: "POST", body: JSON.stringify(body) })).then((r) => r.json());

  await post([{ id: "forged", name: "forged", region: "NY", wind: { avg: 99 } }]);
  const next = await post([]);
  assert.equal(next.cached, true);
  assert.ok(next.verdicts.length > 1);
  assert.ok(!next.verdicts.some((v) => v.spotId === "forged"));
  assert.ok(next.verdicts.some((v) => v.spotId === "topsail" && v.avg === 13));
});

test("D6: while Gemini is failing, repeat POSTs do not refetch every station", async (t) => {
  process.env.GEMINI_API_KEY = "test";
  globalThis.__geminiDown = true;
  const realError = console.error;
  console.error = () => {};
  t.after(() => { delete process.env.GEMINI_API_KEY; delete globalThis.__geminiDown; console.error = realError; });
  clock("2026-12-22T01:00:00Z"); // past the verdict cache from the test above
  let requests = 0;
  upstream((url, params) => { requests++; return everySpot(url, params); });
  const { POST } = await import("@/app/api/ai/conditions/route");

  assert.equal((await POST(new Request("http://test/api/ai/conditions", { method: "POST" }))).status, 500);
  const first = requests;
  assert.ok(first > 0);
  assert.equal((await POST(new Request("http://test/api/ai/conditions", { method: "POST" }))).status, 500);
  assert.equal(requests, first);
});

test("D12: kite-size advice goes away when the wind changes", async (t) => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ recommended: "12m", range: "10-14m", reasoning: "r" }) });
  t.after(() => { globalThis.fetch = realFetch; });

  const { default: SpotCard } = await import("@/components/SpotCard");
  const card = mount(SpotCard);
  const props = (avg, weightKg = 75) => ({
    spot: { ...PR_SPOT, wind: { avg, gust: null, direction: 90, directionText: "E", timestamp: null, source: "hrrr" } },
    selected: true, onClick() {}, userProfile: { heightCm: 180, weightKg },
  });

  const ask = nodes(card.render(props(15))).find((n) => n?.type === "button" && text(n).includes("What kite"));
  await ask.props.onClick({ stopPropagation() {} });
  assert.match(text(card.render(props(15))), /12m/);
  assert.match(text(card.render(props(15.3))), /12m/); // same reading on screen
  assert.doesNotMatch(text(card.render(props(28))), /12m/);
  assert.doesNotMatch(text(card.render(props(15, 95))), /12m/); // new rider profile
});
