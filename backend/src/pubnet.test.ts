import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Asset, Keypair, Networks } from "@stellar/stellar-sdk";
import { USDC_PUBNET_ADDRESS, USDC_TESTNET_ADDRESS } from "@x402/stellar";
import { USDC_PUBNET_ISSUER, chainFrom, type ChainTransfer } from "./chain-double.test-support.js";
import { CommerceService, utcDayStart } from "./commerce.js";
import type { SetarehConfig } from "./config.js";
import { SetarehDatabase } from "./db.js";
import { createHttpApp } from "./http.js";
import { captureLogs } from "./log.js";
import { switchMerchantNetwork, type PubnetProbes } from "./merchant-network.js";
import { fixedFxProvider, type FxRateProvider } from "./fx.js";
import { liveFxDouble } from "./fx-double.test-support.js";
import { setupFormPage, validateSetupForm, type RecipientChecker } from "./merchant-setup.js";
import { PUBNET, PUBNET_HARD_CAPS, TESTNET, type StellarNetwork } from "./networks.js";
import { runSettlementTick } from "./settlement-worker.js";

/**
 * D4 · Red por tienda, stellar:pubnet con topes duros y kill-switch. Everything runs against network doubles
 * and local facilitators; nothing here reaches pubnet or testnet.
 */

const SHOP_T = "tienda-prueba.myshopify.com"; // stays on testnet
const SHOP_P = "tienda-canario.myshopify.com"; // moved to pubnet
const VARIANT = "gid://shopify/ProductVariant/1";
const PRICE_CLP = { "tienda-prueba": 12_000, "tienda-canario": 3_000 } as const; // 12 and 3 USDC at the configured rate
const minute = 60_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const okProbes: PubnetProbes = { rpc: async () => ({ ok: true, detail: "ledger 1" }), horizon: async () => ({ ok: true, detail: "ledger 1" }), facilitator: async () => ({ ok: true, detail: "exact on stellar:pubnet" }) };
const okRecipient: RecipientChecker = async () => ({ ok: true });

function storeDouble(domain: string, priceClp: number) {
  const calls = { createDraftOrder: 0, completeDraftOrder: 0 };
  const variant = { id: VARIANT, title: "Default Title", sku: null, price: String(priceClp), inventoryQuantity: 50, inventoryPolicy: "DENY", availableForSale: true, product: { id: "gid://shopify/Product/1", title: `Producto de ${domain}`, handle: "producto", status: "ACTIVE" } };
  const client = {
    domain,
    searchVariants: async () => [variant],
    getVariant: async () => variant,
    createDraftOrder: async (input: { items: Array<{ quantity: number }> }) => {
      calls.createDraftOrder += 1;
      const total = input.items.reduce((sum, item) => sum + item.quantity * priceClp, 0);
      return { id: `gid://shopify/DraftOrder/${domain}-${calls.createDraftOrder}`, name: `#D${calls.createDraftOrder}`, invoiceUrl: null, status: "OPEN", totalPrice: total.toFixed(2), currencyCode: "CLP" };
    },
    completeDraftOrder: async () => { calls.completeDraftOrder += 1; return { id: `gid://shopify/Order/${domain}-${calls.completeDraftOrder}`, name: `#10${calls.completeDraftOrder}` }; },
    getDraftOrder: async () => ({ order: null }),
    attachPaymentEvidence: async () => undefined,
  };
  return { calls, client };
}

type FacilitatorScript = { reported?: string; hash: string; delayMs?: number };

