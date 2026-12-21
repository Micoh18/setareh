import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { importCatalog } from "./catalog-import.js";
import { CommerceService } from "./commerce.js";
import type { SetarehConfig } from "./config.js";
import { MerchantIdTakenError, SetarehDatabase } from "./db.js";
import { liveFxDouble } from "./fx-double.test-support.js";
import { createHttpApp } from "./http.js";
import { captureLogs } from "./log.js";
import { SETUP_PATH, SETUP_TOKEN_TTL_MS, createSetupLink, type RecipientChecker } from "./merchant-setup.js";
import { createNativeDirectory } from "./native-store.js";
import { SHOPIFY_REQUIRED_SCOPES, ShopifyOAuth, TokenCipher, queryHmacMessage } from "./shopify-oauth.js";
import { composeDirectories } from "./store-platform.js";

/**
 * The setup of a native store: the operator's command issues the link, the owner opens a page that never
 * mentions Shopify, and only then does the store sell. And the one place the two kinds of store can
 * collide: a Shopify store installing under a handle a native store already uses as its id.
 */

const backendDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const STORE = "feria-temuco";
const CATALOG = ["sku,product,variant,price_clp,stock,policy,image_url,status", "GATO-AZUL,Gato mago,Azul,5000,5,DENY,,active"].join("\n");
const buyer = { email: "buyer@example.com", shippingAddress: { address1: "Calle 1", city: "Temuco", country: "CL", zip: "4780000", firstName: "Ana", lastName: "Díaz" }, userConfirmed: true as const };
/** Variables a developer's backend/.env may define; set empty they stay empty, so the command runs as in a native-only deployment. */
const NO_SHOPIFY = { SHOPIFY_STORE_DOMAIN: "", SHOPIFY_CLIENT_ID: "", SHOPIFY_CLIENT_SECRET: "", SHOPIFY_AUTH_MODE: "", SHOPIFY_APPS: "", STELLAR_MERCHANT_ADDRESS: "", SETAREH_TOKEN_ENCRYPTION_KEY: "" };

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "setareh-native-setup-"));
  const databasePath = join(directory, "setareh.db");
  const cli = (...args: string[]) => spawnSync(process.execPath, ["./node_modules/tsx/dist/cli.mjs", "src/merchant.ts", ...args], {
    cwd: backendDirectory, encoding: "utf8", timeout: 120_000,
    env: { ...process.env, ...NO_SHOPIFY, SETAREH_DATABASE_PATH: databasePath, SETAREH_USDC_PER_CLP: "0.001", SETAREH_BASE_URL: "https://api.setareh.example/", SETAREH_OPERATOR: "operadora" },
  });
  return { databasePath, cli, close: () => rmSync(directory, { recursive: true, force: true }) };
}

/** The service as a native-only instance runs it: no Shopify directory, no environment store, no OAuth routes. */
async function serve(databasePath: string, checkRecipient: RecipientChecker) {
  const restoreLogs = captureLogs(() => undefined);
  const db = new SetarehDatabase(databasePath);
  const config: SetarehConfig = { databasePath, merchantName: "unused", agentAuth: "off", stellarNetwork: "stellar:testnet", stellarAsset: "USDC", stellarMerchantAddress: "", facilitatorUrl: "http://127.0.0.1:9", maxQuoteUsdc: 30, quoteTtlMinutes: 10, usdcPerClp: 0.001 };
  const service = new CommerceService(config, db, composeDirectories({ native: createNativeDirectory(db) }), undefined, liveFxDouble(0.001));
  const server = createHttpApp(service, { checkRecipient }).listen(0, "127.0.0.1");
  const base = await new Promise<string>((done) => server.on("listening", () => { const address = server.address(); assert.ok(address && typeof address !== "string"); done(`http://127.0.0.1:${address.port}`); }));
  const submit = (token: string, fields: Record<string, string>, path = "/setup") => fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token, ...fields }) });
  const close = async () => { await new Promise<void>((done) => server.close(() => done())); db.close(); restoreLogs(); };
  return { base, db, service, submit, close };
}

