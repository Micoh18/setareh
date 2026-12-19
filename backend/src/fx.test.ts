import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CommerceError, CommerceService } from "./commerce.js";
import { loadConfig, type SetarehConfig } from "./config.js";
import { SetarehDatabase } from "./db.js";
import { FxRateUnavailableError, LiveFxProvider, createFxProvider, fixedFxProvider, type FxRateProvider } from "./fx.js";
import { fxFetchDouble } from "./fx-double.test-support.js";

/** The CLP → USDC rate of a quote: where it comes from, how old it may be, and what the quote keeps of it. */

const MINUTE = 60_000;
const T0 = new Date("2027-01-05T15:00:00.000Z");
const at = (minutes: number) => new Date(T0.getTime() + minutes * MINUTE);
/** A Buda ticker: best bid, best ask (half a percent above the bid unless given) and a last trade that must never be used. */
const buda = (bid: string | null, ask: string | null = bid === null ? "1024.13" : (Number(bid) * 1.004).toFixed(2), last = "1500") => ({ body: { ticker: { market_id: "USDC-CLP", last_price: [last, "CLP"], ...(bid === null ? {} : { max_bid: [bid, "CLP"] }), ...(ask === null ? {} : { min_ask: [ask, "CLP"] }) } } });
const coingecko = (clp: number, updatedAt: Date) => ({ body: { "usd-coin": { clp, last_updated_at: Math.floor(updatedAt.getTime() / 1_000) } } });
const live = (fetch: typeof globalThis.fetch, extra: Partial<ConstructorParameters<typeof LiveFxProvider>[0]> = {}) => new LiveFxProvider({ sources: ["buda", "coingecko"], maxAgeMs: 15 * MINUTE, refreshMs: MINUTE, fetch, ...extra });

test("a live rate is the best bid of the USDC-CLP book, with its source and the time it was read", async () => {
  const net = fxFetchDouble(() => ({ "buda.com": buda("1020.12"), "coingecko.com": coingecko(1012.09, at(-1)) }));
  const rate = await live(net.fetch).current(T0);
  assert.equal(rate.usdcPerClp, 1 / 1020.12);
  assert.equal(rate.source, "buda:usdc-clp:max_bid");
  assert.equal(rate.observedAt, T0.toISOString());
  assert.deepEqual([...net.calls].sort(), ["buda.com", "coingecko.com"], "the second source is read too: it is what the first is checked against");
});

test("the last traded price is never used: a book without a bid or without an ask gives no rate from that source", async () => {
  for (const ticker of [buda(null), buda("1020", null), buda("0", "1024")]) {
    const alone = fxFetchDouble(() => ({ "buda.com": ticker }));
    await assert.rejects(live(alone.fetch, { sources: ["buda"] }).current(T0), (error: unknown) => {
      assert.ok(error instanceof FxRateUnavailableError);
      assert.match(error.reasons.join(" | "), /no bid or no ask/);
      return true;
    });
  }
  // With a second source, that one prices the quote, with its own time; the stale last price (1500) is nowhere.
  const net = fxFetchDouble(() => ({ "buda.com": buda(null), "coingecko.com": coingecko(1012.09, at(-2)) }));
  const rate = await live(net.fetch).current(T0);
  assert.equal(rate.source, "coingecko:usd-coin:clp");
  assert.equal(rate.usdcPerClp, 1 / 1012.09);
});

test("a wide or crossed order book is not a market price", async () => {
  // Bid and ask 10 % apart: one small order far from the market, or nobody on one side.
  const wide = fxFetchDouble(() => ({ "buda.com": buda("950", "1045") }));
  await assert.rejects(live(wide.fetch, { sources: ["buda"] }).current(T0), (error: unknown) => error instanceof FxRateUnavailableError && /bid and ask are 10\.0 % apart/.test(error.reasons.join()));
  const crossed = fxFetchDouble(() => ({ "buda.com": buda("1030", "1020") }));
  await assert.rejects(live(crossed.fetch, { sources: ["buda"] }).current(T0), (error: unknown) => error instanceof FxRateUnavailableError && /crossed/.test(error.reasons.join()));
});

