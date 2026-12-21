import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { importCatalog } from "./catalog-import.js";
import { confirmingChain } from "./chain-double.test-support.js";
import { CommerceError, CommerceService } from "./commerce.js";
import type { SetarehConfig } from "./config.js";
import { SetarehDatabase } from "./db.js";
import { liveFxDouble } from "./fx-double.test-support.js";
import { createHttpApp } from "./http.js";
import { captureLogs } from "./log.js";
import { SETUP_PATH, createSetupLink } from "./merchant-setup.js";
import { listNativeOrders, parseSince, showNativeOrder } from "./native-orders.js";
import { createNativeDirectory, nativeOrderNumber } from "./native-store.js";
import { assertQuoteOnShopify, reconcileStuckQuotes } from "./operations.js";
import { reconcilePaymentCommand } from "./payment-reconciliation.js";
import { runSettlementTick } from "./settlement-worker.js";
import { SHOPIFY_REQUIRED_SCOPES } from "./shopify-oauth.js";
import { composeDirectories } from "./store-platform.js";
import { createStoreRuntime, shopifyConfigured, verifyStore } from "./store-runtime.js";

/**
 * Operating a native store: an instance that starts with no Shopify variable, the operator's checks and
 * reconciliation commands, the orders the store reads, and what happens to the buyer data a draft holds.
 */

const backendDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const STORE = "feria-temuco";
const RATE = 0.001;
const TRANSACTION = "a1".repeat(32);
const CATALOG = ["sku,product,variant,price_clp,stock,policy,image_url,status", "GATO-AZUL,Gato mago,Azul,5000,5,DENY,,active", "TAZA-01,Taza de greda,,12990,,,,"].join("\n");
const address = { address1: "Calle Los Aromos 123", address2: "Depto 4", city: "Temuco", province: "Araucanía", country: "CL", zip: "4780000", firstName: "Ana", lastName: "Díaz", phone: "+56911112222" };
const buyer = { email: "ana.diaz@example.com", shippingAddress: address, userConfirmed: true as const };
const minute = 60_000;
const day = 24 * 60 * minute;
/** Variables a developer's backend/.env may define; set empty they stay empty, so a spawned command runs as in a native-only deployment. */
const NO_SHOPIFY = { SHOPIFY_STORE_DOMAIN: "", SHOPIFY_CLIENT_ID: "", SHOPIFY_CLIENT_SECRET: "", SHOPIFY_AUTH_MODE: "", SHOPIFY_APPS: "", STELLAR_MERCHANT_ADDRESS: "", SETAREH_TOKEN_ENCRYPTION_KEY: "", SETAREH_BASE_URL: "", SETAREH_PUBNET: "", SETAREH_FX_MODE: "fixed", SETAREH_USDC_PER_CLP: String(RATE) };

/** A native-only service over a temporary database, with an active store and its catalog. */
function harness() {
  const directory = mkdtempSync(join(tmpdir(), "setareh-native-ops-"));
  const lines: string[] = [];
  const restoreLogs = captureLogs((line) => lines.push(line));
  const databasePath = join(directory, "setareh.db");
  const database = new SetarehDatabase(databasePath);
  const payout = Keypair.random().publicKey();
  database.createNativeMerchant({ id: STORE, name: "Feria de Temuco" });
  database.completeMerchantSetup({ shopDomain: STORE, name: "Feria de Temuco", stellarRecipient: payout, maxOrderUsdc: 50, maxDayUsdc: 500 });
  assert.ok(importCatalog(database, STORE, CATALOG).ok);
  const config: SetarehConfig = { databasePath, merchantName: "unused", agentAuth: "off", stellarNetwork: "stellar:testnet", stellarAsset: "USDC", stellarMerchantAddress: "", facilitatorUrl: "http://127.0.0.1:9", maxQuoteUsdc: 30, quoteTtlMinutes: 10, usdcPerClp: RATE, verification: { attempts: 2, delayMs: 10 } };
  const native = createNativeDirectory(database);
  const stores = composeDirectories({ native });
  const service = new CommerceService(config, database, stores, confirmingChain(payout, 100_000_000n), liveFxDouble(RATE));
  const merchant = () => database.getMerchant(STORE)!;
  const store = native.clientFor(merchant());
  const variantOf = (sku: string) => database.listNativeVariants(STORE).find((variant) => variant.sku === sku)!;
  /** A quote for 2 × GATO-AZUL: 10 000 CLP, 10 USDC. */
  const quote = async (quantity = 2) => {
    const created = await service.createQuote({ merchantId: STORE, items: [{ variantId: variantOf("GATO-AZUL").id, quantity }], ...buyer });
    return { id: created.quoteId, draftId: created.shopifyDraftOrder.id };
  };
  /** Takes a quote to a settled, network-verified payment without the HTTP layer; `hash` is the transaction that paid it. */
  const settle = (quoteId: string, hash = TRANSACTION) => {
    service.getPayableQuote(quoteId);
    service.markPaymentSubmitted(quoteId, {});
    database.recordPaymentSettled({ quoteId, network: "stellar:testnet", asset: "USDC", amount: database.getQuote(quoteId)!.totalUsdc, payTo: payout, paymentPayloadHash: "test", transactionHash: hash, receipt: { transaction: hash } });
    database.recordPaymentVerification(quoteId, { verdict: "verified" }, new Date().toISOString());
  };
  const order = async (hash = TRANSACTION) => {
    const created = await quote();
    settle(created.id, hash);
    const placed = await service.placePaidOrder(created.id, true);
    return { ...created, name: placed.shopifyOrder.name, orderId: placed.shopifyOrder.id };
  };
  /** Rewrites when things happened, which no public method does: tests of time-based rules need a past. */
  const raw = (sql: string, ...params: Array<string | number>) => { const handle = new DatabaseSync(databasePath); try { handle.prepare(sql).run(...params); } finally { handle.close(); } };
  const close = () => { database.close(); restoreLogs(); rmSync(directory, { recursive: true, force: true }); };
  return { directory, databasePath, database, config, service, stores, store, payout, merchant, variantOf, quote, settle, order, raw, lines, close };
}

