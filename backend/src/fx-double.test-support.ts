import type { FxRate, FxRateProvider } from "./fx.js";

/** Test-only doubles of the exchange rate. Excluded from the production build. */

/** A live provider that answers a fixed number observed "now", without touching the network. */
export function liveFxDouble(usdcPerClp: number, source = "double:usdc-clp"): FxRateProvider {
  let last: FxRate | undefined;
  return {
    live: true,
    maxAgeMs: 15 * 60_000,
    current: async (now = new Date()) => (last = { usdcPerClp, source, observedAt: now.toISOString() }),
    status: () => ({ mode: "live", sources: [source], maxAgeMinutes: 15, last: last ? { source, observedAt: last.observedAt, ageSeconds: 0, clpPerUsdc: Number((1 / usdcPerClp).toFixed(4)) } : null }),
  };
}

/** A `fetch` double for the rate sources: each URL fragment maps to a body, a status or a thrown error. */
export function fxFetchDouble(script: () => Record<string, { body?: unknown; status?: number; fail?: string } | undefined>) {
  const calls: string[] = [];
  const fetchDouble = (async (input: string | URL | Request) => {
    const url = String(input);
    const name = Object.keys(script()).find((key) => url.includes(key));
    calls.push(name ?? url);
    const answer = name ? script()[name] : undefined;
    if (!answer || answer.fail) throw new TypeError(answer?.fail ?? "unexpected URL");
    return new Response(JSON.stringify(answer.body ?? {}), { status: answer.status ?? 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  return { fetch: fetchDouble, calls };
}