const output = (result: ReturnType<typeof spawnSync>) => JSON.parse(String(result.stdout)) as Record<string, unknown>;

test("setup-link issues a native store's link, which opens a page without Shopify and activates the store", async () => {
  const run = fixture();
  try {
    assert.equal(run.cli("create-native", STORE, "--name", "Feria de Temuco").status, 0);
    const issued = run.cli("setup-link", STORE);
    assert.equal(issued.status, 0, issued.stderr);
    const body = output(issued);
    assert.deepEqual({ issued: body.issued, merchant: body.merchant, status: body.status, singleUse: body.singleUse }, { issued: true, merchant: STORE, status: "pending_setup", singleUse: true });
    const link = new URL(String(body.link));
    assert.equal(`${link.origin}${link.pathname}`, "https://api.setareh.example/setup", "an absolute link at the neutral path");
    const token = link.searchParams.get("token")!;
    assert.match(token, /^[A-Za-z0-9_-]{43}$/);
    assert.ok(Math.abs(new Date(String(body.expiresAt)).getTime() - (Date.now() + SETUP_TOKEN_TTL_MS)) < 120_000, "the same two hours as any setup link");
    // The log says a link was issued, for which store and by whom; the link itself appears on stdout only.
    assert.match(String(issued.stderr), /merchant\.setup_link_issued/);
    assert.match(String(issued.stderr), /operadora/);
    assert.ok(!String(issued.stderr).includes(token), "the token is never logged");

    const good = Keypair.random().publicKey();
    const untrusted = Keypair.random().publicKey();
    const app = await serve(run.databasePath, async (address) => (address === good ? { ok: true } : address === untrusted ? { ok: false, reason: "no_usdc_trustline" } : { ok: false, reason: "invalid_address" }));
    try {
      assert.ok(importCatalog(app.db, STORE, CATALOG).ok);
      assert.equal(app.db.getMerchant(STORE)?.stellarRecipient, "", "nothing the operator ran gave the store a payout address");
      await assert.rejects(app.service.searchCatalog(STORE, "", 5), /not enabled/, "a store that has not finished its setup sells nothing");

      const form = await fetch(`${app.base}${link.pathname}${link.search}`);
      assert.equal(form.status, 200);
      assert.equal(form.headers.get("cache-control"), "no-store");
      assert.equal(form.headers.get("referrer-policy"), "no-referrer");
      const html = await form.text();
      assert.doesNotMatch(html, /shopify/i, "a native store's page does not mention Shopify");
      assert.match(html, /Feria de Temuco/);
      assert.match(html, /action="\/setup"/);
      assert.match(html, /name="stellarRecipient"/);
      assert.match(html, /dura 2 horas/);
      assert.match(html, /pide uno nuevo a la persona de Setareh/);

      // Every validation of the Shopify page applies here too.
      const fields = { name: "Feria de Temuco", stellarRecipient: good, maxOrderUsdc: "40", maxDayUsdc: "120" };
      const secretKey = Keypair.random().secret();
      const pastedSecret = await app.submit(token, { ...fields, stellarRecipient: secretKey });
      assert.equal(pastedSecret.status, 422);
      const rejected = await pastedSecret.text();
      assert.ok(!rejected.includes(secretKey.slice(8)), "a secret key pasted by mistake does not come back in the page");
      assert.doesNotMatch(rejected, /shopify/i);
      const noTrustline = await app.submit(token, { ...fields, stellarRecipient: untrusted });
      assert.equal(noTrustline.status, 422);
      assert.match(await noTrustline.text(), /trustline/);
      assert.equal((await app.submit(token, { ...fields, maxOrderUsdc: "200" })).status, 422, "the daily cap cannot be below the per-order cap");
      assert.equal((await app.submit(token, { ...fields, maxOrderUsdc: "0" })).status, 422);
      assert.equal((await app.submit(token, { ...fields, name: "<b>x</b>" })).status, 422);
      assert.equal(app.db.getMerchant(STORE)?.status, "pending_setup", "a refused save spends nothing and activates nothing");

      // A native store's owner is taken from the saved page straight into the store's panel, already in session.
      const saved = await fetch(`${app.base}/setup`, { method: "POST", redirect: "manual", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token, ...fields }) });
      assert.equal(saved.status, 303);
      assert.equal(saved.headers.get("location"), "/panel?bienvenida=1", "a clean address: the spent token is not in it");
      assert.equal(saved.headers.get("cache-control"), "no-store");
      const sessionCookie = saved.headers.getSetCookie().find((value) => value.startsWith("setareh_panel="))!;
      assert.match(sessionCookie, /; Path=\/panel; .*HttpOnly; SameSite=Lax/);
      const done = await (await fetch(`${app.base}/panel?bienvenida=1`, { headers: { Cookie: sessionCookie.split(";")[0] } })).text();
      assert.match(done, /quedó activa/);
      assert.doesNotMatch(done, /shopify/i);
      const active = app.db.getMerchant(STORE)!;
      assert.deepEqual({ status: active.status, platform: active.platform, recipient: active.stellarRecipient, order: active.maxOrderUsdc, day: active.maxDayUsdc, by: active.configuredBy },
        { status: "active", platform: "native", recipient: good, order: 40, day: 120, by: "owner" });

      // Active means it can be quoted.
      const [{ variant }] = (await app.service.searchCatalog(STORE, "gato", 5)).products;
      const quote = await app.service.createQuote({ merchantId: STORE, items: [{ variantId: variant.id, quantity: 1 }], ...buyer });
      assert.deepEqual({ status: quote.status, payTo: quote.payment.payTo, amount: quote.payment.amount }, { status: "quoted", payTo: good, amount: "5.0000000" });

      // Single use, in the same words: no Shopify, no store named, no way to mint a link from the page.
      assert.equal((await app.submit(token, { ...fields, stellarRecipient: untrusted })).status, 410);
      const used = await fetch(`${app.base}/setup?token=${token}`);
      assert.equal(used.status, 410);
      const usedHtml = await used.text();
      assert.match(usedHtml, /ya se usó/);
      assert.doesNotMatch(usedHtml, /shopify|install\?shop/i);
      assert.equal(app.db.getMerchant(STORE)?.stellarRecipient, good);

      // An instance without Shopify OAuth serves the neutral path only.
      assert.equal((await fetch(`${app.base}/shopify/setup?token=${token}`)).status, 404);
      assert.equal((await fetch(`${app.base}/shopify/install?shop=x.myshopify.com`)).status, 404);
    } finally { await app.close(); }

    // The second link says what saving it will do to a store that is already set up.
    const again = output(run.cli("setup-link", STORE));
    assert.equal(again.status, "active");
    assert.match((again.notes as string[]).join(" "), /already has a payout address/);
  } finally { run.close(); }
});