/** A local facilitator that advertises exact settlement on one network and answers /settle from a script. */
async function facilitatorDouble(network: StellarNetwork, script: () => FacilitatorScript) {
  const calls = { settle: 0 };
  const server = createServer(async (request, response) => {
    response.setHeader("Content-Type", "application/json");
    if (request.url === "/supported") return response.end(JSON.stringify({ kinds: [{ x402Version: 2, scheme: "exact", network, extra: { areFeesSponsored: true } }], extensions: [], signers: {} }));
    const now = script();
    if (request.url === "/settle") { calls.settle += 1; if (now.delayMs) await sleep(now.delayMs); }
    response.end(JSON.stringify({ success: true, payer: "GBUYER", transaction: now.hash, network: now.reported ?? network, amount: "1" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return { calls, url: `http://127.0.0.1:${address.port}`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

async function harness(options: { pubnetAllowed?: boolean; capsP?: { maxOrderUsdc: number; maxDayUsdc: number } } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "setareh-d4-"));
  const scripts: Record<StellarNetwork, FacilitatorScript> = { [TESTNET]: { hash: "a1".repeat(32) }, [PUBNET]: { hash: "b2".repeat(32) } };
  const facilitators = { [TESTNET]: await facilitatorDouble(TESTNET, () => scripts[TESTNET]), [PUBNET]: await facilitatorDouble(PUBNET, () => scripts[PUBNET]) };
  const addressT = Keypair.random().publicKey();
  const addressP = Keypair.random().publicKey();
  const dbPath = join(directory, "setareh.db");
  const database = new SetarehDatabase(dbPath);
  database.registerInstalledMerchant(SHOP_T);
  database.registerInstalledMerchant(SHOP_P);
  database.completeMerchantSetup({ shopDomain: SHOP_T, name: "Tienda Prueba", stellarRecipient: addressT, maxOrderUsdc: 20, maxDayUsdc: 100 });
  // The store's own caps are generous on purpose: on pubnet the hard caps must win.
  database.completeMerchantSetup({ shopDomain: SHOP_P, name: "Tienda Canario", stellarRecipient: addressP, ...(options.capsP ?? { maxOrderUsdc: 200, maxDayUsdc: 1_500 }) });
  database.setMerchantNetwork("tienda-canario", PUBNET);
  const stores = { "tienda-prueba": storeDouble(SHOP_T, PRICE_CLP["tienda-prueba"]), "tienda-canario": storeDouble(SHOP_P, PRICE_CLP["tienda-canario"]) };
  const transfers: Record<StellarNetwork, ChainTransfer[]> = { [TESTNET]: [], [PUBNET]: [] };
  const chain = { [TESTNET]: chainFrom(transfers[TESTNET], 1_020, 1, { network: TESTNET }), [PUBNET]: chainFrom(transfers[PUBNET], 1_020, 1, { network: PUBNET }) };
  const config: SetarehConfig = {
    databasePath: dbPath, merchantName: "unused", agentAuth: "off", stellarNetwork: "stellar:testnet", stellarAsset: "USDC", stellarMerchantAddress: addressT,
    facilitatorUrl: facilitators[TESTNET].url, maxQuoteUsdc: 30, quoteTtlMinutes: 10, usdcPerClp: 0.001, verification: { attempts: 2, delayMs: 10 },
    // Pubnet is quoted only with a live rate; the double answers the same number without touching the network.
    fx: { mode: "live", sources: ["buda"], maxAgeMinutes: 15, refreshSeconds: 60, maxDeviation: 0.25 },
    pubnetAllowed: options.pubnetAllowed ?? true, pubnet: { rpcUrl: "http://pubnet-rpc.invalid", horizonUrl: "http://pubnet-horizon.invalid", facilitatorUrl: facilitators[PUBNET].url },
  };
  const directoryOfStores = { clientFor: (merchant: { id: string }) => stores[merchant.id as keyof typeof stores].client as any };
  const servers: Array<ReturnType<ReturnType<typeof createHttpApp>["listen"]>> = [];

  /** A running service on this database; a second one with another configuration stands for a restart. */
  async function start(overrides: Partial<SetarehConfig> = {}, fx: FxRateProvider = liveFxDouble(0.001)) {
    const service = new CommerceService({ ...config, ...overrides }, database, directoryOfStores, chain, fx);
    const server = createHttpApp(service).listen(0, "127.0.0.1");
    servers.push(server);
    await new Promise<void>((resolve) => server.on("listening", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}`;
    const body = (merchantId: string, quantity: number) => JSON.stringify({ merchantId, items: [{ variantId: VARIANT, quantity }], email: "buyer@example.com", shippingAddress: { address1: "Calle 1", city: "Temuco", country: "CL", zip: "4780000", firstName: "Ana", lastName: "Díaz" }, userConfirmed: true });
    const quote = (merchantId: string, quantity = 1) => fetch(`${base}/v1/quotes`, { method: "POST", headers: { "Content-Type": "application/json" }, body: body(merchantId, quantity) });
    const endpoint = (quoteId: string) => `${base}/v1/quotes/${quoteId}/pay-and-place`;
    const unpaid = (quoteId: string) => fetch(endpoint(quoteId), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ userConfirmed: true }) });
    const pay = (quoteId: string, challenge: Challenge, signature: string) => {
      const payload = { x402Version: 2, resource: challenge.resource, accepted: challenge.accepts[0], payload: { signedAuthorization: signature } };
      return fetch(endpoint(quoteId), { method: "POST", headers: { "Content-Type": "application/json", "PAYMENT-SIGNATURE": Buffer.from(JSON.stringify(payload)).toString("base64url") }, body: JSON.stringify({ userConfirmed: true }) });
    };
    const status = async (quoteId: string) => (await fetch(`${base}/v1/orders/${quoteId}`)).json() as Promise<{ status: string; payment: { network: string; transactionHash: string; valueNotice: string; verification: { verdict: string } } | null }>;
    return { service, base, quote, unpaid, pay, status };
  }

  const close = async () => {
    for (const server of servers) await new Promise<void>((resolve) => server.close(() => resolve()));
    await facilitators[TESTNET].close();
    await facilitators[PUBNET].close();
    database.close();
    rmSync(directory, { recursive: true, force: true });
  };
  return { config, database, stores, transfers, scripts, facilitators, addressT, addressP, chain, start, close };
}

type Challenge = { resource: unknown; accepts: Array<{ network: string; asset: string; payTo: string; amount: string }> };
const challengeOf = (response: Response) => JSON.parse(Buffer.from(String(response.headers.get("payment-required")), "base64url").toString("utf8")) as Challenge;
const errorOf = async (response: Response) => ((await response.json()) as { error: Record<string, unknown> & { code: string } }).error;
const quoteIdOf = async (response: Response) => ((await response.json()) as { quoteId: string }).quoteId;
const logEntries = (lines: string[]) => lines.map((line) => JSON.parse(line) as Record<string, unknown>);

test("the pubnet USDC issuer used by the doubles is the one behind USDC_PUBNET_ADDRESS", () => {
  assert.equal(new Asset("USDC", USDC_PUBNET_ISSUER).contractId(Networks.PUBLIC), USDC_PUBNET_ADDRESS);
});

test("lock closed: a store left on pubnet in the database does not quote and says so in an error log; activation is refused", async () => {
  const lines: string[] = [];
  const restore = captureLogs((line) => lines.push(line));
  const run = await harness({ pubnetAllowed: false });
  try {
    const app = await run.start();
    const startup = logEntries(lines).find((entry) => entry.event === "merchant.network_locked" && entry.action === "startup");
    assert.equal(startup?.level, "error", "start-up names the store that cannot sell");
    assert.equal(startup?.merchantId, "tienda-canario");

    const refused = await app.quote("tienda-canario");
    assert.equal(refused.status, 409);
    assert.equal(refused.headers.get("payment-required"), null);
    assert.equal((await errorOf(refused)).code, "network_not_available");
    assert.equal(run.stores["tienda-canario"].calls.createDraftOrder, 0, "nothing was created in Shopify");
    assert.equal((await fetch(`${app.base}/v1/catalog?merchantId=tienda-canario`)).status, 409, "nor is its catalog served");
    assert.equal((await app.quote("tienda-prueba")).status, 201, "a testnet store keeps selling");

    await assert.rejects(switchMerchantNetwork({ db: run.database, config: { ...run.config, pubnetAllowed: false }, merchantId: "tienda-prueba", target: PUBNET, confirm: "tienda-prueba", operator: "prueba", checkRecipient: okRecipient, probes: okProbes }), /not allowed on this deployment/);
    assert.equal(run.database.getMerchant("tienda-prueba")?.network, TESTNET);

    const health = (await (await fetch(`${app.base}/health`)).json()) as { networks: Record<string, { lock?: string; open: boolean }>; stores: Array<{ name: string; network: string; selling: boolean }> };
    assert.equal(health.networks[PUBNET].lock, "closed");
    assert.deepEqual(health.stores.find((store) => store.name === "Tienda Canario"), { name: "Tienda Canario", network: PUBNET, selling: false });
    assert.ok(!JSON.stringify(health).includes(".myshopify.com"), "/health never names a Shopify domain");
  } finally { restore(); await run.close(); }
});

test("hard caps: a pubnet store with its own 200/1500 caps is held to 5 USDC per order and 20 per day, refused with a 402 and no draft", async () => {
  const run = await harness();
  try {
    const app = await run.start();
    const over = await app.quote("tienda-canario", 2); // 6 USDC
    assert.equal(over.status, 402);
    assert.equal(over.headers.get("payment-required"), null, "a limit is not an x402 challenge");
    const order = await errorOf(over);
    assert.deepEqual({ code: order.code, limit: order.limitUsdc, requested: order.requestedUsdc, network: order.network, hard: order.hardCapped }, { code: "order_limit_exceeded", limit: PUBNET_HARD_CAPS.maxOrderUsdc, requested: 6, network: PUBNET, hard: true });
    assert.equal(run.stores["tienda-canario"].calls.createDraftOrder, 0);

    for (let index = 0; index < 6; index += 1) assert.equal((await app.quote("tienda-canario")).status, 201); // 18 of 20
    const day = await app.quote("tienda-canario"); // 21
    assert.equal(day.status, 402);
    assert.equal(day.headers.get("payment-required"), null);
    const daily = await errorOf(day);
    assert.deepEqual({ code: daily.code, limit: daily.limitUsdc, committed: daily.committedUsdc }, { code: "daily_limit_exceeded", limit: PUBNET_HARD_CAPS.maxDayUsdc, committed: 18 });
    assert.equal(run.stores["tienda-canario"].calls.createDraftOrder, 6, "the refused quote created no draft");

    const merchant = (await (await fetch(`${app.base}/v1/merchants/tienda-canario`)).json()) as { payment: { network: string; valueNotice: string }; limits: { maxOrderUsdc: number; maxDayUsdc: number; hardCapped: boolean } };
    assert.deepEqual(merchant.limits, { maxOrderUsdc: 5, maxDayUsdc: 20, hardCapped: true }, "the store's page shows the caps that apply");
    assert.equal(merchant.payment.valueNotice, "USDC real");
  } finally { await run.close(); }
});

test("a store's own cap below the hard cap still wins on pubnet", async () => {
  const run = await harness({ capsP: { maxOrderUsdc: 2, maxDayUsdc: 10 } });
  try {
    const app = await run.start();
    const over = await app.quote("tienda-canario"); // 3 USDC against the store's own 2
    assert.equal(over.status, 402);
    assert.equal((await errorOf(over)).limitUsdc, 2);
  } finally { await run.close(); }
});

test("activation: refused without --confirm, without a pubnet account, without a pubnet trustline or with pubnet not answering; accepted and logged otherwise", async () => {
  const lines: string[] = [];
  const restore = captureLogs((line) => lines.push(line));
  const run = await harness();
  try {
    const base = { db: run.database, config: run.config, merchantId: "tienda-prueba", target: PUBNET, operator: "operador-prueba", probes: okProbes };
    await assert.rejects(switchMerchantNetwork({ ...base, checkRecipient: okRecipient }), /--confirm tienda-prueba/);
    await assert.rejects(switchMerchantNetwork({ ...base, confirm: "tienda-canario", checkRecipient: okRecipient }), /--confirm tienda-prueba/, "the confirmation must name this store");
    await assert.rejects(switchMerchantNetwork({ ...base, confirm: "tienda-prueba", checkRecipient: async () => ({ ok: false, reason: "account_not_found" }) }), /cannot receive pubnet USDC \(account_not_found\)/);
    await assert.rejects(switchMerchantNetwork({ ...base, confirm: "tienda-prueba", checkRecipient: async () => ({ ok: false, reason: "no_usdc_trustline" }) }), /cannot receive pubnet USDC \(no_usdc_trustline\)/);
    await assert.rejects(switchMerchantNetwork({ ...base, confirm: "tienda-prueba", checkRecipient: okRecipient, probes: { ...okProbes, facilitator: async () => ({ ok: false, detail: "the facilitator answered 401 to /supported" }) } }), /facilitator: the facilitator answered 401/);
    await assert.rejects(switchMerchantNetwork({ ...base, confirm: "tienda-prueba", config: { ...run.config, pubnet: { horizonUrl: "http://pubnet-horizon.invalid" } }, checkRecipient: okRecipient }), /STELLAR_PUBNET_RPC_URL, X402_PUBNET_FACILITATOR_URL/);
    assert.equal(run.database.getMerchant("tienda-prueba")?.network, TESTNET, "no refused attempt moved the store");
    assert.ok(!logEntries(lines).some((entry) => entry.event === "merchant.network_changed"));

    const asked: Array<StellarNetwork | undefined> = [];
    const report = await switchMerchantNetwork({ ...base, confirm: "tienda-prueba", checkRecipient: async (_address, network) => { asked.push(network); return { ok: true }; } });
    assert.deepEqual(asked, [PUBNET], "the payout account is checked on pubnet, not on testnet");
    assert.equal(report.changed, true);
    assert.deepEqual(report.effectiveCaps, { maxOrderUsdc: 5, maxDayUsdc: 20, hardCapped: true });
    assert.equal(run.database.getMerchant("tienda-prueba")?.network, PUBNET);
    const audit = logEntries(lines).find((entry) => entry.event === "merchant.network_changed");
    assert.deepEqual({ level: audit?.level, merchantId: audit?.merchantId, to: audit?.to, action: audit?.action, operator: audit?.operator }, { level: "warn", merchantId: "tienda-prueba", to: PUBNET, action: "activate", operator: "operador-prueba" });
    assert.ok(typeof audit?.ts === "string", "and when");
  } finally { restore(); await run.close(); }
});

test("activation with --payout: the new account is checked on pubnet and saved with the network in one step; refused attempts change nothing", async () => {
  const lines: string[] = [];
  const restore = captureLogs((line) => lines.push(line));
  const run = await harness();
  try {
    run.database.setMerchantNetwork("tienda-canario", TESTNET); // the harness leaves it on pubnet; its 3 USDC product fits the cap
    const payout = Keypair.random().publicKey();
    const base = { db: run.database, config: run.config, merchantId: "tienda-canario", target: PUBNET, confirm: "tienda-canario", operator: "operador-prueba", probes: okProbes, payout };
    await assert.rejects(switchMerchantNetwork({ ...base, checkRecipient: okRecipient }), /payout account of a Shopify store is set by its owner/);
    // The harness's stores are Shopify ones; this one is not until it has moved.
    const setPlatform = (platform: string) => {
      const raw = new DatabaseSync(run.config.databasePath);
      raw.prepare("UPDATE merchant SET platform = ? WHERE id = 'tienda-canario'").run(platform);
      raw.close();
    };
    setPlatform("woocommerce");
    const before = run.database.getMerchant("tienda-canario")!;
    await assert.rejects(switchMerchantNetwork({ ...base, checkRecipient: async () => ({ ok: false, reason: "no_usdc_trustline" }) }), /no_usdc_trustline/);
    await assert.rejects(switchMerchantNetwork({ ...base, confirm: undefined, checkRecipient: okRecipient }), /--confirm tienda-canario/);
    await assert.rejects(switchMerchantNetwork({ ...base, payout: "no-es-una-direccion" }), /invalid_address/);
    await assert.rejects(switchMerchantNetwork({ ...base, payout: "" }), /invalid_address/, "an empty account is not the old one");
    assert.deepEqual(run.database.getMerchant("tienda-canario"), before, "no refused attempt touched the store");

    const asked: unknown[] = [];
    const report = await switchMerchantNetwork({ ...base, checkRecipient: async (address, network) => { asked.push([address, network]); return { ok: true }; } });
    assert.deepEqual(asked, [[payout, PUBNET]], "only the new account is checked, and only on pubnet");
    assert.equal(report.payoutChanged, true);
    const after = run.database.getMerchant("tienda-canario")!;
    assert.deepEqual({ network: after.network, payout: after.stellarRecipient }, { network: PUBNET, payout });
    const audit = logEntries(lines).find((entry) => entry.event === "merchant.payout_changed");
    assert.deepEqual({ level: audit?.level, merchantId: audit?.merchantId, operator: audit?.operator }, { level: "warn", merchantId: "tienda-canario", operator: "operador-prueba" });

    await assert.rejects(switchMerchantNetwork({ ...base, payout: Keypair.random().publicKey(), checkRecipient: okRecipient }), /already on stellar:pubnet/);
    assert.equal(run.database.getMerchant("tienda-canario")?.stellarRecipient, payout);

    setPlatform("shopify"); // the harness's product is a Shopify one
    const app = await run.start();
    const quoted = await app.quote("tienda-canario");
    assert.equal(quoted.status, 201, await quoted.clone().text());
    const accepted = challengeOf(await app.unpaid(await quoteIdOf(quoted))).accepts[0];
    assert.deepEqual({ network: accepted.network, payTo: accepted.payTo }, { network: PUBNET, payTo: payout }, "buyers are asked to pay the new account");
  } finally { restore(); await run.close(); }
});

test("kill-switch: new quotes go to testnet at once, an unpaid pubnet quote can no longer be paid, a pubnet payment in flight finishes on pubnet with one order", async () => {
  const run = await harness();
  try {
    const app = await run.start();
    const paidQuote = await app.quote("tienda-canario");
    const priced = (await paidQuote.json()) as { quoteId: string; payment: { network: string; valueNotice: string; amount: string } };
    assert.equal(priced.payment.network, PUBNET);
    assert.equal(priced.payment.valueNotice, "USDC real");
    const unpaidId = await quoteIdOf(await app.quote("tienda-canario"));

    const challenge = challengeOf(await app.unpaid(priced.quoteId));
    assert.deepEqual({ network: challenge.accepts[0].network, asset: challenge.accepts[0].asset, payTo: challenge.accepts[0].payTo }, { network: PUBNET, asset: USDC_PUBNET_ADDRESS, payTo: run.addressP });
    const staleChallenge = challengeOf(await app.unpaid(unpaidId));

    // The payment is on its way when the operator pulls the switch.
    run.scripts[PUBNET] = { hash: "c3".repeat(32), delayMs: 400 };
    run.transfers[PUBNET].push({ hash: "c3".repeat(32), ledger: 1_002, from: "GBUYER", to: run.addressP, amount: 30_000_000n });
    const paying = app.pay(priced.quoteId, challenge, "signature");
    for (let waited = 0; run.database.getQuote(priced.quoteId)?.status !== "payment_submitted" && waited < 2_000; waited += 20) await sleep(20);
    assert.equal(run.database.getQuote(priced.quoteId)?.status, "payment_submitted");
    const report = await switchMerchantNetwork({ db: run.database, config: run.config, merchantId: "tienda-canario", target: TESTNET, operator: "prueba", checkRecipient: okRecipient });
    assert.equal(report.changed, true);
    assert.deepEqual(report.pubnetQuotes, { inFlightStillVerifiedOnPubnet: 1, unpaidNowRefused: 1 });
    assert.equal(run.database.getMerchant("tienda-canario")?.network, TESTNET);

    const paid = await paying;
    assert.equal(paid.status, 200, "the payment in flight is finished");
    const order = await app.status(priced.quoteId);
    assert.equal(order.status, "created");
    assert.deepEqual({ network: order.payment?.network, verdict: order.payment?.verification.verdict, notice: order.payment?.valueNotice }, { network: PUBNET, verdict: "verified", notice: "USDC real" }, "verified against pubnet, where it was paid");
    assert.equal(run.stores["tienda-canario"].calls.completeDraftOrder, 1);
    assert.equal((await app.unpaid(priced.quoteId)).status, 409, "a retry is refused");
    assert.equal(run.stores["tienda-canario"].calls.completeDraftOrder, 1, "and there is still one order");

    const stale = await app.unpaid(unpaidId);
    assert.equal(stale.status, 409);
    assert.equal(stale.headers.get("payment-required"), null, "no payment requirements for a quote of the old network");
    assert.equal((await errorOf(stale)).code, "quote_network_disabled");
    assert.equal((await app.pay(unpaidId, staleChallenge, "late-signature")).status, 409, "a payment signed before the switch is refused too");
    // A request that passed the route guard just before the switch is stopped where settlement is claimed.
    assert.throws(() => app.service.markPaymentSubmitted(unpaidId), /no longer accepts/);
    assert.equal(run.database.getQuote(unpaidId)?.status, "payment_required", "nothing was claimed");
    assert.equal(run.facilitators[PUBNET].calls.settle, 1, "only the in-flight payment ever reached the pubnet facilitator");

    const next = (await (await app.quote("tienda-canario")).json()) as { quoteId: string; payment: { network: string; valueNotice: string } };
    assert.deepEqual(next.payment.network, TESTNET, "the next quote is a testnet quote");
    assert.equal(next.payment.valueNotice, "USDC de testnet, sin valor");
    const testnetChallenge = challengeOf(await app.unpaid(next.quoteId));
    assert.deepEqual({ network: testnetChallenge.accepts[0].network, asset: testnetChallenge.accepts[0].asset, payTo: testnetChallenge.accepts[0].payTo }, { network: TESTNET, asset: USDC_TESTNET_ADDRESS, payTo: run.addressP });
  } finally { await run.close(); }
});

/** Leaves a pubnet quote in payment_unknown with the facilitator's hash, as an ambiguous settle answer does. */
async function unknownPubnetPayment(run: Awaited<ReturnType<typeof harness>>, app: Awaited<ReturnType<Awaited<ReturnType<typeof harness>>["start"]>>, hash: string) {
  const quoteId = await quoteIdOf(await app.quote("tienda-canario"));
  app.service.getPayableQuote(quoteId);
  app.service.markPaymentSubmitted(quoteId);
  app.service.recordSettlementFailure(quoteId, { definite: false, reason: "facilitator_timeout", transaction: hash }, undefined);
  assert.equal(run.database.getQuote(quoteId)?.status, "payment_unknown");
  return quoteId;
}

test("kill-switch and worker: a pubnet payment_unknown is reconciled and verified on pubnet after the store moved back to testnet", async () => {
  const run = await harness();
  try {
    const app = await run.start();
    const hash = "d4".repeat(32);
    const quoteId = await unknownPubnetPayment(run, app, hash);
    await switchMerchantNetwork({ db: run.database, config: run.config, merchantId: "tienda-canario", target: TESTNET, operator: "prueba", checkRecipient: okRecipient });
    run.transfers[PUBNET].push({ hash, ledger: 1_002, from: "GBUYER", to: run.addressP, amount: 30_000_000n });
    const report = await runSettlementTick({ db: run.database, commerce: app.service, options: { maxUnknownMs: 5 * minute, maxVerificationMs: 5 * minute } }, new Date(Date.now() + 30_000));
    assert.deepEqual(report.actions.map((action) => action.action), ["reconciled:facilitator_transaction", "verified", "order_placed"]);
    const status = await app.status(quoteId);
    assert.equal(status.status, "created");
    assert.equal(status.payment?.network, PUBNET);
    assert.equal(run.stores["tienda-canario"].calls.completeDraftOrder, 1);
  } finally { await run.close(); }
});

test("global kill-switch: closing the deployment lock (a restart without SETAREH_PUBNET) stops pubnet for every store without touching the database", async () => {
  const run = await harness();
  try {
    const open = await run.start();
    const unpaidId = await quoteIdOf(await open.quote("tienda-canario"));
    const hash = "e5".repeat(32);
    const inFlight = await unknownPubnetPayment(run, open, hash);
    run.transfers[PUBNET].push({ hash, ledger: 1_002, from: "GBUYER", to: run.addressP, amount: 30_000_000n });

    const closed = await run.start({ pubnetAllowed: false });
    assert.equal(run.database.getMerchant("tienda-canario")?.network, PUBNET, "the database still says pubnet");
    const stale = await closed.unpaid(unpaidId);
    assert.equal(stale.status, 409);
    assert.equal(stale.headers.get("payment-required"), null);
    assert.equal((await errorOf(stale)).code, "quote_network_disabled");
    assert.equal((await errorOf(await closed.quote("tienda-canario"))).code, "network_not_available", "no new quote either");

    const tick = await runSettlementTick({ db: run.database, commerce: closed.service, options: { maxUnknownMs: 5 * minute, maxVerificationMs: 5 * minute } }, new Date(Date.now() + 30_000));
    assert.deepEqual(tick.actions.map((action) => action.action), ["reconciled:facilitator_transaction", "verified", "order_placed"], "the payment already made is still finished on pubnet");
    assert.equal((await closed.status(inFlight)).status, "created");
  } finally { await run.close(); }
});

test("crossed networks: a facilitator reporting the other network never settles a quote, in either direction", async () => {
  const run = await harness();
  try {
    const app = await run.start();
    run.scripts[PUBNET] = { hash: "f6".repeat(32), reported: TESTNET };
    const pubnetQuote = await quoteIdOf(await app.quote("tienda-canario"));
    const paidOnTestnet = await app.pay(pubnetQuote, challengeOf(await app.unpaid(pubnetQuote)), "signature");
    assert.equal(paidOnTestnet.status, 409);
    assert.equal(run.database.getQuote(pubnetQuote)?.status, "manual_review");
    assert.equal(run.database.getPayment(pubnetQuote), undefined);
    assert.equal(run.database.getLatestPaymentAttempt(pubnetQuote)?.errorReason, "network_mismatch:stellar:testnet");

    run.scripts[TESTNET] = { hash: "f7".repeat(32), reported: PUBNET };
    const testnetQuote = await quoteIdOf(await app.quote("tienda-prueba"));
    assert.equal((await app.pay(testnetQuote, challengeOf(await app.unpaid(testnetQuote)), "signature")).status, 409);
    assert.equal(run.database.getLatestPaymentAttempt(testnetQuote)?.errorReason, "network_mismatch:stellar:pubnet");
    assert.equal(run.stores["tienda-canario"].calls.completeDraftOrder + run.stores["tienda-prueba"].calls.completeDraftOrder, 0);
  } finally { await run.close(); }
});

test("crossed networks: a hash valid on testnet does not complete a pubnet quote, and a pubnet hash does not complete a testnet quote", async () => {
  const run = await harness();
  try {
    const app = await run.start();
    const tick = (minutes: number) => runSettlementTick({ db: run.database, commerce: app.service, options: { maxUnknownMs: 5 * minute, maxVerificationMs: 5 * minute } }, new Date(Date.now() + minutes * minute));

    // The facilitator says pubnet, but the transfer only exists on testnet (same accounts, same amount).
    const testnetHash = "a7".repeat(32);
    run.scripts[PUBNET] = { hash: testnetHash };
    run.transfers[TESTNET].push({ hash: testnetHash, ledger: 1_002, from: "GBUYER", to: run.addressP, amount: 30_000_000n });
    const pubnetQuote = await quoteIdOf(await app.quote("tienda-canario"));
    const first = await app.pay(pubnetQuote, challengeOf(await app.unpaid(pubnetQuote)), "signature");
    assert.equal(first.status, 202, "not verified: pubnet readers do not know the hash");

    // And the other way round: a testnet quote whose hash only pubnet knows.
    const pubnetHash = "b8".repeat(32);
    run.scripts[TESTNET] = { hash: pubnetHash };
    run.transfers[PUBNET].push({ hash: pubnetHash, ledger: 1_002, from: "GBUYER", to: run.addressT, amount: 120_000_000n });
    const testnetQuote = await quoteIdOf(await app.quote("tienda-prueba"));
    assert.equal((await app.pay(testnetQuote, challengeOf(await app.unpaid(testnetQuote)), "signature")).status, 202);

    await tick(6);
    for (const quoteId of [pubnetQuote, testnetQuote]) {
      assert.equal(run.database.getQuote(quoteId)?.status, "manual_review", "held after the deadline, never completed");
      assert.equal(run.database.getPayment(quoteId)?.verified_at, null);
    }
    assert.equal(run.stores["tienda-canario"].calls.completeDraftOrder + run.stores["tienda-prueba"].calls.completeDraftOrder, 0);
  } finally { await run.close(); }
});

test("two stores, one on each network, do not affect each other: own 402 network, payTo and asset, own daily amount", async () => {
  const run = await harness();
  try {
    const app = await run.start();
    const testnetQuote = await quoteIdOf(await app.quote("tienda-prueba"));
    const pubnetQuote = await quoteIdOf(await app.quote("tienda-canario"));
    const t = challengeOf(await app.unpaid(testnetQuote)).accepts;
    const p = challengeOf(await app.unpaid(pubnetQuote)).accepts;
    assert.equal(t.length, 1, "a 402 names a single network");
    assert.equal(p.length, 1);
    assert.deepEqual({ network: t[0].network, asset: t[0].asset, payTo: t[0].payTo }, { network: TESTNET, asset: USDC_TESTNET_ADDRESS, payTo: run.addressT });
    assert.deepEqual({ network: p[0].network, asset: p[0].asset, payTo: p[0].payTo }, { network: PUBNET, asset: USDC_PUBNET_ADDRESS, payTo: run.addressP });

    const day = utcDayStart(new Date());
    assert.equal(run.database.committedUsdc("tienda-prueba", day, new Date().toISOString(), TESTNET), 12);
    assert.equal(run.database.committedUsdc("tienda-canario", day, new Date().toISOString(), PUBNET), 3);
    for (let index = 0; index < 5; index += 1) await app.quote("tienda-canario"); // 18 of 20 on pubnet
    assert.equal((await app.quote("tienda-canario")).status, 402, "the pubnet store reached its hard daily cap");
    assert.equal((await app.quote("tienda-prueba")).status, 201, "the testnet store did not notice");
    assert.equal(run.facilitators[TESTNET].calls.settle + run.facilitators[PUBNET].calls.settle, 0);
  } finally { await run.close(); }
});

test("a store's testnet quotes never count against its pubnet day", async () => {
  const run = await harness();
  try {
    const app = await run.start();
    await switchMerchantNetwork({ db: run.database, config: run.config, merchantId: "tienda-canario", target: TESTNET, operator: "prueba", checkRecipient: okRecipient });
    for (let index = 0; index < 7; index += 1) assert.equal((await app.quote("tienda-canario")).status, 201); // 21 testnet USDC
    await switchMerchantNetwork({ db: run.database, config: run.config, merchantId: "tienda-canario", target: PUBNET, confirm: "tienda-canario", operator: "prueba", checkRecipient: okRecipient, probes: okProbes });
    assert.equal((await app.quote("tienda-canario")).status, 201, "the pubnet day starts empty");
  } finally { await run.close(); }
});

test("kill-switch with a payout address that does not exist on testnet: the store goes back to testnet and is disabled, not left quoting into it", async () => {
  const run = await harness();
  try {
    const report = await switchMerchantNetwork({ db: run.database, config: run.config, merchantId: "tienda-canario", target: TESTNET, operator: "prueba", checkRecipient: async () => ({ ok: false, reason: "account_not_found" }) });
    assert.equal(report.payoutOnTestnet, "account_not_found");
    assert.match(String(report.warning), /disabled/);
    const store = run.database.getMerchant("tienda-canario")!;
    assert.deepEqual({ network: store.network, status: store.status }, { network: TESTNET, status: "disabled" });

    // Horizon being down is not a "no": the switch still happens and the store stays as it was.
    run.database.setMerchantNetwork("tienda-prueba", PUBNET);
    const unchecked = await switchMerchantNetwork({ db: run.database, config: run.config, merchantId: "tienda-prueba", target: TESTNET, operator: "prueba", checkRecipient: async () => ({ ok: false, reason: "horizon_unavailable" }) });
    assert.equal(run.database.getMerchant("tienda-prueba")?.network, TESTNET);
    assert.equal(run.database.getMerchant("tienda-prueba")?.status, "active");
    assert.match(String(unchecked.warning), /not checked/);
  } finally { await run.close(); }
});

test("the setup page cannot change the network and checks the payout account on the store's own network", async () => {
  const run = await harness();
  try {
    const asked: Array<StellarNetwork | undefined> = [];
    const checker: RecipientChecker = async (_address, network) => { asked.push(network); return { ok: false, reason: "account_not_found" }; };
    const body = { name: "Tienda Canario", stellarRecipient: run.addressP, maxOrderUsdc: "200", maxDayUsdc: "1500", network: TESTNET };
    const { errors } = await validateSetupForm(body, checker, PUBNET);
    assert.deepEqual(asked, [PUBNET]);
    assert.match(String(errors.stellarRecipient), /red principal/);
    run.database.completeMerchantSetup({ shopDomain: SHOP_P, name: "Tienda Canario", stellarRecipient: run.addressP, maxOrderUsdc: 200, maxDayUsdc: 1_500 });
    assert.equal(run.database.getMerchant("tienda-canario")?.network, PUBNET, "saving the form leaves the network as it was");
    const page = setupFormPage({ token: "t".repeat(43), merchant: run.database.getMerchant("tienda-canario")!, expiresAt: new Date(Date.now() + 60 * 60_000).toISOString() });
    assert.match(page, /red principal de Stellar \(pubnet, USDC real\)/);
    assert.ok(!/name="network"/.test(page), "the form has no network field");
  } finally { await run.close(); }
});

test("migration: a database with the current schema starts and every existing quote is a testnet quote", () => {
  const directory = mkdtempSync(join(tmpdir(), "setareh-d4-migration-"));
  const path = join(directory, "setareh.db");
  try {
    // The schema deployed after D2: stores carry a network, quotes do not yet.
    const current = new DatabaseSync(path);
    current.exec(`
      CREATE TABLE merchant (id TEXT PRIMARY KEY, name TEXT NOT NULL, shop_domain TEXT NOT NULL, shopify_credentials_ref TEXT NOT NULL DEFAULT 'env:SHOPIFY_CLIENT_ID', stellar_recipient TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, network TEXT NOT NULL DEFAULT 'stellar:testnet', max_order_usdc REAL, max_day_usdc REAL, status TEXT NOT NULL DEFAULT 'active', configured_by TEXT NOT NULL DEFAULT 'env', activated_at TEXT) STRICT;
      CREATE TABLE quote (id TEXT PRIMARY KEY, merchant_id TEXT NOT NULL, status TEXT NOT NULL, currency_shopify TEXT NOT NULL, total_shopify TEXT NOT NULL, currency_payment TEXT NOT NULL, total_usdc TEXT NOT NULL, fx_rate TEXT NOT NULL, fx_source TEXT NOT NULL DEFAULT 'configured_demo_rate', expires_at TEXT NOT NULL, shipping_address_json TEXT NOT NULL, line_items_json TEXT NOT NULL, email TEXT NOT NULL, shopify_draft_order_id TEXT NOT NULL, idempotency_key TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, agent_key_id TEXT, personal_data_purged_at TEXT, FOREIGN KEY (merchant_id) REFERENCES merchant(id)) STRICT;
      CREATE TABLE payment (id TEXT PRIMARY KEY, quote_id TEXT NOT NULL UNIQUE, network TEXT NOT NULL, asset TEXT NOT NULL, amount TEXT NOT NULL, pay_to TEXT NOT NULL, payment_payload_hash TEXT, stellar_transaction_hash TEXT, facilitator_receipt_json TEXT, status TEXT NOT NULL, settled_at TEXT, verified_at TEXT, verification_json TEXT, FOREIGN KEY (quote_id) REFERENCES quote(id)) STRICT;
      INSERT INTO merchant (id, name, shop_domain, stellar_recipient, max_order_usdc, max_day_usdc, status, configured_by) VALUES ('tienda-prueba', 'Tienda Prueba', 'tienda-prueba.myshopify.com', 'GPRUEBA', 600, 1500, 'active', 'owner');
    `);
    const insert = current.prepare("INSERT INTO quote (id, merchant_id, status, currency_shopify, total_shopify, currency_payment, total_usdc, fx_rate, expires_at, shipping_address_json, line_items_json, email, shopify_draft_order_id, idempotency_key, created_at) VALUES (?, 'tienda-prueba', ?, 'CLP', '10000.00', 'USDC', '10.0000000', '0.001', '2026-11-29T19:20:00.000Z', '{}', '[]', '', ?, ?, '2026-11-29T19:08:00.000Z')");
    for (const [id, status] of [["q-created", "created"], ["q-expired", "expired"], ["q-unknown", "payment_unknown"]]) insert.run(id, status, `draft-${id}`, `quote:${id}`);
    current.prepare("INSERT INTO payment (id, quote_id, network, asset, amount, pay_to, stellar_transaction_hash, status, settled_at) VALUES ('p', 'q-created', 'stellar:testnet', 'USDC', '10.0000000', 'GPRUEBA', ?, 'settled', '2026-11-29T19:08:30.000Z')").run("5d".repeat(32));
    current.close();

    const database = new SetarehDatabase(path);
    try {
      for (const id of ["q-created", "q-expired", "q-unknown"]) assert.equal(database.getQuote(id)?.network, TESTNET);
      assert.equal(database.getQuote("q-created")?.status, "created");
      assert.equal(database.getPayment("q-created")?.network, TESTNET);
      assert.equal(database.getMerchant("tienda-prueba")?.network, TESTNET, "no store is on pubnet after the migration");
    } finally { database.close(); }
    const reopened = new SetarehDatabase(path);
    try {
      assert.equal(reopened.getQuote("q-unknown")?.network, TESTNET, "running the migration again changes nothing");
      const raw = new DatabaseSync(path);
      assert.equal((raw.prepare("SELECT COUNT(*) AS n FROM quote WHERE network = 'stellar:testnet'").get() as { n: number }).n, 3);
      raw.close();
    } finally { reopened.close(); }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("exchange rate: a pubnet store is never quoted with the configured rate, and a store is not moved to pubnet without a live one", async () => {
  const run = await harness();
  try {
    const app = await run.start({}, fixedFxProvider(0.001));
    const refused = await app.quote("tienda-canario");
    assert.equal(refused.status, 503);
    assert.equal(refused.headers.get("payment-required"), null);
    const error = await errorOf(refused);
    assert.equal(error.code, "fx_rate_not_live");
    assert.match(String(error.meaning), /tasa fija/);
    assert.equal(run.stores["tienda-canario"].calls.createDraftOrder, 0, "nothing was created in Shopify");
    assert.equal((await app.quote("tienda-prueba")).status, 201, "a testnet store is still quoted with the configured rate");

    const fixed = { ...run.config, fx: { ...run.config.fx!, mode: "fixed" as const } };
    await assert.rejects(switchMerchantNetwork({ db: run.database, config: fixed, merchantId: "tienda-prueba", target: PUBNET, confirm: "tienda-prueba", operator: "prueba", checkRecipient: okRecipient, probes: okProbes }), /SETAREH_FX_MODE is not live/);
    await assert.rejects(switchMerchantNetwork({ db: run.database, config: { ...run.config, fx: undefined }, merchantId: "tienda-prueba", target: PUBNET, confirm: "tienda-prueba", operator: "prueba", checkRecipient: okRecipient, probes: okProbes }), /SETAREH_FX_MODE is not live/);
    assert.equal(run.database.getMerchant("tienda-prueba")?.network, TESTNET);

    const live = await run.start();
    const quoted = await live.quote("tienda-canario");
    assert.equal(quoted.status, 201, "with a live rate the same store quotes");
    const body = (await quoted.json()) as { exchangeRate: { source: string; observedAt: string | null } };
    assert.equal(body.exchangeRate.source, "double:usdc-clp");
    assert.ok(body.exchangeRate.observedAt);
    const health = (await (await fetch(`${live.base}/health`)).json()) as { exchangeRate: { mode: string; last: { source: string } | null } };
    assert.equal(health.exchangeRate.mode, "live");
    assert.equal(health.exchangeRate.last?.source, "double:usdc-clp");
  } finally { await run.close(); }
});