const command = (script: string, databasePath: string, args: string[], env: Record<string, string> = {}) => spawnSync(process.execPath, ["./node_modules/tsx/dist/cli.mjs", `src/${script}`, ...args], {
  cwd: backendDirectory, encoding: "utf8", timeout: 120_000, env: { ...process.env, ...NO_SHOPIFY, SETAREH_DATABASE_PATH: databasePath, ...env },
});

/** Runs `work` with the Shopify variables of this process removed, and puts them back. */
async function withoutShopify<T>(work: () => T | Promise<T>): Promise<T> {
  const names = Object.keys(NO_SHOPIFY).filter((name) => name.startsWith("SHOPIFY_"));
  const saved = names.map((name) => [name, process.env[name]] as const);
  for (const name of names) delete process.env[name];
  try { return await work(); } finally { for (const [name, value] of saved) if (value === undefined) delete process.env[name]; else process.env[name] = value; }
}

// ----- Starting without Shopify -----

test("with no SHOPIFY_* variable the runtime serves native stores, and a store on Shopify is refused when it is used", async () => {
  const run = harness();
  try {
    await withoutShopify(async () => {
      assert.equal(shopifyConfigured(), false);
      const runtime = createStoreRuntime(run.database, undefined);
      assert.equal(runtime.shopify, undefined);
      assert.equal(runtime.stores.clientFor(run.merchant()).kind, "native");

      // A store on Shopify left in this database does not stop the service from being built.
      run.database.registerInstalledMerchant("tienda-antigua.myshopify.com");
      run.database.completeMerchantSetup({ shopDomain: "tienda-antigua.myshopify.com", name: "Tienda antigua", stellarRecipient: Keypair.random().publicKey(), maxOrderUsdc: 10, maxDayUsdc: 20 });
      const service = new CommerceService(run.config, run.database, runtime.stores, confirmingChain(run.payout, 100_000_000n), liveFxDouble(RATE));
      assert.equal(service.environmentMerchantId, undefined, "no environment store is registered");
      assert.equal((await service.searchCatalog(STORE, "gato", 5)).products.length, 1, "the native store sells");
      await assert.rejects(service.searchCatalog("tienda-antigua", "", 5), (error: unknown) => error instanceof CommerceError && error.code === "store_platform_not_configured" && error.httpStatus === 503 && /no Shopify configuration/.test(error.message));

      const server = createHttpApp(service).listen(0, "127.0.0.1");
      const base = await new Promise<string>((done) => server.on("listening", () => { const at = server.address(); assert.ok(at && typeof at !== "string"); done(`http://127.0.0.1:${at.port}`); }));
      try {
        const refused = await fetch(`${base}/v1/catalog?merchantId=tienda-antigua`);
        assert.equal(refused.status, 503);
        assert.equal(((await refused.json()) as { error: { code: string } }).error.code, "store_platform_not_configured");
        assert.equal((await fetch(`${base}/v1/catalog?merchantId=${STORE}`)).status, 200);
      } finally { await new Promise<void>((done) => server.close(() => done())); }
    });
    assert.equal(shopifyConfigured({ SHOPIFY_STORE_DOMAIN: "tienda.myshopify.com" }), true, "any Shopify variable means Shopify is expected, complete");
    assert.equal(shopifyConfigured({ SHOPIFY_API_VERSION: "2026-10" }), false);
  } finally { run.close(); }
});