test("setup-link refuses a Shopify store and an unknown one, and no command sets a payout address", () => {
  const run = fixture();
  try {
    const db = new SetarehDatabase(run.databasePath);
    db.registerInstalledMerchant("segunda-tienda.myshopify.com");
    db.close();
    const shopify = run.cli("setup-link", "segunda-tienda");
    assert.notEqual(shopify.status, 0);
    assert.match(String(shopify.stderr), /is on Shopify: its setup link is issued when its owner approves the app/);
    assert.doesNotMatch(String(shopify.stdout), /token=/, "no link is printed for it");
    const unknown = run.cli("setup-link", "no-existe");
    assert.notEqual(unknown.status, 0);
    assert.match(String(unknown.stderr), /Merchant no-existe is not registered/);
    assert.notEqual(run.cli("setup-link").status, 0, "a missing store is a usage error");

    assert.equal(run.cli("create-native", STORE, "--name", "Feria de Temuco").status, 0);
    const address = Keypair.random().publicKey();
    for (const args of [["setup-link", STORE, "--address", address], ["limits", STORE, "--order", "1", "--day", "2", "--address", address], ["enable", STORE]]) run.cli(...args);
    const after = new SetarehDatabase(run.databasePath);
    try {
      assert.equal(after.getMerchant(STORE)?.stellarRecipient, "", "whatever the operator passes, the address stays the owner's to enter");
      assert.equal(after.getMerchant(STORE)?.status, "pending_setup");
    } finally { after.close(); }
  } finally { run.close(); }
});

