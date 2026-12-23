import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { VARIANT_ID_PREFIXES } from "./agent-mcp.js";
import { importCatalog } from "./catalog-import.js";
import { confirmingChain } from "./chain-double.test-support.js";
import { CommerceService } from "./commerce.js";
import type { SetarehConfig } from "./config.js";
import { SetarehDatabase } from "./db.js";
import { liveFxDouble } from "./fx-double.test-support.js";
import { createHttpApp } from "./http.js";
import { captureLogs } from "./log.js";
import { createNativeDirectory } from "./native-store.js";
import { NATIVE_VARIANT_PREFIX, SHOPIFY_VARIANT_PREFIX, VARIANT_ID_PREFIXES as SERVICE_VARIANT_ID_PREFIXES, composeDirectories, isVariantId } from "./store-platform.js";

/**
 * A purchase in a store that has no outside platform, through the same service and HTTP routes a Shopify
 * store uses: the catalog, the draft, the order and the stock are all Setareh's own.
 */

const STORE = "feria-temuco";
const RATE = 0.001;
const TRANSACTION = "a1".repeat(32);
const supported = { kinds: [{ x402Version: 2, scheme: "exact", network: "stellar:testnet", extra: { areFeesSponsored: true } }], extensions: [], signers: {} };
const CATALOG = ["sku,product,variant,price_clp,stock,policy,image_url,status", "GATO-AZUL,Gato mago,Azul,5000,5,DENY,,active", "TAZA-01,Taza de greda,,12990,,,,"].join("\n");
const buyer = { email: "buyer@example.com", shippingAddress: { address1: "Calle 1", city: "Temuco", country: "CL", zip: "4780000", firstName: "Ana", lastName: "Díaz" }, userConfirmed: true as const };

async function harness() {
  const directory = mkdtempSync(join(tmpdir(), "setareh-native-commerce-"));
  const restoreLogs = captureLogs(() => undefined);
  const settle = { calls: 0 };
  const facilitator = createServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    if (request.url === "/supported") return response.end(JSON.stringify(supported));
    if (request.url === "/settle") settle.calls += 1;
    response.end(JSON.stringify({ success: true, payer: "GBUYER", transaction: TRANSACTION, network: "stellar:testnet", amount: "100000000" }));
  });
  await new Promise<void>((resolve) => facilitator.listen(0, "127.0.0.1", resolve));
  const facilitatorAddress = facilitator.address();
  assert.ok(facilitatorAddress && typeof facilitatorAddress !== "string");

  const payout = Keypair.random().publicKey();
  const dbPath = join(directory, "setareh.db");
  const database = new SetarehDatabase(dbPath);
  // The store arrives the way a native one does: the operator registers it, its own setup gives address and caps.
  database.createNativeMerchant({ id: STORE, name: "Feria de Temuco" });
  database.completeMerchantSetup({ shopDomain: STORE, name: "Feria de Temuco", stellarRecipient: payout, maxOrderUsdc: 50, maxDayUsdc: 100 });
  const imported = importCatalog(database, STORE, CATALOG);
  assert.ok(imported.ok);

  const config: SetarehConfig = { databasePath: dbPath, merchantName: "unused", agentAuth: "off", stellarNetwork: "stellar:testnet", stellarAsset: "USDC", stellarMerchantAddress: payout, facilitatorUrl: `http://127.0.0.1:${facilitatorAddress.port}`, maxQuoteUsdc: 30, quoteTtlMinutes: 10, usdcPerClp: RATE, verification: { attempts: 2, delayMs: 10 } };
  const native = createNativeDirectory(database);
  // No Shopify directory and no environment store: this instance serves native stores only.
  const service = new CommerceService(config, database, composeDirectories({ native }), confirmingChain(payout, 100_000_000n), liveFxDouble(RATE));
  const appServer = createHttpApp(service).listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => appServer.on("listening", resolve));
  const appAddress = appServer.address();
  assert.ok(appAddress && typeof appAddress !== "string");
  const base = `http://127.0.0.1:${appAddress.port}`;

  const json = { "Content-Type": "application/json" };
  const quote = (variantId: string, quantity: number) => fetch(`${base}/v1/quotes`, { method: "POST", headers: json, body: JSON.stringify({ merchantId: STORE, items: [{ variantId, quantity }], ...buyer }) });
  const payEndpoint = (quoteId: string) => `${base}/v1/quotes/${quoteId}/pay-and-place`;
  const challenge = async (quoteId: string) => {
    const unpaid = await fetch(payEndpoint(quoteId), { method: "POST", headers: json, body: JSON.stringify({ userConfirmed: true }) });
    assert.equal(unpaid.status, 402);
    return JSON.parse(Buffer.from(String(unpaid.headers.get("payment-required")), "base64url").toString("utf8")) as { resource: unknown; accepts: Array<{ payTo: string; amount: string }> };
  };
  const pay = (quoteId: string, accepted: { resource: unknown; accepts: unknown[] }, signature: string) => {
    const payload = { x402Version: 2, resource: accepted.resource, accepted: accepted.accepts[0], payload: { signedAuthorization: signature } };
    return fetch(payEndpoint(quoteId), { method: "POST", headers: { ...json, "PAYMENT-SIGNATURE": Buffer.from(JSON.stringify(payload)).toString("base64url") }, body: JSON.stringify({ userConfirmed: true }) });
  };
  const stockOf = (sku: string) => database.listNativeVariants(STORE).find((variant) => variant.sku === sku)!.stock;
  const close = async () => {
    await new Promise<void>((resolve) => appServer.close(() => resolve()));
    await new Promise<void>((resolve) => facilitator.close(() => resolve()));
    database.close();
    restoreLogs();
    rmSync(directory, { recursive: true, force: true });
  };
  return { base, database, service, store: native.clientFor(database.getMerchant(STORE)!), payout, settle, quote, challenge, pay, stockOf, close };
}