test("the service process starts with no SHOPIFY_* variable and serves a native store and its setup page", async () => {
  const run = harness();
  const link = createSetupLink(run.database, STORE, Date.now(), SETUP_PATH);
  const facilitator = createServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify(request.url === "/supported" ? { kinds: [{ x402Version: 2, scheme: "exact", network: "stellar:testnet", extra: { areFeesSponsored: true } }], extensions: [], signers: {} } : {}));
  });
  await new Promise<void>((done) => facilitator.listen(0, "127.0.0.1", done));
  const facilitatorAddress = facilitator.address();
  assert.ok(facilitatorAddress && typeof facilitatorAddress !== "string");
  // A port that was free a moment ago; the service is told to use it.
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const probeAddress = probe.address();
  assert.ok(probeAddress && typeof probeAddress !== "string");
  const port = probeAddress.port;
  await new Promise<void>((done) => probe.close(() => done()));

  let stderr = "";
  const child = spawn(process.execPath, ["./node_modules/tsx/dist/cli.mjs", "src/index.ts"], {
    cwd: backendDirectory, stdio: ["ignore", "ignore", "pipe"],
    env: { ...process.env, ...NO_SHOPIFY, SETAREH_DATABASE_PATH: run.databasePath, SETAREH_TRANSPORT: "http", PORT: String(port), SETAREH_HTTP_HOST: "127.0.0.1", SETAREH_AGENT_AUTH: "off", X402_FACILITATOR_URL: `http://127.0.0.1:${facilitatorAddress.port}`, STELLAR_RPC_URL: "", STELLAR_HORIZON_URL: "" },
  });
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  const exited = new Promise<number | null>((done) => child.on("exit", (code) => done(code)));
  const base = `http://127.0.0.1:${port}`;
  try {
    let health: Response | undefined;
    for (let attempt = 0; attempt < 150 && !health && child.exitCode === null; attempt += 1) {
      health = await fetch(`${base}/health`).catch(() => undefined);
      if (!health) await new Promise((done) => setTimeout(done, 200));
    }
    assert.ok(health, `the service did not start without Shopify:\n${stderr.slice(-2_000)}`);
    assert.equal(health.status, 200);
    const body = (await health.json()) as { ok: boolean; stores: Array<{ name: string; selling: boolean }> };
    assert.deepEqual({ ok: body.ok, stores: body.stores.map((store) => [store.name, store.selling]) }, { ok: true, stores: [["Feria de Temuco", true]] });
    assert.match(stderr, /"event":"server\.listening".*"authMode":"shopify_not_configured".*"oauthRoutes":"disabled"/);

    const catalog = await fetch(`${base}/v1/catalog?merchantId=${STORE}&query=gato`);
    assert.equal(catalog.status, 200);
    assert.equal(((await catalog.json()) as { products: unknown[] }).products.length, 1);
    const setup = await fetch(`${base}${link}`);
    assert.equal(setup.status, 200, "the setup page is served without Shopify OAuth");
    assert.doesNotMatch(await setup.text(), /shopify/i);
    assert.equal((await fetch(`${base}/shopify/install?shop=x.myshopify.com`)).status, 404);
  } finally {
    child.kill();
    await exited;
    await new Promise<void>((done) => facilitator.close(() => done()));
    run.close();
  }
});

test("doctor asks for no Shopify variable in a native-only deployment, and for all of them once one is set", () => {
  const run = harness();
  try {
    const nativeOnly = command("doctor.ts", run.databasePath, []);
    assert.equal(nativeOnly.status, 0, nativeOnly.stdout + nativeOnly.stderr);
    const report = JSON.parse(nativeOnly.stdout) as Record<string, unknown>;
    assert.deepEqual({ ok: report.ok, shopifyAuthMode: report.shopifyAuthMode, merchantAddressConfigured: report.merchantAddressConfigured }, { ok: true, shopifyAuthMode: "shopify_not_configured", merchantAddressConfigured: false });

    const partial = command("doctor.ts", run.databasePath, [], { SHOPIFY_STORE_DOMAIN: "tienda.myshopify.com" });
    assert.equal(partial.status, 1);
    assert.deepEqual((JSON.parse(partial.stdout) as { missing: string[] }).missing, ["SHOPIFY_CLIENT_ID", "SHOPIFY_CLIENT_SECRET", "STELLAR_MERCHANT_ADDRESS"], "a half-configured Shopify is still an error");
  } finally { run.close(); }
});

// ----- doctor --verify and reconciliation -----