test("an expired, superseded or unknown link at /setup is refused in words that name neither Shopify nor a store", async () => {
  const run = fixture();
  const db = new SetarehDatabase(run.databasePath);
  db.createNativeMerchant({ id: STORE, name: "Feria de Temuco" });
  const stale = createSetupLink(db, STORE, Date.now() - SETUP_TOKEN_TTL_MS - 1_000, SETUP_PATH);
  const first = createSetupLink(db, STORE, Date.now(), SETUP_PATH);
  const second = createSetupLink(db, STORE, Date.now(), SETUP_PATH);
  db.close();
  const app = await serve(run.databasePath, async () => ({ ok: true }));
  try {
    const fields = { name: "Feria de Temuco", stellarRecipient: Keypair.random().publicKey(), maxOrderUsdc: "1", maxDayUsdc: "1" };
    const expired = await fetch(`${app.base}${stale}`);
    assert.equal(expired.status, 410);
    const expiredHtml = await expired.text();
    assert.match(expiredHtml, /venció/);
    assert.match(expiredHtml, /pídeselo a la persona de Setareh/);
    assert.doesNotMatch(expiredHtml, /shopify|feria-temuco|Feria de Temuco/i);
    assert.equal((await app.submit(new URLSearchParams(stale.split("?")[1]).get("token")!, fields)).status, 410, "an expired link saves nothing");

    assert.equal((await fetch(`${app.base}${first}`)).status, 410, "a new link cancels the one before it");
    assert.equal((await fetch(`${app.base}${second}`)).status, 200);

    for (const token of ["", "short", "A".repeat(43), randomBytes(32).toString("base64url")]) {
      const response = await fetch(`${app.base}/setup?token=${encodeURIComponent(token)}`);
      assert.equal(response.status, 410);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.doesNotMatch(await response.text(), /shopify|feria/i);
    }
    const posted = await app.submit("A".repeat(43), fields);
    assert.equal(posted.status, 410);
    assert.doesNotMatch(await posted.text(), /shopify/i);
    assert.equal(app.db.getMerchant(STORE)?.status, "pending_setup");
  } finally { await app.close(); run.close(); }
});

const SHOP = "feria-temuco.myshopify.com";
const app = { clientId: "client-id", clientSecret: "client-secret" };

function sign(params: URLSearchParams) {
  params.set("hmac", createHmac("sha256", app.clientSecret).update(queryHmacMessage(params)).digest("hex"));
  return params;
}

