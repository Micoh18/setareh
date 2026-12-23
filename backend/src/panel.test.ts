import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { importCatalog } from "./catalog-import.js";
import { confirmingChain } from "./chain-double.test-support.js";
import { CommerceService } from "./commerce.js";
import type { SetarehConfig } from "./config.js";
import { SetarehDatabase } from "./db.js";
import { liveFxDouble } from "./fx-double.test-support.js";
import { createHttpApp } from "./http.js";
import { captureLogs } from "./log.js";
import { SETUP_PATH, createSetupLink } from "./merchant-setup.js";
import { createNativeDirectory } from "./native-store.js";
import { explorerUrl } from "./panel-pages.js";
import { DEFAULT_PANEL_SESSION_LIMITS, PANEL_LOGIN_TTL_MS, createPanelLink, csrfTokenFor, peekPanelLink, readPanelSession, startPanelSession } from "./panel-session.js";
import { readTypedPrice, type PanelOptions } from "./panel.js";
import { composeDirectories } from "./store-platform.js";

/**
 * The store panel over HTTP, as a browser uses it: entering with a link, what a session can reach, what a
 * request from elsewhere cannot do, and the owner's work in it (catalog, import, orders).
 */

const backendDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const A = "feria-temuco";
const B = "otra-feria";
const RATE = 0.001;
const HEADER = "sku,product,variant,price_clp,stock,policy,image_url,status";
const CATALOG_A = [HEADER, "GATO-AZUL,Gato mago,Azul,5000,5,DENY,,active", "GATO-ROJO,Gato mago,Rojo,5500,2,DENY,,active", "TAZA-01,Taza de greda,,12990,,DENY,,active"].join("\n");
const CATALOG_B = [HEADER, "SECRETO-B,Producto secreto de B,,9000,4,DENY,,active"].join("\n");
const address = { address1: "Calle <b>Los Aromos</b> 123", address2: "Depto 4", city: "Temuco", province: "Araucanía", country: "CL", zip: "4780000", firstName: "Ana", lastName: "Díaz", phone: "+56911112222" };
const buyer = { email: "ana.diaz@example.com", shippingAddress: address, userConfirmed: true as const };
const NO_SHOPIFY = { SHOPIFY_STORE_DOMAIN: "", SHOPIFY_CLIENT_ID: "", SHOPIFY_CLIENT_SECRET: "", SHOPIFY_AUTH_MODE: "", SHOPIFY_APPS: "", STELLAR_MERCHANT_ADDRESS: "", SETAREH_TOKEN_ENCRYPTION_KEY: "", SETAREH_PUBNET: "", SETAREH_FX_MODE: "fixed", SETAREH_USDC_PER_CLP: String(RATE) };

type Jar = Array<{ name: string; value: string; path: string }>;

/** A browser as far as these tests need one: it keeps cookies by path, never follows a redirect on its own, and reads forms. */
function browser(base: string) {
  const jar: Jar = [];
  const cookieHeader = (path: string) => jar.filter((entry) => path === entry.path || path.startsWith(`${entry.path}/`)).sort((a, b) => b.path.length - a.path.length).map((entry) => `${entry.name}=${entry.value}`).join("; ");
  const remember = (response: Response) => {
    for (const line of response.headers.getSetCookie()) {
      const [pair, ...attributes] = line.split(";").map((part) => part.trim());
      const name = pair.slice(0, pair.indexOf("="));
      const value = pair.slice(pair.indexOf("=") + 1);
      const path = attributes.find((attribute) => attribute.toLowerCase().startsWith("path="))?.slice(5) ?? "/";
      const existing = jar.findIndex((entry) => entry.name === name && entry.path === path);
      if (existing >= 0) jar.splice(existing, 1);
      if (!attributes.some((attribute) => /^max-age=0$/i.test(attribute))) jar.push({ name, value, path });
    }
    return response;
  };
  const request = async (path: string, init: RequestInit & { headers?: Record<string, string> } = {}) => {
    const cookies = cookieHeader(path.split("?")[0]);
    return remember(await fetch(`${base}${path}`, { redirect: "manual", ...init, headers: { ...(cookies ? { Cookie: cookies } : {}), ...init.headers } }));
  };
  const get = (path: string, headers: Record<string, string> = {}) => request(path, { headers });
  const post = (path: string, fields: Record<string, string>, headers: Record<string, string> = {}) => request(path, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(fields) });
  let csrf = "";
  /** Reads a page and remembers the CSRF token its forms carry. */
  const open = async (path: string) => { const response = await get(path); const html = await response.text(); csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? csrf; return { response, html }; };
  /** Posts a form of the panel with the token of the last page opened. */
  const submit = (path: string, fields: Record<string, string> = {}, headers: Record<string, string> = {}) => post(path, { csrf, ...fields }, headers);
  return { jar, get, post, open, submit, csrf: () => csrf, cookie: (name: string) => jar.find((entry) => entry.name === name)?.value };
}

async function harness(options: { panel?: PanelOptions; baseUrl?: string } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "setareh-panel-"));
  const lines: string[] = [];
  const restoreLogs = captureLogs((line) => lines.push(line));
  const databasePath = join(directory, "setareh.db");
  const db = new SetarehDatabase(databasePath);
  const payout = Keypair.random().publicKey();
  for (const [id, name, catalog] of [[A, "Feria de Temuco", CATALOG_A], [B, "Otra Feria", CATALOG_B]]) {
    db.createNativeMerchant({ id, name });
    db.completeMerchantSetup({ shopDomain: id, name, stellarRecipient: payout, maxOrderUsdc: 50, maxDayUsdc: 500 });
    assert.ok(importCatalog(db, id, catalog).ok);
  }
  const config: SetarehConfig = { databasePath, merchantName: "unused", agentAuth: "off", stellarNetwork: "stellar:testnet", stellarAsset: "USDC", stellarMerchantAddress: "", facilitatorUrl: "http://127.0.0.1:9", maxQuoteUsdc: 30, quoteTtlMinutes: 10, usdcPerClp: RATE, verification: { attempts: 2, delayMs: 10 }, ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}) };
  const service = new CommerceService(config, db, composeDirectories({ native: createNativeDirectory(db) }), confirmingChain(payout, 100_000_000n), liveFxDouble(RATE));
  const server = createHttpApp(service, { checkRecipient: async () => ({ ok: true }), panel: { loginAttemptsPerHour: 1000, ...options.panel } }).listen(0, "127.0.0.1");
  const base = await new Promise<string>((done) => server.on("listening", () => { const bound = server.address(); assert.ok(bound && typeof bound !== "string"); done(`http://127.0.0.1:${bound.port}`); }));
  const variant = (merchantId: string, sku: string) => db.listNativeVariants(merchantId).find((candidate) => candidate.sku === sku)!;
  const key = (merchantId: string, sku: string) => variant(merchantId, sku).id.split("/").pop()!;
  let orders = 0;
  /** A paid, verified order of `quantity` × the store's `sku` (10 USDC with the defaults for store A). */
  const order = async (merchantId: string, sku: string, quantity: number) => {
    const quote = await service.createQuote({ merchantId, items: [{ variantId: variant(merchantId, sku).id, quantity }], ...buyer });
    const hash = (orders += 1).toString(16).padStart(64, "c");
    service.getPayableQuote(quote.quoteId);
    service.markPaymentSubmitted(quote.quoteId, {});
    db.recordPaymentSettled({ quoteId: quote.quoteId, network: "stellar:testnet", asset: "USDC", amount: db.getQuote(quote.quoteId)!.totalUsdc, payTo: payout, paymentPayloadHash: "test", transactionHash: hash, receipt: { transaction: hash } });
    db.recordPaymentVerification(quote.quoteId, { verdict: "verified" }, new Date().toISOString());
    const placed = await service.placePaidOrder(quote.quoteId, true);
    return { name: placed.shopifyOrder.name, hash, quoteId: quote.quoteId };
  };
  /** A browser that went through a fresh login link of the store. */
  const enter = async (merchantId: string) => {
    const client = browser(base);
    const link = createPanelLink(db, merchantId);
    const token = new URL(link, base).searchParams.get("token")!;
    const confirm = await (await client.get(link)).text();
    const entered = await client.post("/panel/entrar", { token, entrada: /name="entrada" value="([^"]+)"/.exec(confirm)![1] });
    assert.equal(entered.status, 303);
    await client.open("/panel");
    return client;
  };
  const close = async () => { await new Promise<void>((done) => server.close(() => done())); db.close(); restoreLogs(); rmSync(directory, { recursive: true, force: true }); };
  return { base, db, service, databasePath, lines, variant, key, order, enter, close };
}

const snapshot = (db: SetarehDatabase, merchantId: string) => db.listNativeVariants(merchantId).map((variant) => [variant.sku, variant.productTitle, variant.title, variant.priceClp, variant.stock, variant.policy, variant.status]);