test("doctor's store check reads a native store's catalog, drafts and orders instead of Shopify scopes", async () => {
  const run = harness();
  try {
    await run.order();
    await run.quote(1);
    const checkRecipient = async (recipient: string) => (recipient === run.payout ? { ok: true as const } : { ok: false as const, reason: "account_not_found" as const });
    const input = { config: run.config, db: run.database, stores: run.stores, checkRecipient };
    const checked = await verifyStore({ ...input, merchant: run.merchant() });
    assert.deepEqual(checked, { verified: { native: true, sampleVariants: 1, catalogVariants: 2, activeVariants: 2, openDrafts: 1, orders: 1, payoutAccountTrustsUsdc: true, capsSet: true }, warnings: [] });
    assert.doesNotMatch(JSON.stringify(checked), /ana\.diaz|Aromos/, "nothing about a buyer");

    // The payout account is still checked on the network, as for any store.
    run.database.completeMerchantSetup({ shopDomain: STORE, name: "Feria de Temuco", stellarRecipient: Keypair.random().publicKey(), maxOrderUsdc: 50, maxDayUsdc: 500 });
    await assert.rejects(verifyStore({ ...input, merchant: run.merchant() }), /payout account on stellar:testnet: account_not_found/);

    // An active store with nothing to sell is a warning, not a failure: its payments would still work.
    run.database.createNativeMerchant({ id: "sin-catalogo", name: "Sin catálogo" });
    run.database.completeMerchantSetup({ shopDomain: "sin-catalogo", name: "Sin catálogo", stellarRecipient: run.payout, maxOrderUsdc: 5, maxDayUsdc: 5 });
    const empty = await verifyStore({ ...input, merchant: run.database.getMerchant("sin-catalogo")! });
    assert.deepEqual(empty.verified, { native: true, sampleVariants: 0, catalogVariants: 0, activeVariants: 0, openDrafts: 0, orders: 0, payoutAccountTrustsUsdc: true, capsSet: true });
    assert.match(empty.warnings.join(" "), /sin-catalogo: the store is active but its catalog has no active variant/);

    // A Shopify store is checked as before: it answers, and it grants every scope.
    run.database.registerInstalledMerchant("tienda-shopify.myshopify.com");
    run.database.completeMerchantSetup({ shopDomain: "tienda-shopify.myshopify.com", name: "Tienda Shopify", stellarRecipient: run.payout, maxOrderUsdc: 5, maxDayUsdc: 5 });
    const shopifyClient = (scopes: readonly string[]) => ({ kind: "shopify", searchVariants: async () => [{}], getAccessScopes: async () => [...scopes] });
    const withShopify = (scopes: readonly string[]) => composeDirectories({ native: createNativeDirectory(run.database), shopify: { clientFor: () => shopifyClient(scopes) as any } });
    const shopify = run.database.getMerchant("tienda-shopify")!;
    assert.deepEqual((await verifyStore({ ...input, stores: withShopify(SHOPIFY_REQUIRED_SCOPES), merchant: shopify })).verified, { shopify: true, sampleVariants: 1, requiredScopes: true, payoutAccountTrustsUsdc: true, capsSet: true });
    await assert.rejects(verifyStore({ ...input, stores: withShopify(["read_products"]), merchant: shopify }), /missing Shopify scopes: read_inventory, write_draft_orders, read_orders, write_orders/);
  } finally { run.close(); }
});

test("reconcile:stuck finishes a paid native quote from a deployment with no Shopify variable", async () => {
  const run = harness();
  try {
    const quote = await run.quote();
    run.settle(quote.id);
    assert.equal(run.database.getQuote(quote.id)?.status, "payment_settled");
    assert.equal((await reconcileStuckQuotes(run.database, run.service)).length, 0, "a payment settled a moment ago is not stuck");
    // The process died right after the payment was verified, ten minutes ago.
    run.raw("UPDATE quote_event SET at = ? WHERE quote_id = ?", new Date(Date.now() - 10 * minute).toISOString(), quote.id);

    const dryRun = command("reconcile-stuck.ts", run.databasePath, []);
    assert.equal(dryRun.status, 2, dryRun.stderr);
    assert.deepEqual((JSON.parse(dryRun.stdout) as { stuck: Array<{ quoteId: string; status: string; applied: boolean }> }).stuck.map((entry) => [entry.quoteId, entry.status, entry.applied]), [[quote.id, "payment_settled", false]]);
    assert.equal(run.variantOf("GATO-AZUL").stock, 5);

    const applied = command("reconcile-stuck.ts", run.databasePath, ["--apply", "--quote", quote.id]);
    assert.equal(applied.status, 0, applied.stdout + applied.stderr);
    const [entry] = (JSON.parse(applied.stdout) as { stuck: Array<{ applied: boolean; status: string; error?: string; order: { status: string; shopifyOrder: { name: string } } }> }).stuck;
    assert.deepEqual({ applied: entry.applied, status: entry.status, order: entry.order.status, name: entry.order.shopifyOrder.name, error: entry.error }, { applied: true, status: "created", order: "created", name: "#S1001", error: undefined });
    assert.equal(run.variantOf("GATO-AZUL").stock, 3, "the order took its items out of stock, once");
    assert.equal(run.store.getOrderByName("#S1001")?.paymentEvidence?.transactionHash, TRANSACTION);

    // An order attempt interrupted after the draft was completed is adopted, not repeated.
    const second = await run.quote(1);
    run.settle(second.id, "b2".repeat(32));
    assert.ok(run.database.claimShopifyOrderCreation(second.id));
    await run.store.completeDraftOrder(second.draftId);
    run.raw("UPDATE quote_event SET at = ? WHERE quote_id = ?", new Date(Date.now() - 10 * minute).toISOString(), second.id);
    const [resumed] = await reconcileStuckQuotes(run.database, run.service);
    assert.deepEqual({ applied: resumed.applied, status: resumed.status, error: resumed.error }, { applied: true, status: "created", error: undefined });
    assert.equal(run.database.getOrderByQuote(second.id)?.shopifyOrderName, "#S1002");
    assert.equal(run.variantOf("GATO-AZUL").stock, 2, "one decrement for the second order");
  } finally { run.close(); }
});

