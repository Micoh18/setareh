import type { SetarehConfig } from "./config.js";
import { log } from "./log.js";

/**
 * The CLP → USDC rate a quote is priced with.
 *
 * A quote says how many USDC a total in Chilean pesos costs. Until this module that came from one number in
 * the configuration (SETAREH_USDC_PER_CLP), which is fine for testnet USDC with no value and wrong for real
 * money. A live rate is read from a public market source, carries where it came from and when it was
 * observed, and is refused once it is older than `maxAgeMs` (15 minutes): with no fresh rate, no quote.
 * The rate, its source and its time are stored in the quote, so the amount can be reproduced afterwards.
 */
export type FxRate = {
  /** USDC for one Chilean peso. The quote's amount is `total in CLP × usdcPerClp`, to seven decimals. */
  usdcPerClp: number;
  /** Where the number came from, e.g. "buda:usdc-clp:max_bid" or "configured_demo_rate". */
  source: string;
  /** When the source observed it; null for a configured rate, which has no observation time. */
  observedAt: string | null;
};

export type FxStatus = { mode: "fixed" | "live"; sources: string[]; maxAgeMinutes: number | null; last: { source: string; observedAt: string | null; ageSeconds: number | null; clpPerUsdc: number } | null };

export interface FxRateProvider {
  /** True when the rate comes from a market source with an observation time. A fixed rate is never used for real money. */
  readonly live: boolean;
  /** A rate that may price a quote right now; throws FxRateUnavailableError when there is none. */
  current(now?: Date): Promise<FxRate>;
  status(now?: Date): FxStatus;
}

/** No source answered with a usable rate and the last good one is too old. `reasons` says what each source did. */
export class FxRateUnavailableError extends Error {
  constructor(readonly reasons: string[], readonly maxAgeMinutes: number) {
    super(`No CLP/USDC rate newer than ${maxAgeMinutes} minutes is available.`);
    this.name = "FxRateUnavailableError";
  }
}

/** The promised bound: a quote is never priced with a rate older than this. Configuration can only lower it. */
export const FX_MAX_AGE_MINUTES = 15;

export const FX_SOURCE_NAMES = ["buda", "coingecko"] as const;
export type FxSourceName = (typeof FX_SOURCE_NAMES)[number];

type Observation = { clpPerUsdc: number; observedAt: Date; label: string };
type SourceDefinition = { url: string; parse(body: unknown, fetchedAt: Date): Observation };

const positive = (value: unknown) => { const number = typeof value === "string" || typeof value === "number" ? Number(value) : Number.NaN; return Number.isFinite(number) && number > 0 ? number : undefined; };

/**
 * Public, key-less sources.
 *
 * buda: the USDC-CLP order book of Buda.com, a Chilean exchange. The rate is the best bid: what the store
 * would actually receive in pesos for each USDC if it sold them now, so the store is not left short by the
 * spread. The ticker carries no timestamp; the observation time is when it was read.
 *
 * coingecko: an aggregated USDC price in CLP with its own `last_updated_at`. It is the fallback: an index,
 * not a price someone can trade at.
 */
const SOURCES: Record<FxSourceName, SourceDefinition> = {
  buda: {
    url: "https://www.buda.com/api/v2/markets/usdc-clp/ticker",
    parse(body, fetchedAt) {
      const ticker = (body as { ticker?: { max_bid?: unknown[]; last_price?: unknown[] } } | undefined)?.ticker;
      const bid = positive(ticker?.max_bid?.[0]);
      const last = positive(ticker?.last_price?.[0]);
      const price = bid ?? last;
      if (price === undefined) throw new Error("no price in ticker");
      return { clpPerUsdc: price, observedAt: fetchedAt, label: `buda:usdc-clp:${bid !== undefined ? "max_bid" : "last_price"}` };
    },
  },
  coingecko: {
    url: "https://api.coingecko.com/api/v3/simple/price?ids=usd-coin&vs_currencies=clp&include_last_updated_at=true",
    parse(body) {
      const entry = (body as Record<string, { clp?: unknown; last_updated_at?: unknown } | undefined> | undefined)?.["usd-coin"];
      const price = positive(entry?.clp);
      const updated = positive(entry?.last_updated_at);
      if (price === undefined || updated === undefined) throw new Error("no price or no timestamp");
      return { clpPerUsdc: price, observedAt: new Date(updated * 1_000), label: "coingecko:usd-coin:clp" };
    },
  },
};

export function fixedFxProvider(usdcPerClp: number, source = "configured_demo_rate"): FxRateProvider {
  const rate: FxRate = { usdcPerClp, source, observedAt: null };
  return {
    live: false,
    current: async () => rate,
    status: () => ({ mode: "fixed", sources: [source], maxAgeMinutes: null, last: { source, observedAt: null, ageSeconds: null, clpPerUsdc: Number((1 / usdcPerClp).toFixed(4)) } }),
  };
}