test("panel-link issues a single-use link for an active native store only, logs no token, and --revoke ends every session", () => {
  const directory = mkdtempSync(join(tmpdir(), "setareh-panel-cli-"));
  const databasePath = join(directory, "setareh.db");
  const cli = (...args: string[]) => spawnSync(process.execPath, ["./node_modules/tsx/dist/cli.mjs", "src/merchant.ts", ...args], { cwd: backendDirectory, encoding: "utf8", timeout: 120_000, env: { ...process.env, ...NO_SHOPIFY, SETAREH_DATABASE_PATH: databasePath, SETAREH_BASE_URL: "https://api.setareh.example/", SETAREH_OPERATOR: "operadora" } });
  try {
    assert.equal(cli("create-native", A, "--name", "Feria de Temuco").status, 0);
    const early = cli("panel-link", A);
    assert.notEqual(early.status, 0, "a store that has not finished its setup enters through its setup link");
    assert.match(early.stderr, /has not finished its setup/);
    assert.notEqual(cli("panel-link", "no-existe").status, 0);
    assert.notEqual(cli("panel-link").status, 0);
    const setup = new SetarehDatabase(databasePath);
    setup.completeMerchantSetup({ shopDomain: A, name: "Feria de Temuco", stellarRecipient: Keypair.random().publicKey(), maxOrderUsdc: 10, maxDayUsdc: 20 });
    setup.registerInstalledMerchant("tienda-shopify.myshopify.com");
    setup.close();
    const shopify = cli("panel-link", "tienda-shopify");
    assert.notEqual(shopify.status, 0);
    assert.match(shopify.stderr, /the panel only serves native stores/);

    const issued = cli("panel-link", A);
    assert.equal(issued.status, 0, issued.stderr);
    const body = JSON.parse(issued.stdout) as Record<string, any>;
    const link = new URL(body.link);
    assert.equal(`${link.origin}${link.pathname}`, "https://api.setareh.example/panel/entrar");
    const token = link.searchParams.get("token")!;
    assert.match(token, /^[A-Za-z0-9_-]{43}$/);
    assert.deepEqual({ issued: body.issued, merchant: body.merchant, singleUse: body.singleUse, openSessions: body.openSessions }, { issued: true, merchant: A, singleUse: true, openSessions: 0 });
    assert.ok(Math.abs(new Date(body.expiresAt).getTime() - (Date.now() + PANEL_LOGIN_TTL_MS)) < 120_000, "one hour unless asked otherwise");
    assert.match(issued.stderr, /panel\.link_issued/);
    assert.match(issued.stderr, /operadora/);
    assert.ok(!issued.stderr.includes(token), "the token is on stdout only, never in the log");
    assert.ok(Math.abs(new Date(JSON.parse(cli("panel-link", A, "--minutes", "5").stdout).expiresAt).getTime() - (Date.now() + 5 * 60_000)) < 120_000);
    for (const minutes of ["0", "1.5", "9999", "abc"]) assert.notEqual(cli("panel-link", A, "--minutes", minutes).status, 0, minutes);

    const db = new SetarehDatabase(databasePath);
    const session = startPanelSession(db, A);
    const pendingLink = createPanelLink(db, A);
    db.close();
    assert.notEqual(cli("panel-link", A, "--revoke").status, 0, "the id must be repeated");
    assert.notEqual(cli("panel-link", A, "--revoke", B).status, 0);
    const revoked = cli("panel-link", A, "--revoke", A);
    assert.equal(revoked.status, 0, revoked.stderr);
    assert.equal(JSON.parse(revoked.stdout).sessionsEnded, 1);
    assert.match(revoked.stderr, /panel\.sessions_revoked/);
    const after = new SetarehDatabase(databasePath);
    try {
      assert.equal(readPanelSession(after, `setareh_panel=${session.sessionId}`), undefined, "the open session is over");
      assert.equal(after.countPanelSessions(A), 0);
      assert.equal(peekPanelLink(after, new URLSearchParams(pendingLink.split("?")[1]).get("token")), undefined, "and the link nobody had used yet is cancelled");
    } finally { after.close(); }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("a login link opens nothing by itself, opens one session when its button is pressed, and never works again", async () => {
  const run = await harness();
  try {
    const client = browser(run.base);
    const link = createPanelLink(run.db, A);
    const token = new URL(link, run.base).searchParams.get("token")!;

    // Without a session every address under /panel answers alike, whether it exists or not.
    for (const path of ["/panel", "/panel/catalogo", "/panel/pedidos/S1001", "/panel/no-existe", "/panel/catalogo/importar/00000000-0000-4000-8000-000000000000"]) {
      const anonymous = await client.get(path);
      assert.deepEqual([anonymous.status, anonymous.headers.get("location")], [303, "/panel/entrar"], path);
      assert.equal(anonymous.headers.get("cache-control"), "no-store");
    }
    assert.equal((await client.post("/panel/catalogo/nuevo", { nombre: "x" })).status, 303, "a POST without a session changes nothing and is sent to the door");
    assert.equal((await client.get("/panel/entrar")).status, 401);

    // Opening the link (as a message preview or a mail scanner would) shows a page with one button and spends nothing.
    for (let visit = 0; visit < 2; visit += 1) {
      const shown = await client.get(link);
      assert.equal(shown.status, 200);
      assert.equal(shown.headers.get("referrer-policy"), "no-referrer");
      const html = await shown.text();
      assert.match(html, /Entrar al panel de tu tienda/);
      assert.match(html, /Feria de Temuco/);
      assert.match(html, /<form method="post" action="\/panel\/entrar">/);
    }
    assert.equal(client.cookie("setareh_panel"), undefined, "no session yet");
    assert.equal((await client.get("/panel")).status, 303);

    const confirm = await (await client.get(link)).text();
    const entered = await client.post("/panel/entrar", { token, entrada: /name="entrada" value="([^"]+)"/.exec(confirm)![1] });
    assert.deepEqual([entered.status, entered.headers.get("location")], [303, "/panel"], "the browser ends on an address without the token");
    const setCookie = entered.headers.getSetCookie().find((value) => value.startsWith("setareh_panel="))!;
    assert.match(setCookie, /^setareh_panel=[A-Za-z0-9_-]{43}; Path=\/panel; Max-Age=\d+; HttpOnly; SameSite=Lax$/, "HttpOnly, SameSite=Lax, only sent under /panel; no Secure on localhost without TLS");
    assert.ok(Number(/Max-Age=(\d+)/.exec(setCookie)![1]) <= DEFAULT_PANEL_SESSION_LIMITS.absoluteMs / 1000);
    assert.equal(client.cookie("setareh_panel_entrada"), undefined, "the login form's own cookie is cleared");

    const home = await client.open("/panel");
    assert.equal(home.response.status, 200);
    assert.match(home.html, /Feria de Temuco/);
    assert.ok(!home.html.includes(client.cookie("setareh_panel")!), "the session id is never written into a page");
    // The cookie is not offered to any other route of the service.
    assert.equal(client.jar.filter((entry) => entry.name === "setareh_panel" && "/v1/catalog".startsWith(entry.path)).length, 0);

    // Replay: the same link, in the same browser or another, with or without its form.
    const again = await client.get(link);
    assert.equal(again.status, 410);
    const used = await again.text();
    const other = browser(run.base);
    const replay = await other.post("/panel/entrar", { token, entrada: "x" });
    assert.equal(replay.status, 403);
    const unknown = await other.get(`/panel/entrar?token=${"A".repeat(43)}`);
    assert.equal(unknown.status, 410);
    const strip = (html: string) => html.replace(/nonce="[^"]+"/g, "");
    assert.equal(strip(await unknown.text()), strip(used), "a used link and one that never existed are told apart by nothing");
    for (const bad of ["", "short", "../../etc", `${token}x`]) assert.equal((await other.get(`/panel/entrar?token=${encodeURIComponent(bad)}`)).status, 410);
    // Even with a valid login form of its own, a spent token opens nothing.
    const fresh = createPanelLink(run.db, B);
    const freshForm = await (await other.get(fresh)).text();
    assert.equal((await other.post("/panel/entrar", { token, entrada: /name="entrada" value="([^"]+)"/.exec(freshForm)![1] })).status, 410);
    assert.equal(other.cookie("setareh_panel"), undefined);

    // Leaving ends the session on the server: the cookie, kept by whoever copied it, opens nothing.
    const stolen = client.cookie("setareh_panel")!;
    const left = await client.submit("/panel/salir");
    assert.equal(left.status, 200);
    assert.match(await left.text(), /Cerraste la sesión/);
    assert.equal(client.cookie("setareh_panel"), undefined);
    assert.equal((await fetch(`${run.base}/panel`, { redirect: "manual", headers: { Cookie: `setareh_panel=${stolen}` } })).status, 303);

    // Session events are logged with the store and nothing secret.
    const log = run.lines.join("\n");
    assert.match(log, /"event":"panel\.session_started".*"merchantId":"feria-temuco"/);
    assert.match(log, /"event":"panel\.session_ended"/);
    for (const secret of [token, stolen, csrfTokenFor(stolen)]) assert.ok(!log.includes(secret), "no token, session id or CSRF token in any log line");
  } finally { await run.close(); }
});

test("a session ends when idle too long, at its absolute lifetime, and when the operator revokes it; a new link cancels the one before", async () => {
  const run = await harness({ panel: { sessionLimits: { idleMs: 400, absoluteMs: 60_000 } } });
  try {
    // By the clock, on the stored session: 12 hours idle, 7 days in all.
    const hour = 60 * 60_000;
    const t0 = Date.now();
    const session = startPanelSession(run.db, A, DEFAULT_PANEL_SESSION_LIMITS, t0);
    const cookie = `setareh_panel=${session.sessionId}`;
    const at = (ms: number) => readPanelSession(run.db, cookie, DEFAULT_PANEL_SESSION_LIMITS, t0 + ms)?.merchantId;
    assert.equal(at(11 * hour), A, "used within the idle limit: alive, and the use is recorded");
    assert.equal(at(22 * hour), A, "eleven hours after its last use, not twenty-two");
    assert.equal(at(22 * hour + 12 * hour + 1000), undefined, "twelve hours without use end it");
    const steady = startPanelSession(run.db, A, DEFAULT_PANEL_SESSION_LIMITS, t0);
    const steadyAt = (ms: number) => readPanelSession(run.db, `setareh_panel=${steady.sessionId}`, DEFAULT_PANEL_SESSION_LIMITS, t0 + ms)?.merchantId;
    for (let used = 6 * hour; used < 7 * 24 * hour; used += 6 * hour) assert.equal(steadyAt(used), A);
    assert.equal(steadyAt(7 * 24 * hour + 1000), undefined, "seven days end it however much it was used");
    for (const malformed of ["setareh_panel=", "setareh_panel=short", `setareh_panel=${"A".repeat(43)}`, "other=1", ""]) assert.equal(readPanelSession(run.db, malformed), undefined);

    // Over HTTP, with an idle limit of 400 ms.
    const client = await run.enter(A);
    assert.equal((await client.get("/panel")).status, 200);
    await new Promise((done) => setTimeout(done, 550));
    const idle = await client.get("/panel");
    assert.deepEqual([idle.status, idle.headers.get("location")], [303, "/panel/entrar"]);
    assert.equal(client.cookie("setareh_panel"), undefined, "the dead cookie is cleared");

    // Revocation ends every session of the store at once, and only of that store.
    run.db.revokePanelSessions(A);
    const first = await run.enter(A);
    const second = await run.enter(A);
    const neighbour = await run.enter(B);
    assert.equal(run.db.countPanelSessions(A), 2);
    assert.equal(run.db.revokePanelSessions(A), 2);
    assert.equal(run.db.countPanelSessions(A), 0);
    assert.equal((await first.get("/panel")).status, 303);
    assert.equal((await second.get("/panel")).status, 303);
    assert.equal((await neighbour.get("/panel")).status, 200);

    // A newer link is the only one that works.
    const older = createPanelLink(run.db, A);
    const newer = createPanelLink(run.db, A);
    assert.equal((await browser(run.base).get(older)).status, 410);
    assert.equal((await browser(run.base).get(newer)).status, 200);
    // And a link past its hour is no better than none.
    const expired = createPanelLink(run.db, A, Date.now() - PANEL_LOGIN_TTL_MS - 1000);
    assert.equal((await browser(run.base).get(expired)).status, 410);
  } finally { await run.close(); }
});

test("a planted session cookie opens nothing, a login form posted from another site is refused, and attempts are rate limited", async () => {
  const run = await harness({ panel: { loginAttemptsPerHour: 10 } });
  try {
    // Fixation: the attacker chooses a session id and gets the victim's browser to hold it before logging in.
    const planted = "P".repeat(43);
    const victim = browser(run.base);
    victim.jar.push({ name: "setareh_panel", value: planted, path: "/panel" });
    const link = createPanelLink(run.db, A);
    const token = new URL(link, run.base).searchParams.get("token")!;
    const form = await (await victim.get(link)).text();
    const nonce = /name="entrada" value="([^"]+)"/.exec(form)![1];

    // Login CSRF: another site posts the form to put this browser into a store of the attacker's choosing.
    assert.equal((await browser(run.base).post("/panel/entrar", { token, entrada: nonce })).status, 403, "no cookie from the login page in this browser");
    assert.equal((await victim.post("/panel/entrar", { token, entrada: nonce }, { "Sec-Fetch-Site": "cross-site" })).status, 403);
    assert.equal((await victim.post("/panel/entrar", { token, entrada: nonce }, { Origin: "https://evil.example" })).status, 403);
    assert.equal((await victim.post("/panel/entrar", { token, entrada: "Z".repeat(43) })).status, 403);
    assert.equal(victim.cookie("setareh_panel"), planted, "none of those opened a session");

    // None of the refusals spent the link: the owner can still use it.
    assert.equal((await victim.post("/panel/entrar", { token, entrada: nonce }, { Origin: "null", "Sec-Fetch-Site": "same-origin" })).status, 303, "a same-origin form under no-referrer sends Origin: null");
    const real = victim.cookie("setareh_panel")!;
    assert.notEqual(real, planted, "the session id is the server's, never one the browser brought");
    assert.equal((await fetch(`${run.base}/panel`, { redirect: "manual", headers: { Cookie: `setareh_panel=${planted}` } })).status, 303, "the planted id opens nothing, before or after");
    assert.equal((await victim.get("/panel")).status, 200);

    // Entering again in the same browser ends the session it held.
    const secondLink = createPanelLink(run.db, A);
    const secondForm = await (await victim.get(secondLink)).text();
    assert.equal((await victim.post("/panel/entrar", { token: new URL(secondLink, run.base).searchParams.get("token")!, entrada: /name="entrada" value="([^"]+)"/.exec(secondForm)![1] })).status, 303);
    assert.equal((await fetch(`${run.base}/panel`, { redirect: "manual", headers: { Cookie: `setareh_panel=${real}` } })).status, 303);

    // Eight openings and redemptions so far count against this address; the limit here is ten an hour, right or wrong.
    const guesser = browser(run.base);
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 4; attempt += 1) statuses.push((await guesser.get(`/panel/entrar?token=${Keypair.random().publicKey().slice(0, 43)}`)).status);
    assert.deepEqual(statuses, [410, 410, 429, 429]);
    const valid = await guesser.get(createPanelLink(run.db, B));
    assert.equal(valid.status, 429, "once over the limit, a valid link is not looked at either");
    assert.equal(valid.headers.get("retry-after"), "3600");
    assert.equal((await guesser.post("/panel/entrar", { token, entrada: nonce })).status, 429);
    assert.equal((await victim.get("/panel")).status, 200, "sessions already open are not affected");
  } finally { await run.close(); }
});

test("a native store's setup page opens the panel only for the browser that sent the form itself", async () => {
  const run = await harness();
  try {
    const fields = { name: "Tercera Feria", stellarRecipient: Keypair.random().publicKey(), maxOrderUsdc: "10", maxDayUsdc: "20" };
    const setup = (id: string) => { run.db.createNativeMerchant({ id, name: id }); return new URL(createSetupLink(run.db, id, Date.now(), SETUP_PATH), run.base).searchParams.get("token")!; };
    // Another site posts the setup form with a link of its own store, to leave this browser inside that store.
    const crossSite = await browser(run.base).post("/setup", { token: setup("tercera"), ...fields }, { "Sec-Fetch-Site": "cross-site" });
    assert.equal(crossSite.status, 200);
    assert.match(await crossSite.text(), /quedó activa/);
    assert.equal(crossSite.headers.getSetCookie().length, 0, "the setup is saved as it always was, and no session is opened");
    assert.equal(run.db.getMerchant("tercera")?.status, "active");
    assert.equal(run.db.countPanelSessions("tercera"), 0);
    // The owner's own browser is taken to the panel, in session.
    const owner = browser(run.base);
    const own = await owner.post("/setup", { token: setup("cuarta"), ...fields }, { "Sec-Fetch-Site": "same-origin" });
    assert.deepEqual([own.status, own.headers.get("location")], [303, "/panel?bienvenida=1"]);
    assert.match((await owner.open("/panel?bienvenida=1")).html, /Tu tienda quedó activa/);
    assert.match((await owner.open("/panel")).html, /Tu catálogo está vacío/);
    assert.doesNotMatch((await owner.open("/panel")).html, /quedó activa/, "the welcome is only for the first page");
  } finally { await run.close(); }
});

test("with a public https address the session cookie is Secure", async () => {
  const run = await harness({ baseUrl: "https://api.setareh.example" });
  try {
    const client = browser(run.base);
    const link = createPanelLink(run.db, A);
    const shown = await client.get(link);
    assert.match(shown.headers.getSetCookie().join("\n"), /setareh_panel_entrada=[^;]+; Path=\/panel\/entrar; Max-Age=3600; HttpOnly; SameSite=Lax; Secure/);
    const entered = await client.post("/panel/entrar", { token: new URL(link, run.base).searchParams.get("token")!, entrada: /name="entrada" value="([^"]+)"/.exec(await shown.text())![1] });
    assert.match(entered.headers.getSetCookie().find((value) => value.startsWith("setareh_panel="))!, /; HttpOnly; SameSite=Lax; Secure$/);
    // A form posted from the public address is the panel's own.
    await client.open("/panel");
    assert.equal((await client.submit("/panel/salir", {}, { Origin: "https://api.setareh.example", "Sec-Fetch-Site": "same-origin" })).status, 200);
  } finally { await run.close(); }
});

test("every panel response forbids caching, framing, referrers and any script or style but its own; the API is untouched", async () => {
  const run = await harness();
  try {
    const client = await run.enter(A);
    await run.order(A, "GATO-AZUL", 1);
    const responses = [
      await client.get("/panel"), await client.get("/panel/catalogo"), await client.get("/panel/catalogo/nuevo"), await client.get("/panel/catalogo/importar"), await client.get("/panel/pedidos"), await client.get("/panel/pedidos/S1001"),
      await client.get("/panel/no-existe"), await client.post("/panel/catalogo/nuevo", { nombre: "x" }), await browser(run.base).get("/panel"), await browser(run.base).get("/panel/entrar?token=x"), await browser(run.base).get(createPanelLink(run.db, B)),
      await client.get("/panel/catalogo/exportar.csv"),
    ];
    assert.deepEqual(responses.map((response) => response.status), [200, 200, 200, 200, 200, 200, 404, 403, 303, 410, 200, 200]);
    for (const response of responses) {
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.headers.get("referrer-policy"), "no-referrer");
      assert.equal(response.headers.get("x-frame-options"), "DENY");
      assert.equal(response.headers.get("x-content-type-options"), "nosniff");
      const policy = response.headers.get("content-security-policy")!;
      assert.match(policy, /^default-src 'none'; style-src 'nonce-([A-Za-z0-9+/=]+)'; script-src 'nonce-\1'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'$/);
      assert.doesNotMatch(policy, /unsafe-inline|unsafe-eval|\*/);
      if (response.status === 303 || !response.headers.get("content-type")?.includes("html")) continue;
      const html = await response.text();
      const nonce = /'nonce-([^']+)'/.exec(policy)![1];
      // Everything inline carries this response's nonce, and nothing is loaded from anywhere.
      assert.deepEqual([...html.matchAll(/<(?:style|script)\b([^>]*)>/g)].map((match) => match[1].trim()), html.includes("<script") ? [`nonce="${nonce}"`, `nonce="${nonce}"`] : [`nonce="${nonce}"`]);
      assert.doesNotMatch(html, /\sstyle="|\son[a-z]+="|<link\b|<img\b|<iframe\b|src="http/i);
      assert.match(html, /<html lang="es">/);
      assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1">/);
    }
    // Two responses never share a nonce.
    assert.notEqual(responses[0].headers.get("content-security-policy"), responses[1].headers.get("content-security-policy"));
    // Downloads are files, not pages.
    assert.match(responses[11].headers.get("content-type")!, /^text\/csv/);
    assert.match(responses[11].headers.get("content-disposition")!, /^attachment; filename="catalogo-setareh\.csv"$/);

    // The agents' API answers as before and never sets a cookie.
    const catalog = await fetch(`${run.base}/v1/catalog?merchantId=${A}&query=gato`);
    assert.equal(catalog.status, 200);
    assert.equal(catalog.headers.getSetCookie().length, 0);
    assert.equal(catalog.headers.get("content-security-policy"), null);
    assert.equal(((await catalog.json()) as { products: unknown[] }).products.length, 2);
    assert.equal((await fetch(`${run.base}/health`)).status, 200);
  } finally { await run.close(); }
});

test("a request that changes something needs the CSRF token of its own session and must not come from another site", async () => {
  const run = await harness();
  try {
    const client = await run.enter(A);
    const neighbour = await run.enter(B);
    const path = `/panel/catalogo/variantes/${run.key(A, "GATO-AZUL")}`;
    const fields = { precio: "1", stock: "1", estado: "draft" };
    const before = snapshot(run.db, A);
    const refused = [
      await client.post(path, fields),
      await client.post(path, { ...fields, csrf: "" }),
      await client.post(path, { ...fields, csrf: "x".repeat(43) }),
      await client.post(path, { ...fields, csrf: neighbour.csrf() }),
      await client.submit(path, fields, { "Sec-Fetch-Site": "cross-site" }),
      await client.submit(path, fields, { "Sec-Fetch-Site": "same-site" }),
      await client.submit(path, fields, { Origin: "https://evil.example" }),
      await client.post("/panel/salir", {}),
      await client.post("/panel/catalogo/importar", { contenido: CATALOG_B }),
      await client.post("/panel/catalogo/nuevo", { nombre: "Colado", v1_precio: "1" }),
      await client.post(`${path}/quitar`, {}),
    ];
    assert.deepEqual(refused.map((response) => response.status), refused.map(() => 403));
    assert.match(await refused[0].text(), /No se pudo confirmar la acción/);
    assert.deepEqual(snapshot(run.db, A), before, "none of them changed anything");
    assert.equal((await client.get("/panel")).status, 200, "nor ended the session");
    assert.ok(run.lines.some((line) => line.includes("panel.request_rejected") && line.includes('"reason":"csrf"') && line.includes(A)));
    // A GET never changes anything, whatever it carries.
    assert.equal((await client.get(`${path}?precio=1&stock=1&estado=draft&csrf=${client.csrf()}`)).status, 404);
    assert.deepEqual(snapshot(run.db, A), before);

    // The token is the session's own: the same form with it is accepted.
    assert.notEqual(client.csrf(), neighbour.csrf());
    assert.equal(client.csrf(), csrfTokenFor(client.cookie("setareh_panel")!));
    assert.equal((await client.submit(path, fields, { Origin: run.base, "Sec-Fetch-Site": "same-origin" })).status, 303);
    assert.deepEqual([run.variant(A, "GATO-AZUL").priceClp, run.variant(A, "GATO-AZUL").status], [1, "draft"]);
  } finally { await run.close(); }
});

test("a session only ever sees and changes its own store: another store's variant, order and import preview do not exist for it", async () => {
  const run = await harness();
  try {
    await run.order(A, "GATO-AZUL", 1);
    await run.order(B, "SECRETO-B", 1);
    const second = await run.order(B, "SECRETO-B", 1);
    assert.equal(second.name, "#S1002", "store B has an order number store A does not");
    // As if paid with real money, so that B can mark it shipped.
    new DatabaseSync(run.databasePath).exec(`UPDATE native_draft SET test = 0 WHERE merchant_id = '${B}'`);
    const a = await run.enter(A);
    const b = await run.enter(B);

    // B prepares an import of its own and marks an order shipped.
    await b.open("/panel/catalogo/importar");
    const uploaded = await b.submit("/panel/catalogo/importar", { contenido: [HEADER, "SECRETO-B,Producto secreto de B,,9500,4,DENY,,active"].join("\n") });
    const previewPath = uploaded.headers.get("location")!;
    assert.match(previewPath, /^\/panel\/catalogo\/importar\/[0-9a-f-]{36}$/);
    await b.open("/panel/pedidos/S1002");
    assert.equal((await b.submit("/panel/pedidos/S1002/despacho", { estado: "shipped", nota: "Starken 123" })).status, 303);
    const beforeB = { catalog: snapshot(run.db, B), fulfilment: [...run.db.listOrderFulfilments(B)] };

    // A, with a perfectly valid session and token of its own, asks for each of B's things by id.
    await a.open("/panel");
    const keyB = run.key(B, "SECRETO-B");
    const attempts = [
      await a.submit(`/panel/catalogo/variantes/${keyB}`, { precio: "1", stock: "0", estado: "archived" }),
      await a.submit(`/panel/catalogo/variantes/${keyB}/quitar`),
      await a.get("/panel/pedidos/S1002"),
      await a.submit("/panel/pedidos/S1002/despacho", { estado: "pending" }),
      await a.get(previewPath),
      await a.submit(`${previewPath}/confirmar`, { stock: "replace", pausar: "1" }),
      await a.submit(`${previewPath}/cancelar`),
    ];
    assert.deepEqual(attempts.map((response) => response.status), attempts.map(() => 404));
    // The same answer, word for word, as for an id that never existed anywhere.
    const missing = await a.submit("/panel/catalogo/variantes/00000000-0000-4000-8000-000000000000", { precio: "1", stock: "0", estado: "archived" });
    const strip = (html: string) => html.replace(/nonce(?:="|-)[^"']+/g, "");
    assert.equal(strip(await attempts[0].text()), strip(await missing.text()));
    for (const response of attempts.slice(2)) assert.doesNotMatch(await response.text(), /secreto|Starken|Otra Feria/i);
    assert.deepEqual({ catalog: snapshot(run.db, B), fulfilment: [...run.db.listOrderFulfilments(B)] }, beforeB, "nothing of B changed");
    assert.equal((await b.get(previewPath)).status, 200, "and B's preview is still there for B");

    // Nothing of B shows on any of A's pages or downloads, and S1001 is A's own order, not B's.
    for (const path of ["/panel", "/panel/catalogo", "/panel/catalogo?q=secreto&archivados=1", "/panel/pedidos", "/panel/pedidos/S1001", "/panel/catalogo/exportar.csv"]) {
      const body = await (await a.get(path)).text();
      assert.doesNotMatch(body, /SECRETO-B|Producto secreto|Otra Feria/, path);
    }
    assert.match(await (await a.get("/panel/pedidos/S1001")).text(), /Gato mago/);
    assert.match(await (await b.get("/panel/pedidos/S1001")).text(), /Producto secreto de B/);

    // The database refuses it too, whoever calls: every statement carries the store.
    assert.equal(run.db.updatePanelVariant(A, run.variant(B, "SECRETO-B").id, { priceClp: 1, stock: 0, status: "archived" }), false);
    assert.equal(run.db.removePanelVariant(A, run.variant(B, "SECRETO-B").id), "not_found");
    assert.equal(run.db.setOrderFulfilment(A, 1002, "shipped", ""), false);
    const previewId = previewPath.split("/").pop()!;
    assert.equal(run.db.getPanelImportPreview(A, previewId), undefined);
    assert.deepEqual(run.db.applyPanelImport(A, previewId, { stock: "replace", pauseMissing: true, fingerprintOf: () => "any" }), { ok: false, reason: "gone" });
    assert.equal(run.db.deletePanelImportPreview(A, previewId), false);
    assert.deepEqual(snapshot(run.db, B), beforeB.catalog);

    // A session whose store stops being a native store's, or disappears, is over.
    new DatabaseSync(run.databasePath).exec(`UPDATE merchant SET platform = 'shopify' WHERE id = '${A}'`);
    assert.equal((await a.get("/panel")).status, 303);
  } finally { await run.close(); }
});

test("the home page: store, network in plain words, shortened payout address, caps, catalog counts and the stale-catalog warning", async () => {
  const run = await harness({ panel: { staleCatalogDays: 14 } });
  try {
    const client = await run.enter(A);
    const merchant = run.db.getMerchant(A)!;
    let home = (await client.open("/panel")).html;
    assert.match(home, /<span class="pill on">Activa<\/span>/);
    assert.match(home, /Pruebas \(testnet\)<\/strong>: USDC de prueba, sin valor/);
    assert.match(home, /modo de pruebas \(testnet\)/);
    assert.ok(home.includes(`${merchant.stellarRecipient.slice(0, 6)}…${merchant.stellarRecipient.slice(-6)}`));
    assert.ok(!home.includes(merchant.stellarRecipient), "the payout address is shortened");
    assert.match(home, /esta cuenta no se cambia desde el panel/);
    assert.match(home, /<dd>50 USDC<\/dd>/);
    assert.match(home, /<dd>500 USDC<\/dd>/);
    assert.match(home, /2 productos \(3 variantes a la venta de 3\)/);
    assert.match(home, /Todavía no tienes pedidos/);
    assert.doesNotMatch(home, /no se actualiza hace/);

    // No form or field anywhere in the panel reaches the payout address or the caps.
    for (const path of ["/panel", "/panel/catalogo", "/panel/catalogo/nuevo", "/panel/catalogo/importar", "/panel/pedidos"]) assert.doesNotMatch((await client.open(path)).html, /stellarRecipient|maxOrderUsdc|maxDayUsdc/);
    assert.equal((await client.submit("/panel", { stellarRecipient: Keypair.random().publicKey(), maxOrderUsdc: "9999" })).status, 404);
    assert.equal(run.db.getMerchant(A)!.stellarRecipient, merchant.stellarRecipient);

    // Fifteen days without an import or an edit: the warning shows. A sale in between does not count as an update.
    const raw = new DatabaseSync(run.databasePath);
    raw.prepare("UPDATE panel_catalog_state SET updated_at = ? WHERE merchant_id = ?").run(new Date(Date.now() - 15 * 24 * 60 * 60_000).toISOString(), A);
    await run.order(A, "GATO-AZUL", 5);
    home = (await client.open("/panel")).html;
    assert.match(home, /Tu catálogo no se actualiza hace 15 días/);
    assert.match(home, /1 variante activa está en 0 y no se puede comprar/);
    assert.match(home, /PRUEBA · NO DESPACHAR/);
    assert.match(home, /Ver los 1 pedidos/);
    // Thirteen days: inside the limit.
    raw.prepare("UPDATE panel_catalog_state SET updated_at = ? WHERE merchant_id = ?").run(new Date(Date.now() - 13 * 24 * 60 * 60_000).toISOString(), A);
    assert.doesNotMatch((await client.open("/panel")).html, /no se actualiza hace/);
    // An edit is an update.
    raw.prepare("UPDATE panel_catalog_state SET updated_at = ? WHERE merchant_id = ?").run(new Date(Date.now() - 40 * 24 * 60 * 60_000).toISOString(), A);
    await client.open("/panel/catalogo");
    assert.equal((await client.submit(`/panel/catalogo/variantes/${run.key(A, "TAZA-01")}`, { precio: "12990", sinControl: "1", estado: "active" })).status, 303);
    home = (await client.open("/panel")).html;
    assert.doesNotMatch(home, /no se actualiza hace/);
    assert.match(home, /\(hoy, a mano\)/);
    raw.close();

    // Real money is said as plainly as test money.
    run.db.setMerchantNetwork(A, "stellar:pubnet");
    home = (await client.open("/panel")).html;
    assert.match(home, /<strong>Dinero real<\/strong> \(red principal de Stellar, USDC\)/);
    assert.doesNotMatch(home, /modo de pruebas/);
    assert.match(home, /<dd>5 USDC<\/dd>/, "the caps shown are the ones that apply on pubnet");
  } finally { await run.close(); }
});

test("the catalog: search, editing price, stock and status of one variant in place, errors next to the field, and markup shown as text", async () => {
  const run = await harness();
  try {
    assert.ok(importCatalog(run.db, A, [HEADER, 'XSS-1,"<script>alert(1)</script>","<img src=x onerror=alert(2)>",1000,1,DENY,,active', "ARCH-1,Producto archivado,,1000,1,DENY,,archived"].join("\n")).ok);
    const client = await run.enter(A);
    const all = (await client.open("/panel/catalogo")).html;
    for (const sku of ["GATO-AZUL", "GATO-ROJO", "TAZA-01", "XSS-1"]) assert.ok(all.includes(`SKU ${sku}`), sku);
    assert.ok(!all.includes("SKU ARCH-1"), "archived variants are hidden until asked for");
    assert.ok((await client.open("/panel/catalogo?archivados=1")).html.includes("SKU ARCH-1"));
    assert.ok(!all.includes("<script>alert(1)</script>") && !all.includes("<img src=x"), "a product name is text, never markup");
    assert.ok(all.includes("&lt;script&gt;alert(1)&lt;/script&gt;") && all.includes("&lt;img src=x onerror=alert(2)&gt;"));
    // Every field has a label, and each row's button says which product it saves.
    const inputs = [...all.matchAll(/<(?:input type="text"|input type="search"|select)[^>]* id="([^"]+)"/g)].map((match) => match[1]);
    assert.ok(inputs.length >= 13);
    for (const id of inputs) assert.ok(all.includes(`for="${id}"`), `a label for ${id}`);

    const found = (await client.open("/panel/catalogo?q=gato+rojo")).html;
    assert.ok(found.includes("SKU GATO-ROJO") && !found.includes("SKU GATO-AZUL") && !found.includes("SKU TAZA-01"));
    assert.match((await client.open("/panel/catalogo?q=taza-01")).html, /1 variante\./);
    assert.match((await client.open("/panel/catalogo?q=nada+de+esto")).html, /Ningún producto coincide/);
    assert.match((await client.open(`/panel/catalogo?q=${encodeURIComponent('"><script>x</script>')}`)).html, /value="&quot;&gt;&lt;script&gt;x&lt;\/script&gt;"/);

    // Price, stock and status of one variant; the others are untouched.
    const path = (sku: string) => `/panel/catalogo/variantes/${run.key(A, sku)}`;
    const saved = await client.submit(path("GATO-AZUL"), { precio: "6.490", stock: "12", estado: "draft", q: "gato", pagina: "1" });
    assert.equal(saved.status, 303);
    assert.equal(saved.headers.get("location"), `/panel/catalogo?q=gato&pagina=1&ok=guardado#v-${run.key(A, "GATO-AZUL")}`, "back to the same search, at the row that was saved");
    assert.match((await client.open(saved.headers.get("location")!.split("#")[0])).html, /Cambios guardados/);
    assert.deepEqual(snapshot(run.db, A).filter(([sku]) => String(sku).startsWith("GATO")), [["GATO-AZUL", "Gato mago", "Azul", 6490, 12, "DENY", "draft"], ["GATO-ROJO", "Gato mago", "Rojo", 5500, 2, "DENY", "active"]]);
    // A paused variant is gone for agents; an active one sells at the new price at once.
    assert.deepEqual((await run.service.searchCatalog(A, "gato", 10)).products.map((product) => product.variant.sku), ["GATO-ROJO"]);
    assert.equal((await client.submit(path("GATO-AZUL"), { precio: "$7000", stock: "12", estado: "active" })).status, 303);
    assert.equal((await run.service.searchCatalog(A, "gato azul", 10)).products[0].variant.price, "7000");

    // "Sin control de stock" stops tracking, whatever the number field says; unchecking it needs a number.
    assert.equal((await client.submit(path("GATO-AZUL"), { precio: "7000", stock: "3", sinControl: "1", estado: "active" })).status, 303);
    assert.equal(run.variant(A, "GATO-AZUL").stock, null);
    assert.equal((await client.submit(path("GATO-AZUL"), { precio: "7000", stock: "0", estado: "active" })).status, 303);
    assert.equal(run.variant(A, "GATO-AZUL").stock, 0);

    // Refused values change nothing and come back next to their field, with what was typed.
    const before = snapshot(run.db, A);
    for (const [fields, pattern] of [
      [{ precio: "12.99", stock: "1", estado: "active" }, /Escribe el precio en pesos/], [{ precio: "0", stock: "1", estado: "active" }, /Escribe el precio en pesos/], [{ precio: "gratis", stock: "1", estado: "active" }, /Escribe el precio en pesos/], [{ precio: "", stock: "1", estado: "active" }, /Escribe el precio en pesos/],
      [{ precio: "7000", stock: "", estado: "active" }, /Escribe cuántas unidades tienes/], [{ precio: "7000", stock: "-1", estado: "active" }, /Escribe cuántas unidades tienes/], [{ precio: "7000", stock: "1.5", estado: "active" }, /Escribe cuántas unidades tienes/],
      [{ precio: "7000", stock: "1", estado: "deleted" }, /Elige un estado de la lista/],
    ] as Array<[Record<string, string>, RegExp]>) {
      const refused = await client.submit(path("GATO-AZUL"), fields);
      assert.equal(refused.status, 422, JSON.stringify(fields));
      const html = await refused.text();
      assert.match(html, pattern);
      assert.match(html, /role="alert"/);
      assert.ok(html.includes(`name="precio" form="f-${run.key(A, "GATO-AZUL")}" value="${fields.precio}"`), "what was typed is still in the field");
    }
    assert.deepEqual(snapshot(run.db, A), before);
    const marked = await (await client.submit(path("GATO-AZUL"), { precio: "abc", stock: "1", estado: "active" })).text();
    assert.match(marked, new RegExp(`id="p-${run.key(A, "GATO-AZUL")}"[^>]*class="invalid" aria-describedby="pe-${run.key(A, "GATO-AZUL")}"`), "the field is marked and tied to its message");
    for (const bad of ["no-es-un-id", "00000000-0000-4000-8000-000000000000"]) assert.equal((await client.submit(`/panel/catalogo/variantes/${bad}`, { precio: "1", stock: "1", estado: "active" })).status, 404);

    assert.deepEqual(["12990", "12.990", "$ 12.990", "1.299.000", "12.99", "12,990", "1e3", " 5", "-5", "0", ""].map(readTypedPrice), [12990, 12990, 12990, 1299000, undefined, undefined, undefined, undefined, undefined, undefined, undefined]);
  } finally { await run.close(); }
});

test("adding a product by form, and removing a variant: deleted when nothing points at it, archived when it has orders", async () => {
  const run = await harness();
  try {
    const client = await run.enter(A);
    const form = (await client.open("/panel/catalogo/nuevo")).html;
    for (const id of [...form.matchAll(/<input type="text" id="([^"]+)"/g)].map((match) => match[1])) assert.ok(form.includes(`<label for="${id}">`), `a label for ${id}`);

    const created = await client.submit("/panel/catalogo/nuevo", { nombre: "  Chaleco   de lana ", imagen: "https://img.example/chaleco.jpg", v1_nombre: "Gris / M", v1_precio: "24.990", v1_stock: "3", v2_nombre: "Gris / L", v2_precio: "24990", v2_stock: "", v2_sku: "CHAL-GR-L", v2_continuar: "1" });
    assert.equal(created.status, 303);
    assert.equal(created.headers.get("location"), "/panel/catalogo?q=Chaleco%20de%20lana&ok=creado");
    assert.deepEqual(run.db.listNativeVariants(A).filter((variant) => variant.productTitle === "Chaleco de lana").map((variant) => [variant.sku, variant.title, variant.priceClp, variant.stock, variant.policy, variant.status, variant.imageUrl]), [
      ["CHAL-GR-L", "Gris / L", 24990, null, "CONTINUE", "active", "https://img.example/chaleco.jpg"],
      ["CHALECO-DE-LANA-GRIS-M", "Gris / M", 24990, 3, "DENY", "active", "https://img.example/chaleco.jpg"],
    ]);
    assert.equal(new Set(run.db.listNativeVariants(A).filter((variant) => variant.productTitle === "Chaleco de lana").map((variant) => variant.productId)).size, 1, "one product, two variants");
    assert.equal((await run.service.searchCatalog(A, "chaleco", 10)).products.length, 2, "agents can buy it at once");

    // A product with a single version needs no variant name; a second one with the same name gets its own SKU.
    assert.equal((await client.submit("/panel/catalogo/nuevo", { nombre: "Mate", v1_precio: "3000" })).status, 303);
    assert.deepEqual(run.db.listNativeVariants(A).filter((variant) => variant.productTitle === "Mate").map((variant) => [variant.sku, variant.title, variant.stock]), [["MATE", "Default Title", null]]);
    assert.equal((await client.submit("/panel/catalogo/nuevo", { nombre: "Mate", v1_nombre: "Grande", v1_precio: "4000", v1_sku: "" })).status, 303);
    assert.ok(run.db.listNativeVariants(A).some((variant) => variant.sku === "MATE-GRANDE"));

    // Refusals: each one next to its field, with everything typed still there, and nothing created.
    const before = snapshot(run.db, A);
    const cases: Array<[Record<string, string>, string, RegExp]> = [
      [{ nombre: "", v1_precio: "1000" }, "nombre", /Escribe el nombre del producto/],
      [{ nombre: "Sin precio" }, "v1_precio", /Escribe el precio en pesos/],
      [{ nombre: "Imagen rara", imagen: "javascript:alert(1)", v1_precio: "1000" }, "imagen", /dirección web completa/],
      [{ nombre: "Stock raro", v1_precio: "1000", v1_stock: "muchos" }, "v1_stock", /número entero/],
      [{ nombre: "SKU tomado", v1_precio: "1000", v1_sku: "GATO-AZUL" }, "v1_sku", /Ya tienes un producto con este SKU/],
      [{ nombre: "SKU doble", v1_nombre: "A", v1_precio: "1000", v1_sku: "DOBLE", v2_nombre: "B", v2_precio: "1000", v2_sku: "DOBLE" }, "v2_sku", /repetido en el formulario/],
      [{ nombre: "Sin nombres", v1_precio: "1000", v2_precio: "2000" }, "v1_nombre", /Ponle un nombre a cada variante/],
      [{ nombre: "Segunda rota", v1_nombre: "A", v1_precio: "1000", v3_nombre: "C" }, "v3_precio", /Escribe el precio en pesos/],
    ];
    for (const [fields, field, pattern] of cases) {
      const refused = await client.submit("/panel/catalogo/nuevo", fields);
      assert.equal(refused.status, 422, fields.nombre);
      const html = await refused.text();
      assert.match(html, new RegExp(`<div class="error" role="alert" id="${field}-e">[^<]*${pattern.source}`), `${fields.nombre}: the message is under ${field}`);
      if (fields.nombre) assert.ok(html.includes(`value="${fields.nombre}"`));
    }
    assert.deepEqual(snapshot(run.db, A), before);

    // Removing: GATO-ROJO was never ordered and goes; GATO-AZUL has an order and is archived, its order intact.
    const ordered = await run.order(A, "GATO-AZUL", 1);
    await client.open("/panel/catalogo");
    const removed = await client.submit(`/panel/catalogo/variantes/${run.key(A, "GATO-ROJO")}/quitar`);
    assert.match(removed.headers.get("location")!, /ok=eliminado/);
    assert.equal(run.variant(A, "GATO-ROJO"), undefined);
    const azul = run.variant(A, "GATO-AZUL").id;
    const archived = await client.submit(`/panel/catalogo/variantes/${run.key(A, "GATO-AZUL")}/quitar`);
    assert.match(archived.headers.get("location")!, /ok=archivado/);
    assert.match((await client.open(archived.headers.get("location")!)).html, /ya tiene pedidos, así que no se borró: quedó archivada/);
    assert.deepEqual([run.variant(A, "GATO-AZUL").id, run.variant(A, "GATO-AZUL").status], [azul, "archived"]);
    assert.match((await client.open(`/panel/pedidos/${ordered.name.slice(1)}`)).html, /Gato mago · Azul/);
    assert.equal((await run.service.searchCatalog(A, "gato", 10)).products.length, 0);
    // The last variant of a product takes the product with it.
    assert.equal((await client.submit(`/panel/catalogo/variantes/${run.key(A, "TAZA-01")}/quitar`)).status, 303);
    assert.ok(!(await client.open("/panel/catalogo?archivados=1")).html.includes("Taza de greda"));
  } finally { await run.close(); }
});

const UPDATE_FILE = [HEADER, "GATO-AZUL,Gato mago,Azul,6000,9,DENY,,active", "GATO-ROJO,Gato mago,Rojo,5500,7,DENY,,active", "NUEVO-1,Producto nuevo,,1200,4,DENY,,active", "ROTO-1,Fila rota,,gratis,1,,,"].join("\n");

test("an import writes nothing until it is confirmed, then exactly what the preview said, once; stock is kept unless the owner asks to replace it", async () => {
  const run = await harness();
  try {
    const client = await run.enter(A);
    const page = (await client.open("/panel/catalogo/importar")).html;
    assert.match(page, /<input type="file" id="archivo"/);
    assert.match(page, /<div id="elegir" hidden>/, "the file picker only shows when the browser can read the file");
    assert.match(page, /<noscript>/);
    assert.match(page, /<textarea id="pegado" name="pegado"/, "without JavaScript the content can be pasted");
    assert.match(page, /href="\/panel\/catalogo\/plantilla\.csv"/);
    const template = Buffer.from(await (await client.get("/panel/catalogo/plantilla.csv")).arrayBuffer());
    assert.deepEqual([...template.subarray(0, 3)], [0xef, 0xbb, 0xbf], "the mark that makes a spreadsheet read the accents right");
    assert.match(template.subarray(3).toString("utf8"), /^sku,product,variant,price_clp,stock,policy,image_url,status\r\n/);

    const before = snapshot(run.db, A);
    const uploaded = await client.submit("/panel/catalogo/importar", { contenido: UPDATE_FILE, archivo: "mi catálogo <1>.csv" });
    assert.equal(uploaded.status, 303);
    const previewPath = uploaded.headers.get("location")!;
    const preview = (await client.open(previewPath)).html;
    assert.deepEqual(snapshot(run.db, A), before, "the preview wrote nothing");
    assert.match(preview, /Todavía no se cambió nada/);
    assert.match(preview, /mi catálogo &lt;1&gt;\.csv/);
    assert.match(preview, /Plantilla de Setareh/);
    assert.match(preview, /<strong>1<\/strong> producto o variante nueva se crea/);
    assert.match(preview, /<strong>1<\/strong> cambia de precio o de datos/);
    assert.match(preview, /<strong>1<\/strong> queda igual en precio y datos/);
    assert.match(preview, /<strong>2<\/strong> de los que ya tienes traen en el archivo un stock distinto al de ahora/);
    assert.match(preview, /<strong>1<\/strong> fila tiene un error y no se importa/);
    assert.match(preview, /Precio: <span class="from">\$5\.000<\/span>.*<strong>\$6\.000<\/strong>/);
    assert.match(preview, /Ahora 5 · en el archivo 9/);
    assert.match(preview, /<td data-label="Fila">5<\/td><td data-label="Producto">Fila rota<\/td><td data-label="Motivo">El precio no se entiende \(gratis\)/);
    assert.match(preview, /<input type="radio" name="stock" value="keep" checked>/, "keeping the stock is the default");
    assert.match(preview, /1 variante activa de tu catálogo no viene en este archivo/);
    assert.match(preview, /Taza de greda/);
    assert.doesNotMatch(preview, /name="pausar" value="1" checked/, "pausing what the file does not mention is never preselected");

    // Between the preview and its confirmation the store sells two units: the preview stays valid.
    run.db.setNativeStock(A, "GATO-AZUL", 3);
    assert.equal((await client.submit(`${previewPath}/confirmar`, {})).status, 422, "no stock decision, no import");
    assert.equal((await client.submit(`${previewPath}/confirmar`, { stock: "maybe" })).status, 422);
    assert.deepEqual(snapshot(run.db, A).find(([sku]) => sku === "GATO-AZUL"), ["GATO-AZUL", "Gato mago", "Azul", 5000, 3, "DENY", "active"]);
    const confirmed = await client.submit(`${previewPath}/confirmar`, { stock: "keep" });
    assert.deepEqual([confirmed.status, confirmed.headers.get("location")], [303, previewPath]);
    const after = snapshot(run.db, A);
    assert.deepEqual(after, [
      ["GATO-AZUL", "Gato mago", "Azul", 6000, 3, "DENY", "active"],
      ["GATO-ROJO", "Gato mago", "Rojo", 5500, 2, "DENY", "active"],
      ["NUEVO-1", "Producto nuevo", "Default Title", 1200, 4, "DENY", "active"],
      ["TAZA-01", "Taza de greda", "Default Title", 12990, null, "DENY", "active"],
    ], "new price, the stock on record kept (the sale included), the new product with the file's stock, the absent one untouched");
    const done = (await client.open(previewPath)).html;
    assert.match(done, /Tu catálogo quedó actualizado/);
    assert.match(done, /<strong>1<\/strong> nuevo\./);
    assert.match(done, /<strong>1<\/strong> actualizado\./);
    assert.match(done, /<strong>1<\/strong> sin cambios\./);
    assert.match(done, /El stock de los productos que ya tenías se conservó/);
    // What was applied is what the preview counted.
    const stored = run.db.getPanelImportPreview(A, previewPath.split("/").pop()!)!;
    assert.deepEqual(JSON.parse(stored.summaryJson!), { created: 1, updated: 1, unchanged: 1, paused: 0, stock: "keep" });
    assert.equal(stored.payloadJson, "", "the parsed file is not kept once applied");

    // Confirming again (a double tap, the back button), in either mode, applies nothing a second time.
    run.db.setNativeStock(A, "NUEVO-1", 1);
    for (const stock of ["keep", "replace"]) assert.equal((await client.submit(`${previewPath}/confirmar`, { stock, pausar: "1" })).status, 303);
    assert.deepEqual(snapshot(run.db, A), after.map((row) => (row[0] === "NUEVO-1" ? [...row.slice(0, 4), 1, ...row.slice(5)] : row)));
    assert.equal((await client.submit(`${previewPath}/cancelar`)).status, 303);
    assert.ok(run.db.getPanelImportPreview(A, stored.id)?.appliedAt, "an applied import cannot be cancelled away");

    // The same file again, this time replacing stock and pausing what it does not mention.
    await client.open("/panel/catalogo/importar");
    const second = (await client.submit("/panel/catalogo/importar", { pegado: UPDATE_FILE })).headers.get("location")!;
    const secondPreview = (await client.open(second)).html;
    assert.match(secondPreview, /<strong>0<\/strong> productos o variantes nuevas se crean/);
    assert.match(secondPreview, /<strong>3<\/strong> quedan iguales en precio y datos/);
    assert.match(secondPreview, /<strong>3<\/strong> de los que ya tienes traen en el archivo un stock distinto/);
    assert.equal((await client.submit(`${second}/confirmar`, { stock: "replace", pausar: "1" })).status, 303);
    assert.deepEqual(snapshot(run.db, A), [
      ["GATO-AZUL", "Gato mago", "Azul", 6000, 9, "DENY", "active"],
      ["GATO-ROJO", "Gato mago", "Rojo", 5500, 7, "DENY", "active"],
      ["NUEVO-1", "Producto nuevo", "Default Title", 1200, 4, "DENY", "active"],
      ["TAZA-01", "Taza de greda", "Default Title", 12990, null, "DENY", "draft"],
    ]);
    assert.deepEqual(JSON.parse(run.db.getPanelImportPreview(A, second.split("/").pop()!)!.summaryJson!), { created: 0, updated: 3, unchanged: 0, paused: 1, stock: "replace" });
    const applied = (await client.open(second)).html;
    assert.match(applied, /El stock se reemplazó con el del archivo/);
    assert.match(applied, /<strong>1<\/strong> pausado por no venir en el archivo/);
    assert.ok(run.lines.some((line) => line.includes("panel.import_applied") && line.includes(A)));
    assert.ok(!run.lines.join("\n").includes("Producto nuevo"), "nothing of the file's content is logged");
  } finally { await run.close(); }
});

test("a preview is void once the catalog changes under it, when it expires and when it is cancelled; a refused file stores nothing", async () => {
  const run = await harness({ panel: { previewTtlMs: 700 } });
  try {
    const client = await run.enter(A);
    await client.open("/panel/catalogo/importar");
    const upload = async () => (await client.submit("/panel/catalogo/importar", { contenido: UPDATE_FILE })).headers.get("location")!;

    // The owner edits a price in another tab after reviewing the preview: confirming writes nothing and shows the new comparison.
    const first = await upload();
    assert.match((await client.open(first)).html, /\$5\.000<\/span>/);
    assert.equal((await client.submit(`/panel/catalogo/variantes/${run.key(A, "GATO-AZUL")}`, { precio: "5800", stock: "5", estado: "active" })).status, 303);
    const edited = snapshot(run.db, A);
    const stale = await client.submit(`${first}/confirmar`, { stock: "replace", pausar: "1" });
    assert.equal(stale.status, 303);
    const recalculated = stale.headers.get("location")!;
    assert.match(recalculated, /^\/panel\/catalogo\/importar\/[0-9a-f-]{36}\?recalculada=1$/);
    assert.notEqual(recalculated.split("?")[0], first);
    assert.deepEqual(snapshot(run.db, A), edited, "nothing was written");
    const again = (await client.open(recalculated)).html;
    assert.match(again, /Tu catálogo cambió después de preparar esta vista previa/);
    assert.match(again, /\$5\.800<\/span>.*<strong>\$6\.000<\/strong>/, "compared with the catalog as it is now, from the rows already parsed");
    assert.match(again, /Fila rota/, "the rows with errors are still listed");
    assert.equal((await client.get(first)).status, 404, "the old preview is gone");
    assert.equal((await client.submit(`${recalculated.split("?")[0]}/confirmar`, { stock: "keep" })).status, 303);
    assert.equal(run.variant(A, "GATO-AZUL").priceClp, 6000);

    // Cancelled: gone, and nothing changed.
    const cancelled = await upload();
    const beforeCancel = snapshot(run.db, A);
    assert.match((await client.submit(`${cancelled}/cancelar`)).headers.get("location")!, /ok=cancelado/);
    assert.equal((await client.get(cancelled)).status, 404);
    assert.equal((await client.submit(`${cancelled}/confirmar`, { stock: "replace" })).status, 404);
    assert.deepEqual(snapshot(run.db, A), beforeCancel);

    // Expired: 410 on the page and on its confirmation, and nothing written.
    run.db.setNativeStock(A, "GATO-ROJO", 1);
    const expiring = await upload();
    await new Promise((done) => setTimeout(done, 900));
    assert.equal((await client.get(expiring)).status, 410);
    const late = await client.submit(`${expiring}/confirmar`, { stock: "replace" });
    assert.equal(late.status, 410);
    assert.match(await late.text(), /La vista previa venció/);
    assert.equal(run.variant(A, "GATO-ROJO").stock, 1);

    // A new upload replaces the store's pending preview: only one can be confirmed at a time.
    const older = await upload();
    const newer = await upload();
    assert.equal((await client.get(older)).status, 404);
    assert.equal((await client.get(newer)).status, 200);

    // Files that are refused whole: the reason on the page, and no preview stored.
    const count = () => (new DatabaseSync(run.databasePath).prepare("SELECT COUNT(*) AS n FROM panel_import_preview WHERE applied_at IS NULL").get() as { n: number }).n;
    const pending = count();
    for (const [fields, pattern] of [
      [{ contenido: "" }, /Elige un archivo o pega su contenido/],
      [{ pegado: "nombre,precio\nGato,5000" }, /No reconocimos este archivo/],
      [{ contenido: `${HEADER}\nA-1,Gato,,12.990,1,,,` }, /decimales o puntos de miles/],
      [{ contenido: `${HEADER}\n` }, /ningún producto/],
    ] as Array<[Record<string, string>, RegExp]>) {
      const refused = await client.submit("/panel/catalogo/importar", fields);
      assert.equal(refused.status, 422);
      const html = await refused.text();
      assert.match(html, pattern);
      assert.match(html, /<div class="bad" role="alert">/);
    }
    assert.match(await (await client.submit("/panel/catalogo/importar", { pegado: "nombre,precio\n<b>Gato</b>,5000" })).text(), /<textarea[^>]*>nombre,precio\n&lt;b&gt;Gato&lt;\/b&gt;,5000<\/textarea>/, "what was pasted comes back, as text");
    assert.equal(count(), pending);
    // A file where no row can be imported has a preview, and no way to confirm it.
    const useless = (await client.submit("/panel/catalogo/importar", { contenido: `${HEADER}\nA-1,Gato,,gratis,1,,,` })).headers.get("location")!;
    const uselessPage = (await client.open(useless)).html;
    assert.match(uselessPage, /Ninguna fila de este archivo se puede importar/);
    assert.doesNotMatch(uselessPage, /Confirmar e importar/);
    // Far beyond the size limit: refused as a page before anything is parsed.
    const huge = await client.submit("/panel/catalogo/importar", { contenido: `${HEADER}\n${"x".repeat(9_000_000)}` });
    assert.equal(huge.status, 413);
    assert.match(await huge.text(), /El archivo es demasiado grande/);
  } finally { await run.close(); }
});

test("a Shopify export uploaded through the panel becomes the catalog agents buy from", async () => {
  const run = await harness();
  try {
    const client = await run.enter(B);
    await client.open("/panel/catalogo/importar");
    const file = ["Handle,Title,Option1 Name,Option1 Value,Variant SKU,Variant Inventory Tracker,Variant Inventory Qty,Variant Inventory Policy,Variant Price,Image Src,Gift Card,Status",
      "polera,Polera de algodón,Talla,M,POL-M,shopify,8,deny,12990.00,https://cdn.shopify.com/polera.jpg,false,active", "polera,,,L,,shopify,3,deny,12990.00,,,", "polera,,,,,,,,,https://cdn.shopify.com/polera-2.jpg,,", "tarjeta,Tarjeta de regalo,Title,Default Title,GIFT,,,deny,10000.00,,true,active"].join("\r\n");
    const previewPath = (await client.submit("/panel/catalogo/importar", { contenido: file, archivo: "products_export_1.csv" })).headers.get("location")!;
    const preview = (await client.open(previewPath)).html;
    assert.match(preview, /reconocido como <strong>Shopify<\/strong>/);
    assert.match(preview, /<strong>2<\/strong> productos o variantes nuevas se crean/);
    assert.match(preview, /No tenía SKU: se le asignó polera-l\./);
    assert.match(preview, /Es una tarjeta de regalo/);
    assert.equal((await client.submit(`${previewPath}/confirmar`, { stock: "keep" })).status, 303);
    const found = (await run.service.searchCatalog(B, "polera", 10)).products;
    assert.deepEqual(found.map((product) => [product.variant.sku, product.variant.title, product.variant.price, run.variant(B, product.variant.sku!).stock]), [["polera-l", "L", "12990", 3], ["POL-M", "M", "12990", 8]]);
    assert.equal(run.variant(B, "SECRETO-B").status, "active", "what the file does not mention stays as it was");
  } finally { await run.close(); }
});

test("orders: newest first, test orders marked not to ship, the payment's transaction linked, the address to ship to, and fulfilment set by the owner", async () => {
  const run = await harness();
  try {
    const first = await run.order(A, "GATO-AZUL", 2);
    await run.order(A, "TAZA-01", 1);
    const client = await run.enter(A);
    const list = (await client.open("/panel/pedidos")).html;
    assert.ok(list.indexOf("#S1002") > 0 && list.indexOf("#S1002") < list.indexOf("#S1001"), "newest first");
    assert.equal((list.match(/PRUEBA · NO DESPACHAR/g) ?? []).length, 2);
    assert.match(list, /2 unidades: Gato mago · Azul/);

    const detail = (await client.open("/panel/pedidos/S1001")).html;
    assert.match(detail, /<span class="test">PRUEBA · NO DESPACHAR<\/span> Este pedido se pagó con USDC de prueba/);
    assert.match(detail, /<strong>\$10\.000<\/strong> pesos/);
    assert.match(detail, /10\.0000000 USDC \(de prueba, testnet\)/);
    assert.ok(detail.includes(`<code>${first.hash}</code>`));
    assert.ok(detail.includes(`<a href="https://stellar.expert/explorer/testnet/tx/${first.hash}" rel="noopener noreferrer" target="_blank">`));
    assert.match(detail, /<td data-label="Producto">Gato mago · Azul<div class="muted">SKU GATO-AZUL<\/div><\/td><td data-label="Cantidad">2<\/td><td data-label="Precio unitario">\$5\.000<\/td>/);
    assert.match(detail, /<dd>Ana Díaz<\/dd>/);
    assert.match(detail, /<dd>Calle &lt;b&gt;Los Aromos&lt;\/b&gt; 123, Depto 4<\/dd>/, "a buyer's address is text, never markup");
    assert.match(detail, /<dd>Temuco, Araucanía<\/dd>/);
    assert.match(detail, /ana\.diaz@example\.com/);
    assert.match(detail, /Los pedidos de prueba no se despachan ni se marcan/);
    assert.doesNotMatch(detail, /name="estado"/);
    assert.equal(explorerUrl("stellar:pubnet", "AB".repeat(32)), `https://stellar.expert/explorer/public/tx/${"ab".repeat(32)}`);
    assert.equal(explorerUrl("stellar:testnet", "not-a-hash"), undefined);
    for (const name of ["S9999", "1001", "S1001x", "..%2F"]) assert.equal((await client.get(`/panel/pedidos/${name}`)).status, 404, name);
    assert.equal((await client.get("/panel/pedidos/s1002")).status, 200, "an order name is read as a person types it");

    // A test order cannot be marked shipped, even by posting the form the page does not offer.
    const refused = await client.submit("/panel/pedidos/S1001/despacho", { estado: "shipped" });
    assert.equal(refused.status, 409);
    assert.match(await refused.text(), /pedido de prueba: no se despacha/);
    assert.equal(run.db.listOrderFulfilments(A).size, 0);

    // The same order as one paid with real money: pending until the owner says it left.
    new DatabaseSync(run.databasePath).exec("UPDATE native_draft SET test = 0 WHERE order_number = 1002");
    const real = (await client.open("/panel/pedidos/S1002")).html;
    assert.doesNotMatch(real, /PRUEBA/);
    assert.match(real, /<span class="pill off">Pendiente<\/span>/);
    assert.match(real, /<label for="nota">Nota de seguimiento \(opcional\)<\/label>/);
    assert.match((await client.open("/panel")).html, /1 pedido pendiente de despacho/);
    assert.equal((await client.submit("/panel/pedidos/S1002/despacho", { estado: "shipped", nota: "x".repeat(201) })).status, 422);
    assert.equal((await client.submit("/panel/pedidos/S1002/despacho", { estado: "lost" })).status, 422);
    assert.equal(run.db.listOrderFulfilments(A).size, 0);
    const shipped = await client.submit("/panel/pedidos/S1002/despacho", { estado: "shipped", nota: "  Starken   <b>123</b> " });
    assert.deepEqual([shipped.status, shipped.headers.get("location")], [303, "/panel/pedidos/S1002?ok=despachado"]);
    const after = (await client.open("/panel/pedidos/S1002?ok=despachado")).html;
    assert.match(after, /Pedido marcado como despachado/);
    assert.match(after, /<span class="pill on">Despachado<\/span> el /);
    assert.match(after, /value="Starken &lt;b&gt;123&lt;\/b&gt;"/);
    const fulfilment = run.db.listOrderFulfilments(A).get(1002)!;
    assert.deepEqual([fulfilment.status, fulfilment.trackingNote, Boolean(fulfilment.shippedAt)], ["shipped", "Starken <b>123</b>", true]);
    assert.match((await client.open("/panel/pedidos")).html, /<span class="pill on">Despachado<\/span>/);
    assert.doesNotMatch((await client.open("/panel")).html, /pendiente de despacho/);
    assert.equal((await client.submit("/panel/pedidos/S1002/despacho", { estado: "pending" })).status, 303);
    assert.deepEqual([run.db.listOrderFulfilments(A).get(1002)!.status, run.db.listOrderFulfilments(A).get(1002)!.shippedAt], ["pending", null]);
    assert.equal((await client.submit("/panel/pedidos/S9999/despacho", { estado: "shipped" })).status, 404);

    // Nothing about a buyer reaches the log, whatever was read or marked.
    const log = run.lines.join("\n");
    assert.match(log, /"event":"panel\.orders_read"/);
    assert.match(log, /"event":"panel\.order_fulfilment".*"status":"shipped"/);
    for (const personal of ["ana.diaz", "Aromos", "Díaz", "+569", "Starken", "4780000"]) assert.ok(!log.includes(personal), personal);
  } finally { await run.close(); }
});

test("once the retention policy removes a buyer's data, the panel shows it as removed and shows the rest of the order", async () => {
  const run = await harness();
  try {
    const order = await run.order(A, "GATO-AZUL", 1);
    const client = await run.enter(A);
    assert.match((await client.open("/panel/pedidos/S1001")).html, /Ana Díaz/);
    const purged = run.db.purgePersonalData({ expiredAfterDays: 30, orderedAfterDays: 90, now: new Date(Date.now() + 91 * 24 * 60 * 60_000), apply: true });
    assert.ok(purged.some((row) => row.record === "native_draft" && row.purged));
    const detail = (await client.open("/panel/pedidos/S1001")).html;
    assert.match(detail, /<strong>Datos eliminados\.<\/strong> El nombre, la dirección y el correo de quien compró se eliminaron el /);
    assert.match(detail, /política de retención de datos/);
    for (const personal of ["Ana", "Díaz", "Aromos", "Araucanía", "Depto 4", "4780000", "+569", "ana.diaz", "example.com"]) assert.ok(!detail.includes(personal), personal);
    assert.match(detail, /Gato mago · Azul/);
    assert.match(detail, /\$5\.000/);
    assert.ok(detail.includes(order.hash));
    for (const path of ["/panel", "/panel/pedidos"]) { const html = (await client.open(path)).html; assert.ok(html.includes("#S1001") && !html.includes("Ana")); }
  } finally { await run.close(); }
});