test("reconcile:payment finds the payment of a native quote on the network and places its order", async () => {
  const run = harness();
  try {
    const quote = await run.quote();
    run.service.getPayableQuote(quote.id);
    run.service.markPaymentSubmitted(quote.id, {});
    // The facilitator timed out after submitting: the outcome is unknown, the hash is on record.
    run.service.recordSettlementFailure(quote.id, { definite: false, reason: "facilitator_timeout", transaction: TRANSACTION }, {});
    assert.equal(run.database.getQuote(quote.id)?.status, "payment_unknown");

    const dryRun = await reconcilePaymentCommand(run.service, { quoteId: quote.id, apply: false });
    assert.deepEqual({ verdict: dryRun.report.verdict, applied: dryRun.report.applied, status: dryRun.report.status, exitCode: dryRun.exitCode }, { verdict: "paid", applied: false, status: "payment_unknown", exitCode: 0 });
    assert.equal(run.variantOf("GATO-AZUL").stock, 5);

    const applied = await reconcilePaymentCommand(run.service, { quoteId: quote.id, apply: true });
    assert.deepEqual({ applied: applied.report.applied, status: applied.report.status, verification: applied.report.verification }, { applied: true, status: "created", verification: { verdict: "verified", reason: undefined } });
    assert.equal((applied.report.order as { shopifyOrder: { name: string } }).shopifyOrder.name, "#S1001");
    assert.equal(run.variantOf("GATO-AZUL").stock, 3);
    await assert.rejects(reconcilePaymentCommand(run.service, { quoteId: quote.id, apply: true }), /Quote is created; reconcile:payment only resolves payment_unknown quotes/);
  } finally { run.close(); }
});

test("reconcile:order and reconcile:draft say they are Shopify-only when given a native quote or draft", async () => {
  const run = harness();
  try {
    const quote = await run.quote();
    assert.throws(() => assertQuoteOnShopify(run.database, quote.id, "reconcile:order"), /reconcile:order only serves stores on Shopify, and quote .+ belongs to the native store feria-temuco/);
    assert.throws(() => assertQuoteOnShopify(run.database, "no-such-quote", "reconcile:order"), /Quote not found/);

    const order = command("reconcile-order.ts", run.databasePath, [quote.id]);
    assert.notEqual(order.status, 0);
    assert.match(order.stderr, /reconcile:order only serves stores on Shopify/);
    assert.match(order.stderr, /npm run reconcile:stuck -- --apply --quote/);

    const draft = command("reconcile-draft.ts", run.databasePath, [quote.draftId]);
    assert.notEqual(draft.status, 0);
    assert.match(draft.stderr, /reconcile:draft only serves stores on Shopify, and this is the draft of a native store/);

    // A Shopify draft in a deployment without Shopify is refused for what it is, not with a start-up error.
    const noShopify = command("reconcile-draft.ts", run.databasePath, ["gid://shopify/DraftOrder/1"]);
    assert.notEqual(noShopify.status, 0);
    assert.match(noShopify.stderr, /this instance has no Shopify configuration/);

    // A quote of a Shopify store passes the guard.
    run.database.registerInstalledMerchant("tienda-shopify.myshopify.com");
    run.database.createQuote({ id: "shopify-quote", merchantId: "tienda-shopify", status: "quoted", currencyShopify: "CLP", totalShopify: "1000", currencyPayment: "USDC", totalUsdc: "1.0000000", fxRate: "0.001", expiresAt: new Date(Date.now() + minute).toISOString(), shippingAddressJson: "{}", lineItemsJson: "[]", email: "", shopifyDraftOrderId: "gid://shopify/DraftOrder/1", idempotencyKey: "quote:shopify-quote" });
    assert.equal(assertQuoteOnShopify(run.database, "shopify-quote", "reconcile:order").id, "shopify-quote");
  } finally { run.close(); }
});