test("two sources that disagree by more than 3 % price nothing, in either direction", async () => {
  // A bid pushed 8 % above the index would sell goods 8 % cheap; one 8 % below would overcharge the buyer.
  for (const bid of ["1093", "937"]) {
    const net = fxFetchDouble(() => ({ "buda.com": buda(bid), "coingecko.com": coingecko(1012, T0) }));
    await assert.rejects(live(net.fetch).current(T0), (error: unknown) => {
      assert.ok(error instanceof FxRateUnavailableError);
      assert.match(error.reasons.join(" | "), /buda:usdc-clp:max_bid and coingecko:usd-coin:clp are \d+\.\d % apart/);
      return true;
    });
  }
  // Within 3 % (the bid of an exchange and an index never match exactly) the first source prices the quote.
  const close = fxFetchDouble(() => ({ "buda.com": buda("1020.12"), "coingecko.com": coingecko(1012.09, T0) }));
  assert.equal((await live(close.fetch).current(T0)).source, "buda:usdc-clp:max_bid");
});

test("a rate is reused for a minute and read again after it; simultaneous quotes share one read", async () => {
  const net = fxFetchDouble(() => ({ "buda.com": buda("1020") }));
  const provider = live(net.fetch, { sources: ["buda"] });
  await Promise.all([provider.current(T0), provider.current(T0), provider.current(T0)]);
  assert.equal(net.calls.length, 1);
  await provider.current(at(0.5));
  assert.equal(net.calls.length, 1, "younger than the refresh interval: no new read");
  await provider.current(at(2));
  assert.equal(net.calls.length, 2);
});

test("the sources are not asked on every call, whatever the last read gave: an older fallback rate, a cached rate with everything down, or nothing", async () => {
  // Running on the fallback, whose own timestamp is already minutes old.
  const fallback = fxFetchDouble(() => ({ "buda.com": { status: 503 }, "coingecko.com": coingecko(1012, at(-5)) }));
  const onFallback = live(fallback.fetch);
  for (const seconds of [0, 5, 20, 40, 59]) await onFallback.current(new Date(T0.getTime() + seconds * 1_000));
  assert.equal(fallback.calls.length, 2, "one read of each source in a minute, not one per call");

  // Nothing usable at all: each caller is refused at once, and the sources are tried again only every ten seconds.
  const down = fxFetchDouble(() => ({ "buda.com": { fail: "down" }, "coingecko.com": { status: 429 } }));
  const none = live(down.fetch);
  for (const seconds of [0, 1, 2, 9]) await assert.rejects(none.current(new Date(T0.getTime() + seconds * 1_000)), FxRateUnavailableError);
  assert.equal(down.calls.length, 2);
  await assert.rejects(none.current(new Date(T0.getTime() + 11_000)), FxRateUnavailableError);
  assert.equal(down.calls.length, 4);
});

test("when the first source fails the fallback answers, with its own observation time", async () => {
  const updated = at(-3);
  const net = fxFetchDouble(() => ({ "buda.com": { status: 503 }, "coingecko.com": coingecko(1012.09, updated) }));
  const rate = await live(net.fetch).current(T0);
  assert.equal(rate.source, "coingecko:usd-coin:clp");
  assert.equal(rate.observedAt, updated.toISOString(), "the time is the source's, not ours");
  assert.equal(rate.usdcPerClp, 1 / 1012.09);
});

test("an older observation from the fallback never replaces a newer rate already known", async () => {
  let budaUp = true;
  const net = fxFetchDouble(() => ({ "buda.com": budaUp ? buda("1020") : { fail: "down" }, "coingecko.com": budaUp ? { status: 500 } : coingecko(1012, at(-12)) }));
  const provider = live(net.fetch);
  const first = await provider.current(T0);
  budaUp = false;
  // Two minutes later only the fallback answers, with an observation from twelve minutes before the first read.
  assert.deepEqual(await provider.current(at(2)), first, "the newer rate is kept");
  assert.equal(provider.status(at(2)).last?.observedAt, T0.toISOString());
});