export type LiveFxOptions = {
  sources: FxSourceName[];
  /** A rate older than this never prices a quote. */
  maxAgeMs: number;
  /** A rate younger than this is reused without asking the source again. */
  refreshMs: number;
  timeoutMs?: number;
  /**
   * Sanity band: a live rate further than `maxDeviation` (0.25 = 25 %) from the configured reference is
   * discarded as a source error instead of pricing a quote ten times too cheap or too dear.
   */
  reference?: { usdcPerClp: number; maxDeviation: number };
  fetch?: typeof fetch;
};

/** A clock a minute ahead of ours is tolerated; a rate "observed" further in the future is a broken source. */
const FUTURE_TOLERANCE_MS = 60_000;

export class LiveFxProvider implements FxRateProvider {
  readonly live = true;
  private cached?: { rate: FxRate; observedAt: Date };
  private inflight?: Promise<FxRate>;
  private lastFailure?: string;

  constructor(private readonly options: LiveFxOptions) {
    if (options.sources.length === 0) throw new Error("A live exchange rate needs at least one source.");
  }

  private fresh(now: Date) {
    return this.cached && now.getTime() - this.cached.observedAt.getTime() <= this.options.maxAgeMs ? this.cached : undefined;
  }

  async current(now = new Date()): Promise<FxRate> {
    const cached = this.fresh(now);
    if (cached && now.getTime() - cached.observedAt.getTime() < this.options.refreshMs) return cached.rate;
    // Simultaneous quotes share one read of the source.
    this.inflight ??= this.refresh(now).finally(() => { this.inflight = undefined; });
    return this.inflight;
  }

  private async refresh(now: Date): Promise<FxRate> {
    const reasons: string[] = [];
    for (const name of this.options.sources) {
      try {
        const observation = await this.read(name, now);
        const rate: FxRate = { usdcPerClp: 1 / observation.clpPerUsdc, source: observation.label, observedAt: observation.observedAt.toISOString() };
        this.cached = { rate, observedAt: observation.observedAt };
        if (reasons.length > 0) log("warn", "fx.fallback_source", { reason: reasons.join("; ").slice(0, 200), status: observation.label });
        this.lastFailure = undefined;
        return rate;
      } catch (error) {
        reasons.push(`${name}: ${error instanceof Error ? error.message : "failed"}`);
      }
    }
    const summary = reasons.join("; ").slice(0, 200);
    // Every source failed. The last good rate still prices quotes until it crosses the age limit, not after.
    const cached = this.fresh(now);
    if (cached) {
      if (this.lastFailure !== summary) log("warn", "fx.sources_failed", { reason: summary, action: "using_last_rate" });
      this.lastFailure = summary;
      return cached.rate;
    }
    if (this.lastFailure !== `none:${summary}`) log("error", "fx.unavailable", { reason: summary });
    this.lastFailure = `none:${summary}`;
    throw new FxRateUnavailableError(reasons, this.options.maxAgeMs / 60_000);
  }

  private async read(name: FxSourceName, now: Date): Promise<Observation> {
    const source = SOURCES[name];
    const response = await (this.options.fetch ?? fetch)(source.url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(this.options.timeoutMs ?? 5_000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const observation = source.parse(await response.json(), now);
    const age = now.getTime() - observation.observedAt.getTime();
    if (Number.isNaN(age) || age < -FUTURE_TOLERANCE_MS) throw new Error("observation time is not valid");
    if (age > this.options.maxAgeMs) throw new Error(`rate is ${Math.round(age / 60_000)} minutes old`);
    const reference = this.options.reference;
    if (reference) {
      const deviation = Math.abs(1 / observation.clpPerUsdc - reference.usdcPerClp) / reference.usdcPerClp;
      if (deviation > reference.maxDeviation) throw new Error(`rate is ${(deviation * 100).toFixed(0)} % away from the configured reference`);
    }
    return observation;
  }

  status(now = new Date()): FxStatus {
    const last = this.cached;
    return {
      mode: "live", sources: [...this.options.sources], maxAgeMinutes: this.options.maxAgeMs / 60_000,
      last: last ? { source: last.rate.source, observedAt: last.rate.observedAt, ageSeconds: Math.max(0, Math.round((now.getTime() - last.observedAt.getTime()) / 1_000)), clpPerUsdc: Number((1 / last.rate.usdcPerClp).toFixed(4)) } : null,
    };
  }
}

/** The provider a configuration describes: a live one when `fx.mode` is "live", the configured number otherwise. */
export function createFxProvider(config: SetarehConfig): FxRateProvider {
  const fx = config.fx;
  if (!fx || fx.mode === "fixed") return fixedFxProvider(config.usdcPerClp, config.fxSource);
  return new LiveFxProvider({
    sources: fx.sources, maxAgeMs: Math.min(fx.maxAgeMinutes, FX_MAX_AGE_MINUTES) * 60_000, refreshMs: fx.refreshSeconds * 1_000,
    reference: { usdcPerClp: config.usdcPerClp, maxDeviation: fx.maxDeviation },
  });
}