// ----- Orders the store can read -----

test("orders list and show give the store what it needs to ship, and log nothing about the buyer", async () => {
  const run = harness();
  try {
    const first = await run.order();
    const second = await run.order("c3".repeat(32));
    assert.deepEqual([first.name, second.name], ["#S1001", "#S1002"]);

    const listed = listNativeOrders(run.database, run.merchant());
    assert.equal(listed.length, 2);
    const { date, ...summary } = listed[0];
    assert.equal(date, run.store.getOrderByName("#S1001")!.completedAt);
    assert.deepEqual(summary, {
      order: "#S1001", test: true, items: [{ sku: "GATO-AZUL", title: "Gato mago · Azul", quantity: 2, unitPriceClp: 5000 }], shipping: null, totalClp: 10_000,
      amountUsdc: "10.0000000", network: "stellar:testnet", transactionHash: TRANSACTION, quoteId: first.id,
      shipTo: { name: "Ana Díaz", address1: "Calle Los Aromos 123", address2: "Depto 4", city: "Temuco", province: "Araucanía", zip: "4780000", country: "CL", phone: "+56911112222" },
      personalDataPurgedAt: null,
    });
    assert.equal(listed[1].transactionHash, "c3".repeat(32));

    const shown = showNativeOrder(run.database, run.merchant(), "s1002");
    assert.deepEqual({ order: shown.order, email: shown.email, quoteId: shown.quoteId, city: shown.shipTo?.city }, { order: "#S1002", email: "ana.diaz@example.com", quoteId: second.id, city: "Temuco" });
    assert.match(shown.note, /^PRUEBA · NO DESPACHAR/);
    assert.throws(() => showNativeOrder(run.database, run.merchant(), "#S9999"), /has no order #S9999/);
    assert.throws(() => showNativeOrder(run.database, run.merchant(), "#1001"), /not an order name of a native store/);
    assert.deepEqual([nativeOrderNumber("#S1001"), nativeOrderNumber("S1001"), nativeOrderNumber("s1001"), nativeOrderNumber("#B1"), nativeOrderNumber("1001")], [1001, 1001, 1001, undefined, undefined]);

    // --since keeps the orders completed from that instant on.
    run.raw("UPDATE native_draft SET completed_at = ? WHERE order_number = 1001", "2026-11-30T23:59:59.000Z");
    assert.deepEqual(listNativeOrders(run.database, run.merchant(), parseSince("2026-12-01")).map((order) => order.order), ["#S1002"]);
    assert.deepEqual(listNativeOrders(run.database, run.merchant(), parseSince("2026-11-30T00:00:00Z")).map((order) => order.order), ["#S1001", "#S1002"]);
    assert.throws(() => parseSince("ayer"), /--since expects a date/);

    // One store never reads another's orders, and a Shopify store's are not here at all.
    run.database.createNativeMerchant({ id: "otra-feria", name: "Otra feria" });
    assert.deepEqual(listNativeOrders(run.database, run.database.getMerchant("otra-feria")!), []);
    assert.throws(() => showNativeOrder(run.database, run.database.getMerchant("otra-feria")!, "#S1001"), /has no order/);
    run.database.registerInstalledMerchant("tienda-shopify.myshopify.com");
    assert.throws(() => listNativeOrders(run.database, run.database.getMerchant("tienda-shopify")!), /keeps its orders on shopify/);

    // The command: the buyer's data goes to stdout, the log line carries only the store and a count.
    const list = command("orders.ts", run.databasePath, ["list", STORE, "--since", "2026-12-01"]);
    assert.equal(list.status, 0, list.stderr);
    const printed = JSON.parse(list.stdout) as { merchant: string; count: number; since: string; orders: Array<{ order: string; shipTo: { name: string; address1: string } }> };
    assert.deepEqual({ merchant: printed.merchant, count: printed.count, since: printed.since, orders: printed.orders.map((order) => [order.order, order.shipTo.name, order.shipTo.address1]) }, { merchant: STORE, count: 1, since: "2026-12-01T00:00:00.000Z", orders: [["#S1002", "Ana Díaz", "Calle Los Aromos 123"]] });
    const show = command("orders.ts", run.databasePath, ["show", STORE, "S1001"]);
    assert.equal(show.status, 0, show.stderr);
    const detail = JSON.parse(show.stdout) as { order: string; email: string; transactionHash: string; amountUsdc: string; totalClp: number; test: boolean };
    assert.deepEqual(detail && { order: detail.order, email: detail.email, transactionHash: detail.transactionHash, amountUsdc: detail.amountUsdc, totalClp: detail.totalClp, test: detail.test }, { order: "#S1001", email: "ana.diaz@example.com", transactionHash: TRANSACTION, amountUsdc: "10.0000000", totalClp: 10_000, test: true });
    for (const result of [list, show]) {
      assert.match(result.stderr, /"event":"orders\.read"/);
      assert.doesNotMatch(result.stderr, /ana\.diaz|Ana|Díaz|Aromos|Temuco|4780000|56911112222/, "nothing about the buyer reaches the log");
    }
    const refused = command("orders.ts", run.databasePath, ["list", "tienda-shopify"]);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /keeps its orders on shopify/);
    assert.notEqual(command("orders.ts", run.databasePath, ["show", STORE]).status, 0, "show needs an order name");
    // Nothing the service itself logged while these orders were created carries the buyer either.
    assert.doesNotMatch(run.lines.join("\n"), /ana\.diaz|Aromos|Díaz|56911112222/);
  } finally { run.close(); }
});