test("after a fallback read with an older timestamp, a blackout still leaves the newer rate usable until its own 15 minutes", async () => {
  let phase: "buda" | "fallback" | "down" = "buda";
  const net = fxFetchDouble(() => phase === "buda" ? { "buda.com": buda("1020"), "coingecko.com": { status: 500 } } : phase === "fallback" ? { "buda.com": { fail: "down" }, "coingecko.com": coingecko(1012, at(-12)) } : { "buda.com": { fail: "down" }, "coingecko.com": { fail: "down" } });
  const provider = live(net.fetch);
  const first = await provider.current(T0);
  phase = "fallback";
  await provider.current(at(2));
  phase = "down";
  // The fallback's observation would be 16 minutes old by now; the rate read at T0 is 4.
  assert.deepEqual(await provider.current(at(4)), first);
  assert.deepEqual(await provider.current(at(14.5)), first);
  await assert.rejects(provider.current(at(15.5)), FxRateUnavailableError);
});

test("a source whose rate is already older than 15 minutes is not used", async () => {
  const net = fxFetchDouble(() => ({ "buda.com": { fail: "network down" }, "coingecko.com": coingecko(1012.09, at(-16)) }));
  await assert.rejects(live(net.fetch).current(T0), (error: unknown) => {
    assert.ok(error instanceof FxRateUnavailableError);
    assert.equal(error.maxAgeMinutes, 15);
    assert.match(error.reasons.join(" | "), /buda: network down/);
    assert.match(error.reasons.join(" | "), /coingecko: rate is 16 minutes old/);
    return true;
  });
});

test("with every source down the last good rate prices quotes until it is 15 minutes old, and not one minute more", async () => {
  let up = true;
  const net = fxFetchDouble(() => (up ? { "buda.com": buda("1020"), "coingecko.com": coingecko(1015, T0) } : { "buda.com": { fail: "down" }, "coingecko.com": { status: 429 } }));
  const provider = live(net.fetch);
  const first = await provider.current(T0);
  up = false;
  const kept = await provider.current(at(14));
  assert.deepEqual(kept, first, "14 minutes old: still the same rate, with its original time");
  assert.equal(provider.status(at(14)).last?.ageSeconds, 14 * 60);
  await assert.rejects(provider.current(at(15.5)), FxRateUnavailableError);
  up = true;
  assert.equal((await provider.current(at(16))).observedAt, at(16).toISOString(), "it recovers as soon as the sources answer");
});

test("a rate far from the configured reference is discarded as a source error, the same distance up and down", async () => {
  const reference = { usdcPerClp: 0.001, maxDeviation: 0.25 };
  const only = (bid: string) => live(fxFetchDouble(() => ({ "buda.com": buda(bid) })).fetch, { sources: ["buda"], reference }).current(T0);
  // 1000 CLP per USDC is the reference: 25 % away is 800 or 1250, not 1333.
  await assert.rejects(only("100"), /No CLP\/USDC rate/);
  await assert.rejects(only("1300"), /No CLP\/USDC rate/, "30 % more pesos per USDC would sell goods 23 % cheap");
  await assert.rejects(only("770"), /No CLP\/USDC rate/);
  assert.equal((await only("1240")).usdcPerClp, 1 / 1240);
  assert.equal((await only("810")).usdcPerClp, 1 / 810);
  // An absurd answer from one source does not stop the other from pricing the quote.
  const net = fxFetchDouble(() => ({ "buda.com": buda("100"), "coingecko.com": coingecko(1010, T0) }));
  assert.equal((await live(net.fetch, { reference }).current(T0)).source, "coingecko:usd-coin:clp");
});

test("malformed answers, zero prices and times in the future are refused", async () => {
  for (const answer of [{ body: { ticker: {} } }, buda("0", "0"), buda("abc", "-1"), { body: "not json at all" }]) {
    const net = fxFetchDouble(() => ({ "buda.com": answer }));
    await assert.rejects(live(net.fetch, { sources: ["buda"] }).current(T0), FxRateUnavailableError);
  }
  const future = fxFetchDouble(() => ({ "coingecko.com": coingecko(1010, at(10)) }));
  await assert.rejects(live(future.fetch, { sources: ["coingecko"] }).current(T0), FxRateUnavailableError);
});

