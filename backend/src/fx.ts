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
  /** The oldest a rate may be when a quote is created with it; null for a fixed rate, which has no age. */
  readonly maxAgeMs: number | null;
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

/** How far apart the two sides of the order book, or two sources, may be before the rate is not trusted (3 %). */
export const FX_MAX_SPREAD = 0.03;

/** How far `a` is from `b`, as a fraction, measured the same way in both directions (1000 vs 1250 and 1250 vs 1000 are both 0.25). */
const apart = (a: number, b: number) => Math.max(a, b) / Math.min(a, b) - 1;

/**
 * Public, key-less sources.
 *
 * buda: the USDC-CLP order book of Buda.com, a Chilean exchange. The rate is the best bid: what the store
 * would actually receive in pesos for each USDC if it sold them now, so the store is not left short by the
 * spread. The ticker carries no timestamp; the observation time is when it was read. Both sides of the book
 * must be there and close to each other: a best bid cannot sit above the best ask, so the ask bounds how far
 * one small order can push the rate up, and a wide book means the bid is not a market price. The last traded
 * price is never used: it has no time, and a trade from yesterday would be stamped as observed now.
 *
 * coingecko: an aggregated USDC price in CLP with its own `last_updated_at`. It is an index, not a price
 * someone can trade at: it prices quotes only when buda cannot, and otherwise it is the second opinion buda's
 * answer is checked against.
 */
const SOURCES: Record<FxSourceName, SourceDefinition> = {
  buda: {
    url: "https://www.buda.com/api/v2/markets/usdc-clp/ticker",
    parse(body, fetchedAt) {
      const ticker = (body as { ticker?: { max_bid?: unknown[]; min_ask?: unknown[] } } | undefined)?.ticker;
      const bid = positive(ticker?.max_bid?.[0]);
      const ask = positive(ticker?.min_ask?.[0]);
      if (bid === undefined || ask === undefined) throw new Error("the order book has no bid or no ask");
      if (bid > ask) throw new Error("the order book is crossed");
      if (apart(bid, ask) > FX_MAX_SPREAD) throw new Error(`bid and ask are ${(apart(bid, ask) * 100).toFixed(1)} % apart`);
      return { clpPerUsdc: bid, observedAt: fetchedAt, label: "buda:usdc-clp:max_bid" };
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
    maxAgeMs: null,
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
   * Sanity band: a live rate further than `maxDeviation` (0.25 = 25 %) from the configured reference, in
   * either direction, is discarded as a source error instead of pricing a quote far too cheap or too dear.
   */
  reference?: { usdcPerClp: number; maxDeviation: number };
  /** Two sources that both answer must be within this fraction of each other (FX_MAX_SPREAD by default), or neither is used. */
  maxSourceSpread?: number;
  fetch?: typeof fetch;
};

/** A clock a minute ahead of ours is tolerated; a rate "observed" further in the future is a broken source. */
const FUTURE_TOLERANCE_MS = 60_000;
/** After a read in which no source was usable, the sources are not asked again for this long. */
const RETRY_AFTER_FAILURE_MS = 10_000;

export class LiveFxProvider implements FxRateProvider {
  readonly live = true;
  readonly maxAgeMs: number;
  private cached?: { rate: FxRate; observedAt: Date };
  private inflight?: Promise<FxRate>;
  /** The sources are not read again before this instant, whatever the outcome of the last read was. */
  private nextReadAt = 0;
  private lastReasons: string[] = [];
  private lastLogged?: string;

  constructor(private readonly options: LiveFxOptions) {
    if (options.sources.length === 0) throw new Error("A live exchange rate needs at least one source.");
    this.maxAgeMs = options.maxAgeMs;
  }

  private fresh(now: Date) {
    return this.cached && now.getTime() - this.cached.observedAt.getTime() <= this.options.maxAgeMs ? this.cached : undefined;
  }

  async current(now = new Date()): Promise<FxRate> {
    if (now.getTime() < this.nextReadAt) {
      // Read moments ago: the answer stands, good or bad. Neither every quote nor every catalog search asks the sources.
      const cached = this.fresh(now);
      if (cached) return cached.rate;
      throw new FxRateUnavailableError(this.lastReasons, this.options.maxAgeMs / 60_000);
    }
    // Simultaneous quotes share one read of the sources.
    this.inflight ??= this.refresh(now).finally(() => { this.inflight = undefined; });
    return this.inflight;
  }

  private logOnce(level: "warn" | "error", event: string, fields: Record<string, unknown>) {
    const key = `${event}:${JSON.stringify(fields)}`;
    if (this.lastLogged !== key) log(level, event, fields);
    this.lastLogged = key;
  }

  private async refresh(now: Date): Promise<FxRate> {
    // Every source is read, not only the first: the second one is what tells a manipulated or broken answer apart.
    const answers = await Promise.all(this.options.sources.map(async (name) => {
      try { return { name, observation: await this.read(name, now) }; } catch (error) { return { name, reason: error instanceof Error ? error.message : "failed" }; }
    }));
    const usable = answers.flatMap((answer) => ("observation" in answer && answer.observation ? [answer.observation] : []));
    const reasons = answers.flatMap((answer) => ("reason" in answer ? [`${answer.name}: ${answer.reason}`] : []));
    const maxSpread = this.options.maxSourceSpread ?? FX_MAX_SPREAD;
    for (const other of usable.slice(1)) {
      const spread = apart(usable[0].clpPerUsdc, other.clpPerUsdc);
      if (spread > maxSpread) {
        // Nothing says which of the two is right, so neither prices a quote.
        reasons.push(`${usable[0].label} and ${other.label} are ${(spread * 100).toFixed(1)} % apart`);
        usable.length = 0;
        break;
      }
    }
    const summary = reasons.join("; ").slice(0, 200);
    this.lastReasons = reasons;
    const chosen = usable[0];
    if (chosen) {
      this.nextReadAt = now.getTime() + this.options.refreshMs;
      // An older observation (the fallback's own timestamp can be minutes behind) never replaces a newer one.
      if (!this.cached || chosen.observedAt.getTime() >= this.cached.observedAt.getTime()) {
        this.cached = { rate: { usdcPerClp: 1 / chosen.clpPerUsdc, source: chosen.label, observedAt: chosen.observedAt.toISOString() }, observedAt: chosen.observedAt };
      }
      if (reasons.length > 0) this.logOnce("warn", "fx.source_failed", { reason: summary, status: chosen.label });
      else this.lastLogged = undefined;
      const kept = this.fresh(now);
      if (kept) return kept.rate;
    }
    this.nextReadAt = now.getTime() + Math.min(this.options.refreshMs, RETRY_AFTER_FAILURE_MS);
    // No usable answer. The last good rate still prices quotes until it crosses the age limit, not after.
    const cached = this.fresh(now);
    if (cached) {
      this.logOnce("warn", "fx.sources_failed", { reason: summary, action: "using_last_rate" });
      return cached.rate;
    }
    this.logOnce("error", "fx.unavailable", { reason: summary });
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
      const deviation = apart(1 / observation.clpPerUsdc, reference.usdcPerClp);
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