// ----- Buyer data in native drafts -----

test("the settlement worker removes the native draft of a quote that expired unpaid, and no other", async () => {
  const run = harness();
  try {
    const tick = (now: Date) => runSettlementTick({ db: run.database, commerce: run.service, options: { maxUnknownMs: 5 * minute, maxVerificationMs: 5 * minute } }, now);
    const unpaid = await run.quote(1);
    const challenged = await run.quote(1);
    run.service.getPayableQuote(challenged.id);
    const unknown = await run.quote(1);
    run.service.getPayableQuote(unknown.id);
    run.service.markPaymentSubmitted(unknown.id, {});
    run.service.recordSettlementFailure(unknown.id, { definite: false, reason: "facilitator_timeout" }, {});
    const reviewed = await run.quote(1);
    run.database.updateQuoteStatus(reviewed.id, "manual_review");
    const refused = await run.quote(1);
    run.service.getPayableQuote(refused.id);
    run.service.markPaymentSubmitted(refused.id, {});
    run.service.recordSettlementFailure(refused.id, { definite: true, reason: "invalid_exact_stellar_payload_amount_mismatch" }, {});
    const ordered = await run.order();
    const orphan = await run.store.createDraftOrder({ items: [{ variantId: run.variantOf("GATO-AZUL").id, quantity: 1 }], email: buyer.email, shippingAddress: address, quoteId: "never-written" });
    const exists = async (draftId: string) => (await run.store.getDraftOrder(draftId)) !== null;

    // While the quotes can still be paid, nothing is touched.
    assert.equal((await tick(new Date())).draftsRemoved, 0);
    assert.deepEqual(run.database.removeUnpayableNativeDrafts({ apply: false }), []);
    assert.equal(run.database.countNativeDrafts(STORE).open, 6);

    // Eleven minutes later the quotes are past their ten: a dry run names what would go and removes nothing.
    const later = new Date(Date.now() + 11 * minute);
    const dryRun = run.database.removeUnpayableNativeDrafts({ now: later, apply: false });
    assert.deepEqual(dryRun.map((draft) => [draft.quoteId, draft.reason, draft.removed]).sort(), [[unpaid.id, "quote_expired", false], [challenged.id, "quote_expired", false], [refused.id, "quote_expired", false]].sort());
    assert.equal(run.database.countNativeDrafts(STORE).open, 6);

    run.lines.length = 0;
    const report = await tick(later);
    assert.equal(report.draftsRemoved, 3);
    assert.deepEqual([await exists(unpaid.draftId), await exists(challenged.draftId), await exists(refused.draftId)], [false, false, false], "unpaid and expired, or refused: the draft and the buyer's data in it are gone");
    assert.deepEqual([await exists(unknown.draftId), await exists(reviewed.draftId), await exists(ordered.draftId), await exists(orphan.id)], [true, true, true, true], "a payment that may have happened, a quote under review, an order, and a draft younger than a day all stay");
    assert.equal(run.store.getOrderByName(ordered.name)?.email, buyer.email, "the order keeps what the store ships with");
    const swept = run.lines.filter((line) => line.includes("native.drafts_removed"));
    assert.equal(swept.length, 1);
    assert.deepEqual({ amount: JSON.parse(swept[0]).amount }, { amount: 3 });
    assert.doesNotMatch(run.lines.join("\n"), /ana\.diaz|Aromos/);
    // The quote itself stays, with its amounts and its trail; paying it is refused as for any expired quote.
    assert.equal(run.database.getQuote(unpaid.id)?.totalUsdc, "5.0000000");
    assert.equal((await tick(later)).draftsRemoved, 0, "nothing left to remove");

    // A draft whose quote was never written goes after a day.
    assert.equal((await tick(new Date(Date.now() + 23 * 60 * minute))).draftsRemoved, 0);
    assert.equal((await tick(new Date(Date.now() + 25 * 60 * minute))).draftsRemoved, 1);
    assert.equal(await exists(orphan.id), false);
    assert.equal(run.database.countNativeDrafts(STORE).open, 2);
  } finally { run.close(); }
});