test("a native store sells end to end: search, quote, pay once, one #S order, stock down by the quantity", async () => {
  const run = await harness();
  try {
    assert.equal(run.service.defaultMerchantId(), STORE, "with no environment store, the only active store is the default");

    const catalog = await run.service.searchCatalog(STORE, "gato", 10);
    assert.equal(catalog.products.length, 1);
    const found = catalog.products[0];
    assert.ok(found.variant.id.startsWith(NATIVE_VARIANT_PREFIX));
    assert.deepEqual({ product: found.product.title, sku: found.variant.sku, price: found.variant.price, currency: found.variant.currency, estimatedUsdc: found.variant.estimatedUsdc, canPurchase: found.availability.canPurchase, inventoryQuantity: found.availability.inventoryQuantity },
      { product: "Gato mago", sku: "GATO-AZUL", price: "5000", currency: "CLP", estimatedUsdc: "5.00", canPurchase: true, inventoryQuantity: 5 });
    const overHttp = (await (await fetch(`${run.base}/v1/catalog?merchantId=${STORE}&query=GATO`)).json()) as typeof catalog;
    assert.equal(overHttp.products[0].variant.id, found.variant.id);
    const available = await fetch(`${run.base}/v1/availability/${encodeURIComponent(found.variant.id)}?merchantId=${STORE}&quantity=2`);
    assert.equal(available.status, 200);
    assert.equal(((await available.json()) as { availability: { canPurchase: boolean } }).availability.canPurchase, true);

    const quoted = await run.quote(found.variant.id, 2);
    assert.equal(quoted.status, 201, "the public route accepts a native variant id");
    const quote = (await quoted.json()) as { quoteId: string; merchantId: string; shopifyDraftOrder: { id: string; name: string; currency: string; total: string }; payment: { amount: string; payTo: string; network: string }; exchangeRate: { usdcPerClp: string } };
    // The native draft appears in the same public field a Shopify draft does.
    assert.deepEqual({ name: quote.shopifyDraftOrder.name, currency: quote.shopifyDraftOrder.currency, total: quote.shopifyDraftOrder.total }, { name: "#B1", currency: "CLP", total: "10000" });
    assert.equal(quote.payment.amount, (10_000 * RATE).toFixed(7), "total in CLP × rate");
    assert.equal(quote.payment.amount, "10.0000000");
    assert.equal(quote.exchangeRate.usdcPerClp, String(RATE));
    assert.deepEqual({ payTo: quote.payment.payTo, network: quote.payment.network, merchantId: quote.merchantId }, { payTo: run.payout, network: "stellar:testnet", merchantId: STORE });
    assert.equal(run.stockOf("GATO-AZUL"), 5, "a quote reserves nothing");

    const accepted = await run.challenge(quote.quoteId);
    assert.deepEqual({ payTo: accepted.accepts[0].payTo, amount: accepted.accepts[0].amount }, { payTo: run.payout, amount: "100000000" });
    const paid = await run.pay(quote.quoteId, accepted, "first-signature");
    assert.equal(paid.status, 200);
    const order = (await paid.json()) as { status: string; quoteId: string; shopifyOrder: { id: string; name: string }; payment: { transactionHash: string } };
    assert.equal(order.status, "created");
    assert.match(order.shopifyOrder.name, /^#S\d+$/);
    assert.equal(order.shopifyOrder.name, "#S1001");
    assert.equal(order.payment.transactionHash, TRANSACTION);
    assert.equal(run.stockOf("GATO-AZUL"), 3, "stock went down by the quantity bought");

    // The order exists in the store, says it is a test purchase and carries the transaction that paid it.
    const stored = run.store.getOrder(order.shopifyOrder.id)!;
    assert.deepEqual({ name: stored.name, quoteId: stored.quoteId, test: stored.test, totalPrice: stored.totalPrice, items: stored.items.map((item) => [item.sku, item.quantity, item.unitPriceClp]) }, { name: "#S1001", quoteId: quote.quoteId, test: true, totalPrice: "10000", items: [["GATO-AZUL", 2, 5000]] });
    assert.match(stored.note, /^PRUEBA · NO DESPACHAR/);
    assert.deepEqual(stored.paymentEvidence, { quoteId: quote.quoteId, network: "stellar:testnet", asset: "USDC", transactionHash: TRANSACTION });

    // Paying the same quote again: refused before the facilitator is called, no second order, no second decrement.
    const again = await run.pay(quote.quoteId, accepted, "second-signature");
    assert.equal(again.status, 409);
    const unsigned = await fetch(`${run.base}/v1/quotes/${quote.quoteId}/pay-and-place`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ userConfirmed: true }) });
    assert.equal(unsigned.status, 409, "nor is a new payment requirement issued");
    assert.equal(run.settle.calls, 1);
    assert.equal(run.stockOf("GATO-AZUL"), 3);
    assert.deepEqual(await run.service.placePaidOrder(quote.quoteId, true).then((result) => result.shopifyOrder), order.shopifyOrder, "asking again answers the same order");
    assert.equal(run.stockOf("GATO-AZUL"), 3);
    const status = run.service.getOrderStatus(quote.quoteId);
    assert.deepEqual({ status: status.status, order: status.order, merchantId: status.merchantId }, { status: "created", order: order.shopifyOrder, merchantId: STORE });
    assert.deepEqual(await run.store.getDraftOrder(quote.shopifyDraftOrder.id).then((draft) => draft?.order), order.shopifyOrder);

    // The next sale takes the next number: the refused retries used none.
    const next = (await (await run.quote(found.variant.id, 1)).json()) as { quoteId: string; shopifyDraftOrder: { name: string } };
    assert.equal(next.shopifyDraftOrder.name, "#B2");
  } finally { await run.close(); }
});