test("a Shopify store installing under the id of an existing native store is refused, and nothing of it is kept", async () => {
  const directory = mkdtempSync(join(tmpdir(), "setareh-id-collision-"));
  const lines: string[] = [];
  const restoreLogs = captureLogs((line) => lines.push(line));
  const db = new SetarehDatabase(join(directory, "setareh.db"));
  const payout = Keypair.random().publicKey();
  db.createNativeMerchant({ id: STORE, name: "Feria de Temuco" });
  db.completeMerchantSetup({ shopDomain: STORE, name: "Feria de Temuco", stellarRecipient: payout, maxOrderUsdc: 50, maxDayUsdc: 100 });
  const fetchImpl = (async () => new Response(JSON.stringify({ access_token: "access-1", scope: SHOPIFY_REQUIRED_SCOPES.join(","), expires_in: 3600, refresh_token: "refresh-1", refresh_token_expires_in: 7_776_000 }), { status: 200, headers: { "Content-Type": "application/json" } })) as typeof fetch;
  const oauth = new ShopifyOAuth({ db, cipher: new TokenCipher(randomBytes(32).toString("base64")), ...app, redirectUri: "https://api.setareh.example/shopify/oauth/callback", fetch: fetchImpl });
  const config: SetarehConfig = { databasePath: join(directory, "setareh.db"), merchantName: "unused", agentAuth: "off", stellarNetwork: "stellar:testnet", stellarAsset: "USDC", stellarMerchantAddress: "", facilitatorUrl: "http://127.0.0.1:9", maxQuoteUsdc: 30, quoteTtlMinutes: 10, usdcPerClp: 0.001 };
  const native = createNativeDirectory(db);
  const service = new CommerceService(config, db, composeDirectories({ native, shopify: { clientFor: () => { throw new Error("no Shopify store exists in this test"); } } }));
  const server = createHttpApp(service, { shopifyOAuth: oauth, checkRecipient: async () => ({ ok: true }) }).listen(0, "127.0.0.1");
  const base = await new Promise<string>((done) => server.on("listening", () => { const address = server.address(); assert.ok(address && typeof address !== "string"); done(`http://127.0.0.1:${address.port}`); }));
  try {
    assert.throws(() => db.registerInstalledMerchant(SHOP), (error: unknown) => error instanceof MerchantIdTakenError && error.merchantId === STORE, "refused by name, not by a constraint");

    const begin = await fetch(`${base}/shopify/install?${sign(new URLSearchParams({ shop: SHOP, timestamp: "1" }))}`, { redirect: "manual" });
    assert.equal(begin.status, 302);
    const state = new URL(begin.headers.get("location")!).searchParams.get("state")!;
    const callback = await fetch(`${base}/shopify/oauth/callback?${sign(new URLSearchParams({ code: "auth-code", shop: SHOP, state, timestamp: "2" }))}`, { redirect: "manual" });
    assert.equal(callback.status, 409, "a refusal the owner can read, not a 500");
    assert.equal(callback.headers.get("location"), null, "no setup link is handed out");
    const html = await callback.text();
    assert.match(html, /merchant_id_taken/);
    assert.match(html, /ya está en uso por otra tienda/);

    // The native store is exactly as it was, and no second store exists.
    const store = db.getMerchant(STORE)!;
    assert.deepEqual({ platform: store.platform, shopDomain: store.shopDomain, status: store.status, recipient: store.stellarRecipient }, { platform: "native", shopDomain: STORE, status: "active", recipient: payout });
    assert.equal(db.listMerchants().length, 1);
    assert.equal(db.getMerchantByShop(SHOP), undefined);
    // The tokens Shopify issued during the refused install are not kept.
    const installation = db.getShopifyInstallation(SHOP);
    assert.deepEqual({ status: installation?.status, access: installation?.accessTokenEnc, refresh: installation?.refreshTokenEnc }, { status: "uninstalled", access: null, refresh: null });
    assert.ok(lines.some((line) => line.includes("shopify.oauth.callback_rejected") && line.includes("merchant_id_taken")));

    // A store with any other handle still installs as before.
    const other = "otra-tienda.myshopify.com";
    const beginOther = await fetch(`${base}/shopify/install?${sign(new URLSearchParams({ shop: other, timestamp: "1" }))}`, { redirect: "manual" });
    const otherState = new URL(beginOther.headers.get("location")!).searchParams.get("state")!;
    const installed = await fetch(`${base}/shopify/oauth/callback?${sign(new URLSearchParams({ code: "auth-code", shop: other, state: otherState, timestamp: "2" }))}`, { redirect: "manual" });
    assert.equal(installed.status, 303);
    assert.match(installed.headers.get("location")!, /^\/shopify\/setup\?token=/);
    assert.equal(db.getMerchant("otra-tienda")?.status, "pending_setup");
  } finally {
    await new Promise<void>((done) => server.close(() => done()));
    db.close();
    restoreLogs();
    rmSync(directory, { recursive: true, force: true });
  }
});