function commerceFixture(fx: FxRateProvider, total = "10000.00", shopifyDelayMs = 0) {
  const directory = mkdtempSync(join(tmpdir(), "setareh-fx-"));
  const database = new SetarehDatabase(join(directory, "test.db"));
  const calls = { createDraftOrder: 0, deleteDraftOrder: 0 };
  const config: SetarehConfig = { databasePath: join(directory, "test.db"), merchantName: "Tienda piloto", agentAuth: "off", stellarNetwork: "stellar:testnet", stellarAsset: "USDC", stellarMerchantAddress: "GTEST", facilitatorUrl: "https://example.test", maxQuoteUsdc: 30, quoteTtlMinutes: 10, usdcPerClp: 0.001 };
  const variant = { id: "gid://shopify/ProductVariant/1", title: "Default Title", sku: null, price: total, inventoryQuantity: 5, inventoryPolicy: "DENY", availableForSale: true, product: { id: "gid://shopify/Product/1", title: "Producto", handle: "producto", status: "ACTIVE" } };
  const service = new CommerceService(config, database, {
    domain: "tienda-piloto.myshopify.com",
    getVariant: async () => variant, searchVariants: async () => [variant],
    deleteDraftOrder: async () => { calls.deleteDraftOrder += 1; },
    createDraftOrder: async () => { calls.createDraftOrder += 1; if (shopifyDelayMs) await new Promise((resolve) => setTimeout(resolve, shopifyDelayMs)); return { id: "gid://shopify/DraftOrder/1", name: "#D1", totalPrice: total, currencyCode: "CLP" }; },
  } as any, undefined, fx);
  const input = { merchantId: "tienda-piloto", items: [{ variantId: variant.id, quantity: 1 }], email: "buyer@example.com", shippingAddress: { address1: "Calle 1", city: "Temuco", country: "CL", zip: "4780000", firstName: "Ana", lastName: "Díaz" }, userConfirmed: true as const };
  return { service, database, calls, input, close: () => { database.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test("a quote keeps the rate it was priced with, its source and its time, and its amount is reproducible from them", async () => {
  const net = fxFetchDouble(() => ({ "buda.com": buda("1020.12"), "coingecko.com": coingecko(1012.09, new Date()) }));
  const run = commerceFixture(live(net.fetch));
  try {
    const before = Date.now();
    const quote = await run.service.createQuote(run.input);
    const stored = run.database.getQuote(quote.quoteId)!;
    assert.equal(stored.fxSource, "buda:usdc-clp:max_bid");
    assert.ok(stored.fxObservedAt && new Date(stored.fxObservedAt).getTime() >= before - 1_000, "the observation time is stored");
    assert.equal(stored.totalUsdc, (10_000 * Number(stored.fxRate)).toFixed(7), "total in CLP × the stored rate is the amount");
    assert.equal(stored.totalUsdc, (10_000 / 1020.12).toFixed(7));
    assert.deepEqual(quote.exchangeRate, { base: "CLP", usdcPerClp: stored.fxRate, clpPerUsdc: "1020.1200", source: "buda:usdc-clp:max_bid", observedAt: stored.fxObservedAt, maxAgeMinutes: 15 });
    assert.equal(quote.payment.amount, stored.totalUsdc);
    const catalog = await run.service.searchCatalog("tienda-piloto", "", 5);
    assert.equal(catalog.products[0].variant.estimatedUsdc, (10_000 / 1020.12).toFixed(2), "the catalog estimate uses the same rate");
  } finally { run.close(); }
});

test("with no rate newer than 15 minutes no quote is created and nothing is left in Shopify; the catalog still answers", async () => {
  const net = fxFetchDouble(() => ({ "buda.com": { fail: "down" }, "coingecko.com": { status: 500 } }));
  const run = commerceFixture(live(net.fetch));
  try {
    await assert.rejects(run.service.createQuote(run.input), (error: unknown) => {
      assert.ok(error instanceof CommerceError);
      assert.equal(error.code, "fx_rate_unavailable");
      assert.equal(error.httpStatus, 503);
      assert.equal(error.details?.maxAgeMinutes, 15);
      assert.match(String(error.details?.meaning), /No se cobró nada/);
      return true;
    });
    assert.equal(run.calls.createDraftOrder, 0, "refused before any draft order");
    assert.deepEqual(run.database.countQuotesByStatus(), {});
    const catalog = await run.service.searchCatalog("tienda-piloto", "", 5);
    assert.equal(catalog.products[0].variant.estimatedUsdc, null, "prices are shown without an estimate");
    assert.equal(catalog.products[0].variant.currency, "CLP");
  } finally { run.close(); }
});

test("a rate that crosses the age limit while Shopify is answering creates no quote, and its draft is removed", async () => {
  // A live provider with a 40 ms limit and a Shopify that takes 120 ms: the rate was fresh when read and is not when the quote would be written.
  const provider: FxRateProvider = { live: true, maxAgeMs: 40, current: async (now = new Date()) => ({ usdcPerClp: 0.001, source: "double:usdc-clp", observedAt: now.toISOString() }), status: () => ({ mode: "live", sources: ["double"], maxAgeMinutes: 40 / 60_000, last: null }) };
  const run = commerceFixture(provider, "10000.00", 120);
  try {
    await assert.rejects(run.service.createQuote(run.input), (error: unknown) => error instanceof CommerceError && error.code === "fx_rate_unavailable" && error.httpStatus === 503);
    assert.equal(run.calls.createDraftOrder, 1);
    assert.equal(run.calls.deleteDraftOrder, 1, "the draft made for the refused quote does not stay in the store");
    assert.deepEqual(run.database.countQuotesByStatus(), {});
  } finally { run.close(); }
});

test("a configured rate still prices testnet quotes and says it has no observation time", async () => {
  const run = commerceFixture(fixedFxProvider(0.001));
  try {
    const quote = await run.service.createQuote(run.input);
    assert.equal(quote.payment.amount, "10.0000000");
    assert.equal(quote.exchangeRate.source, "configured_demo_rate");
    assert.equal(quote.exchangeRate.observedAt, null);
    assert.equal(run.database.getQuote(quote.quoteId)?.fxObservedAt, null);
  } finally { run.close(); }
});

test("configuration: fixed by default, live on request, and the 15-minute limit can be lowered but not raised", () => {
  const keys = ["SETAREH_FX_MODE", "SETAREH_FX_SOURCES", "SETAREH_FX_MAX_AGE_MINUTES", "SETAREH_FX_MAX_DEVIATION", "SETAREH_USDC_PER_CLP", "STELLAR_MERCHANT_ADDRESS", "STELLAR_NETWORK"];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const set = (values: Record<string, string | undefined>) => { for (const key of keys) delete process.env[key]; Object.assign(process.env, { SETAREH_USDC_PER_CLP: "0.001", STELLAR_MERCHANT_ADDRESS: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5" }); for (const [key, value] of Object.entries(values)) if (value !== undefined) process.env[key] = value; };
  try {
    set({});
    assert.equal(loadConfig().fx?.mode, "fixed");
    assert.equal(createFxProvider(loadConfig()).live, false);
    set({ SETAREH_FX_MODE: "live" });
    assert.deepEqual(loadConfig().fx, { mode: "live", sources: ["buda", "coingecko"], maxAgeMinutes: 15, refreshSeconds: 60, maxDeviation: 0.25 });
    assert.equal(createFxProvider(loadConfig()).live, true);
    set({ SETAREH_FX_MODE: "live", SETAREH_FX_MAX_AGE_MINUTES: "5", SETAREH_FX_SOURCES: "coingecko" });
    assert.equal(loadConfig().fx?.maxAgeMinutes, 5);
    assert.deepEqual(loadConfig().fx?.sources, ["coingecko"]);
    set({ SETAREH_FX_MAX_AGE_MINUTES: "30" });
    assert.throws(() => loadConfig(), /cannot be more than 15/);
    set({ SETAREH_FX_MODE: "sometimes" });
    assert.throws(() => loadConfig(), /fixed or live/);
    set({ SETAREH_FX_SOURCES: "buda,elsewhere" });
    assert.throws(() => loadConfig(), /one or more of: buda, coingecko/);
  } finally {
    for (const key of keys) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
  }
});