test("a quote for more than the stock of a DENY variant is refused and creates nothing", async () => {
  const run = await harness();
  try {
    const [{ variant }] = (await run.service.searchCatalog(STORE, "GATO-AZUL", 10)).products;
    await assert.rejects(run.service.createQuote({ merchantId: STORE, items: [{ variantId: variant.id, quantity: 6 }], ...buyer }), /not available for the requested quantity/);
    const overHttp = await run.quote(variant.id, 6);
    assert.equal(overHttp.status, 409);
    assert.equal((await run.service.checkAvailability(STORE, variant.id, 6)).availability.status, "OUT_OF_STOCK");
    assert.equal(run.stockOf("GATO-AZUL"), 5);

    const fits = await run.quote(variant.id, 5);
    assert.equal(fits.status, 201);
    assert.equal(((await fits.json()) as { shopifyDraftOrder: { name: string } }).shopifyDraftOrder.name, "#B1", "the refused quotes left no draft behind");
  } finally { await run.close(); }
});

test("the stock sold between a quote and its payment sends the paid quote to review instead of overselling", async () => {
  const run = await harness();
  try {
    const [{ variant }] = (await run.service.searchCatalog(STORE, "GATO-AZUL", 10)).products;
    const quote = (await (await run.quote(variant.id, 2)).json()) as { quoteId: string };
    // Someone else's order takes the units while this quote is still unpaid.
    run.database.setNativeStock(STORE, "GATO-AZUL", 1);
    const paid = await run.pay(quote.quoteId, await run.challenge(quote.quoteId), "late-signature");
    assert.notEqual(paid.status, 200);
    assert.equal(run.database.getQuote(quote.quoteId)?.status, "out_of_stock");
    assert.equal(run.database.getOrderByQuote(quote.quoteId), undefined);
    assert.equal(run.stockOf("GATO-AZUL"), 1, "nothing was taken from stock");
  } finally { await run.close(); }
});

test("the public schemas accept the variant ids of both platforms and nothing else", async () => {
  const run = await harness();
  try {
    assert.deepEqual(VARIANT_ID_PREFIXES, [...SERVICE_VARIANT_ID_PREFIXES], "the buyer package's copy matches the service");
    assert.deepEqual(VARIANT_ID_PREFIXES.slice(0, 2), [SHOPIFY_VARIANT_PREFIX, NATIVE_VARIANT_PREFIX]);
    assert.ok(isVariantId(`${SHOPIFY_VARIANT_PREFIX}1`) && isVariantId(`${NATIVE_VARIANT_PREFIX}x`));
    const foreign = await run.quote("gid://other/Variant/1", 1);
    assert.equal(foreign.status, 400);
    // A well-formed Shopify id is not a schema error; this native store simply has no such variant.
    const shopifyId = await run.quote(`${SHOPIFY_VARIANT_PREFIX}1`, 1);
    assert.equal(shopifyId.status, 409);
  } finally { await run.close(); }
});