test("retention blanks the buyer's email and address in a native order after the ordered window, and reports it in a dry run", async () => {
  const run = harness();
  try {
    const shipped = await run.order();
    const held = await run.order("d4".repeat(32));
    // The second order's quote went to review after the order existed: an operator still needs its data.
    run.database.updateQuoteStatus(held.id, "manual_review");
    const policy = { expiredAfterDays: 30, orderedAfterDays: 90 };

    // Inside the window the store still has to prepare and ship: nothing is a candidate.
    assert.deepEqual(run.database.purgePersonalData({ ...policy, now: new Date(Date.now() + 89 * day), apply: true }), []);
    assert.equal(run.store.getOrderByName(shipped.name)?.shippingAddress?.city, "Temuco");

    const after = new Date(Date.now() + 91 * day);
    const dryRun = run.database.purgePersonalData({ ...policy, now: after, apply: false });
    assert.deepEqual(dryRun.map((entry) => [entry.record, entry.quoteId, entry.reason, entry.purged]), [["quote", shipped.id, "ordered", false], ["native_draft", shipped.id, "ordered", false]], "the dry run lists the native order next to its quote");
    assert.equal(run.store.getOrderByName(shipped.name)?.email, buyer.email, "a dry run changes nothing");

    const applied = run.database.purgePersonalData({ ...policy, now: after, apply: true });
    assert.deepEqual(applied.map((entry) => [entry.record, entry.quoteId, entry.purged]), [["quote", shipped.id, true], ["native_draft", shipped.id, true]]);
    const purged = run.store.getOrderByName(shipped.name)!;
    assert.deepEqual({ email: purged.email, shippingAddress: purged.shippingAddress, purgedAt: purged.personalDataPurgedAt }, { email: "", shippingAddress: null, purgedAt: after.toISOString() });
    // What the order was, and what paid it, stays.
    assert.deepEqual({ name: purged.name, total: purged.totalPrice, items: purged.items.map((item) => [item.sku, item.quantity]), hash: purged.paymentEvidence?.transactionHash }, { name: "#S1001", total: "10000", items: [["GATO-AZUL", 2]], hash: TRANSACTION });
    assert.equal(run.database.getQuote(shipped.id)?.email, "");
    const [listed] = listNativeOrders(run.database, run.merchant());
    assert.deepEqual({ order: listed.order, shipTo: listed.shipTo, purgedAt: listed.personalDataPurgedAt, hash: listed.transactionHash }, { order: "#S1001", shipTo: null, purgedAt: after.toISOString(), hash: TRANSACTION });
    assert.equal(showNativeOrder(run.database, run.merchant(), shipped.name).email, null);

    // The order under review keeps its data, in the quote and in the order alike.
    assert.equal(run.store.getOrderByName(held.name)?.shippingAddress?.address1, "Calle Los Aromos 123");
    assert.equal(run.database.getQuote(held.id)?.email, buyer.email);
    assert.deepEqual(run.database.purgePersonalData({ ...policy, now: after, apply: true }), [], "idempotent");

    // An open draft kept because its paid quote lost its stock follows the unpaid rule: blanked 30 days after expiry.
    const lost = await run.quote(1);
    run.database.updateQuoteStatus(lost.id, "out_of_stock");
    assert.equal(run.database.removeUnpayableNativeDrafts({ now: after, apply: true }).length, 0, "it is not swept: a person still has to resolve it");
    const unpaid = run.database.purgePersonalData({ ...policy, now: new Date(Date.now() + 31 * day), apply: true });
    assert.deepEqual(unpaid.map((entry) => [entry.record, entry.quoteId, entry.reason]), [["quote", lost.id, "unpaid"], ["native_draft", lost.id, "unpaid"]]);
    const blank = new DatabaseSync(run.databasePath);
    try {
      assert.deepEqual({ ...(blank.prepare("SELECT email, shipping_address_json AS address, status FROM native_draft WHERE quote_id = ?").get(lost.id) as object) }, { email: "", address: "{}", status: "open" });
    } finally { blank.close(); }
  } finally { run.close(); }
});
