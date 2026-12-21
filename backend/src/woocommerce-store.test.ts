import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { VARIANT_ID_PREFIXES as AGENT_VARIANT_ID_PREFIXES } from "./agent-mcp.js";
import { confirmingChain } from "./chain-double.test-support.js";
import { CommerceError, CommerceService } from "./commerce.js";
import type { SetarehConfig } from "./config.js";
import { SetarehDatabase } from "./db.js";
import { liveFxDouble } from "./fx-double.test-support.js";
import { createHttpApp } from "./http.js";
import { captureLogs, scrub } from "./log.js";
import { createNativeDirectory } from "./native-store.js";
import { NATIVE_VARIANT_PREFIX, SHOPIFY_VARIANT_PREFIX, VARIANT_ID_PREFIXES, WOO_PRODUCT_PREFIX, WOO_VARIATION_PREFIX, composeDirectories, isVariantId } from "./store-platform.js";
import { createStoreRuntime, verifyStore } from "./store-runtime.js";
import { TokenCipher, tokenCipherFromEnvironment } from "./token-cipher.js";
import { buyer, consumerKey, consumerSecret, simple, wooDouble } from "./woocommerce-double.test-support.js";
import { createWooCommerceDirectory, parseWooCommerceCredentials, registerWooCommerceStore, replaceWooCommerceCredentials, sealWooCommerceCredentials } from "./woocommerce-store.js";
import { WOO_META_PAYMENT, WOO_META_QUOTE_ID, wooOrderId, wooVariantId } from "./woocommerce.js";

/**
 * A WooCommerce store as an instance comes to serve it: registered by the operator's command with a key that
 * is checked against the store and stored encrypted, set up by its owner through the same page a native
 * store uses, and reached by the service, `doctor` and reconciliation through the composed directory.
 * The store is always the local double: nothing here has spoken to a real WooCommerce.
 */

const backendDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const STORE = "tienda-lila";
const RATE = 0.001;
const TRANSACTION = "b7".repeat(32);
const KEY = randomBytes(32).toString("base64");
const credentials = { consumerKey, consumerSecret };
// A second key pair, as a store that rotated its key would hand over. Built at runtime, like the first.
const otherCredentials = { consumerKey: ["ck", "a".repeat(40)].join("_"), consumerSecret: ["cs", "b".repeat(40)].join("_") };
const basic = (pair: { consumerKey: string; consumerSecret: string }) => Buffer.from(`${pair.consumerKey}:${pair.consumerSecret}`).toString("base64");
/** Everything that must never reach a terminal, a log or a row in the clear. */
const SECRETS = [consumerKey, consumerSecret, basic(credentials), otherCredentials.consumerKey, otherCredentials.consumerSecret, basic(otherCredentials)];
const assertNoSecret = (text: string, where: string) => { for (const secret of SECRETS) assert.ok(!text.includes(secret), `${where} carries a credential`); };
/** Variables a developer's backend/.env may define; set empty they stay empty, so a command runs as in a deployment without Shopify. */
const NO_SHOPIFY = { SHOPIFY_STORE_DOMAIN: "", SHOPIFY_CLIENT_ID: "", SHOPIFY_CLIENT_SECRET: "", SHOPIFY_AUTH_MODE: "", SHOPIFY_APPS: "", STELLAR_MERCHANT_ADDRESS: "", SETAREH_PUBNET: "", SETAREH_FX_MODE: "fixed" };

type Result = { status: number | null; stdout: string; stderr: string };

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "setareh-woo-store-"));
  const databasePath = join(directory, "setareh.db");
  /**
   * Runs an operator command. Not spawnSync: the double lives in this process and must answer while the
   * command runs. `input` is what the operator pipes in; without it standard input is closed at once.
   */
  const command = (script: string, args: string[], options: { input?: string; env?: Record<string, string> } = {}) => new Promise<Result>((done, fail) => {
    const child = spawn(process.execPath, ["./node_modules/tsx/dist/cli.mjs", `src/${script}`, ...args], {
      cwd: backendDirectory, stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...NO_SHOPIFY, SETAREH_DATABASE_PATH: databasePath, SETAREH_USDC_PER_CLP: String(RATE), SETAREH_BASE_URL: "https://api.setareh.example/", SETAREH_OPERATOR: "operadora", SETAREH_TOKEN_ENCRYPTION_KEY: KEY, ...options.env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.on("error", fail);
    child.on("close", (status) => done({ status, stdout, stderr }));
    child.stdin.end(options.input ?? "");
  });
  const merchant = (args: string[], options?: { input?: string; env?: Record<string, string> }) => command("merchant.ts", args, options);
  /** What is in the table, as SQLite holds it. */
  const rows = () => { const handle = new DatabaseSync(databasePath); try { return handle.prepare("SELECT * FROM woocommerce_store ORDER BY merchant_id").all() as Array<Record<string, string>>; } finally { handle.close(); } };
  const raw = (sql: string, ...params: string[]) => { const handle = new DatabaseSync(databasePath); try { handle.prepare(sql).run(...params); } finally { handle.close(); } };
  const open = () => new SetarehDatabase(databasePath);
  return { directory, databasePath, command, merchant, rows, raw, open, close: () => rmSync(directory, { recursive: true, force: true }) };
}

const piped = (pair = credentials) => `${pair.consumerKey}\n${pair.consumerSecret}\n`;
const output = (result: Result) => JSON.parse(result.stdout) as Record<string, unknown>;

/** Runs `work` with these variables set in this process (an empty value removes one), and puts them back. */
async function withEnvironment<T>(values: Record<string, string>, work: () => T | Promise<T>): Promise<T> {
  const saved = Object.keys(values).map((name) => [name, process.env[name]] as const);
  for (const [name, value] of Object.entries(values)) if (value === "") delete process.env[name]; else process.env[name] = value;
  try { return await work(); } finally { for (const [name, value] of saved) if (value === undefined) delete process.env[name]; else process.env[name] = value; }
}
/** This process as an instance without Shopify that holds the encryption key the commands were given. */
const asInstance = <T>(work: () => T | Promise<T>, extra: Record<string, string> = {}) => withEnvironment({ ...NO_SHOPIFY, SETAREH_TOKEN_ENCRYPTION_KEY: KEY, ...extra }, work);

const config = (databasePath: string, facilitatorUrl = "http://127.0.0.1:9"): SetarehConfig => ({ databasePath, merchantName: "unused", agentAuth: "off", stellarNetwork: "stellar:testnet", stellarAsset: "USDC", stellarMerchantAddress: "", facilitatorUrl, maxQuoteUsdc: 30, quoteTtlMinutes: 10, usdcPerClp: RATE, verification: { attempts: 2, delayMs: 10 } });

// ----- Platform kind -----

test("a store's platform reads back as woocommerce, and shopifyFor refuses every store that is not on Shopify", async () => {
  const run = fixture();
  const woo = await wooDouble();
  const db = run.open();
  const restoreLogs = captureLogs(() => undefined);
  try {
    const cipher = new TokenCipher(KEY);
    const registered = await registerWooCommerceStore(db, cipher, { id: STORE, name: "Tienda Lila", storeUrl: woo.baseUrl, credentials, skipCheck: true });
    assert.deepEqual({ platform: registered.merchant.platform, status: registered.merchant.status, shopDomain: registered.merchant.shopDomain, recipient: registered.merchant.stellarRecipient, order: registered.merchant.maxOrderUsdc, by: registered.merchant.configuredBy },
      { platform: "woocommerce", status: "pending_setup", shopDomain: STORE, recipient: "", order: null, by: "owner" });
    assert.equal(db.getMerchant(STORE)?.platform, "woocommerce");
    assert.equal(db.listMerchants().find((merchant) => merchant.id === STORE)?.platform, "woocommerce");
    db.createNativeMerchant({ id: "feria", name: "Feria" });
    db.registerInstalledMerchant("tienda-shopify.myshopify.com");
    assert.deepEqual(db.listMerchants().map((merchant) => [merchant.id, merchant.platform]), [["feria", "native"], ["tienda-lila", "woocommerce"], ["tienda-shopify", "shopify"]]);

    const shopifyClient = { kind: "shopify" as const, domain: "tienda-shopify.myshopify.com" };
    const service = new CommerceService(config(run.databasePath), db, composeDirectories({ native: createNativeDirectory(db), woocommerce: createWooCommerceDirectory(db, cipher), shopify: { clientFor: () => shopifyClient as any } }));
    assert.equal(service.platformFor(STORE).kind, "woocommerce");
    assert.throws(() => service.shopifyFor(STORE), /Store tienda-lila is not on Shopify/);
    assert.throws(() => service.shopifyFor("feria"), /Store feria is not on Shopify/);
    assert.equal(service.shopifyFor("tienda-shopify"), shopifyClient as any, "a Shopify store is answered as before");
  } finally { restoreLogs(); db.close(); await woo.close(); run.close(); }
});

// ----- Credentials at rest -----

test("the cipher works without Shopify OAuth, says nothing about Shopify, and is absent when no key is set", () => {
  assert.equal(tokenCipherFromEnvironment({}), undefined);
  assert.equal(tokenCipherFromEnvironment({ SETAREH_TOKEN_ENCRYPTION_KEY: "  " }), undefined);
  // Only the key is in this environment: no SHOPIFY_* variable, no base URL.
  const cipher = tokenCipherFromEnvironment({ SETAREH_TOKEN_ENCRYPTION_KEY: KEY });
  assert.ok(cipher instanceof TokenCipher);
  const sealed = cipher.encrypt("valor", "tienda-a");
  assert.equal(cipher.decrypt(sealed, "tienda-a"), "valor");
  assert.throws(() => cipher.decrypt(sealed, "tienda-b"), "bound to what it was encrypted for");
  const short = randomBytes(16).toString("base64");
  for (const failure of [() => tokenCipherFromEnvironment({ SETAREH_TOKEN_ENCRYPTION_KEY: short }), () => cipher.decrypt("v0:abc", "tienda-a"), () => cipher.decrypt("v1:abc", "tienda-a")]) {
    assert.throws(failure, (error: unknown) => error instanceof Error && !/shopify/i.test(error.message) && !error.message.includes(short));
  }
  assert.throws(() => tokenCipherFromEnvironment({ SETAREH_TOKEN_ENCRYPTION_KEY: short }), /SETAREH_TOKEN_ENCRYPTION_KEY must be 32 random bytes encoded as base64/);
});

test("the consumer key and secret are stored encrypted and bound to their store: a copied or swapped row does not decrypt", async () => {
  const run = fixture();
  const db = run.open();
  const lines: string[] = [];
  const restoreLogs = captureLogs((line) => lines.push(line));
  try {
    const cipher = new TokenCipher(KEY);
    await registerWooCommerceStore(db, cipher, { id: STORE, name: "Tienda Lila", storeUrl: "https://tienda.example/", credentials, skipCheck: true });
    await registerWooCommerceStore(db, cipher, { id: "otra-tienda", name: "Otra tienda", storeUrl: "https://otra.example/tienda/", credentials: otherCredentials, skipCheck: true });
    const [other, mine] = run.rows();
    assert.deepEqual([mine.merchant_id, mine.store_url, other.store_url], [STORE, "https://tienda.example", "https://otra.example/tienda"], "the address is stored as given, without a trailing slash");
    assertNoSecret(JSON.stringify(run.rows()), "the table");
    assert.match(mine.consumer_key_enc, /^v1:/);
    assert.match(mine.consumer_secret_enc, /^v1:/);
    assertNoSecret(lines.join("\n"), "the log");

    const directory = createWooCommerceDirectory(db, cipher);
    const merchant = (id: string) => db.getMerchant(id)!;
    assert.equal(directory.clientFor(merchant(STORE)).domain, "tienda.example");

    // The row of one store written over another's: same key, same instance, and it still does not open.
    run.raw("UPDATE woocommerce_store SET consumer_key_enc = ?, consumer_secret_enc = ? WHERE merchant_id = ?", mine.consumer_key_enc, mine.consumer_secret_enc, "otra-tienda");
    const unreadable = (id: string) => (error: unknown) => error instanceof CommerceError && error.code === "store_platform_not_configured" && error.httpStatus === 503 && error.message.includes(`cannot be decrypted`) && error.message.includes(`woocommerce-credentials ${id}`);
    assert.throws(() => directory.clientFor(merchant("otra-tienda")), unreadable("otra-tienda"));
    // Nor do the two fields of one row stand in for each other.
    run.raw("UPDATE woocommerce_store SET consumer_key_enc = ?, consumer_secret_enc = ? WHERE merchant_id = ?", mine.consumer_secret_enc, mine.consumer_key_enc, STORE);
    assert.throws(() => createWooCommerceDirectory(db, cipher).clientFor(merchant(STORE)), unreadable(STORE));
    // Another instance's key reads nothing.
    run.raw("UPDATE woocommerce_store SET consumer_key_enc = ?, consumer_secret_enc = ? WHERE merchant_id = ?", mine.consumer_key_enc, mine.consumer_secret_enc, STORE);
    assert.throws(() => createWooCommerceDirectory(db, new TokenCipher(randomBytes(32).toString("base64"))).clientFor(merchant(STORE)), unreadable(STORE));
    assert.ok(lines.some((line) => line.includes("merchant.platform_not_configured") && line.includes("woocommerce_credentials_unreadable")));
    assertNoSecret(lines.join("\n"), "the log");

    // What seals a pair is specific to the store it is sealed for.
    const sealed = sealWooCommerceCredentials(cipher, STORE, credentials);
    assert.equal(cipher.decrypt(sealed.consumerKeyEnc, "woocommerce:tienda-lila:consumer_key"), consumerKey);
    assert.throws(() => cipher.decrypt(sealed.consumerKeyEnc, "woocommerce:otra-tienda:consumer_key"));
  } finally { restoreLogs(); db.close(); run.close(); }
});

test("the two lines are read as key then secret, and a refusal never repeats what was typed", () => {
  assert.deepEqual(parseWooCommerceCredentials(`  ${consumerKey}  \r\n\r\n${consumerSecret}\r\n`), credentials);
  const refused: Array<[string, RegExp]> = [
    ["", /Expected two lines.*received 0/],
    [consumerKey, /Expected two lines.*received 1/],
    [`${consumerKey}\n${consumerSecret}\n${consumerSecret}`, /received 3/],
    [`${consumerSecret}\n${consumerKey}`, /wrong order/],
    [`una-clave-cualquiera\n${consumerSecret}`, /consumer key starts with ck_/],
    [`${consumerKey}\n${consumerKey}`, /consumer secret with cs_/],
  ];
  for (const [text, expected] of refused) {
    assert.throws(() => parseWooCommerceCredentials(text), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, expected);
      assertNoSecret(error.message, "the refusal");
      assert.ok(!error.message.includes("una-clave-cualquiera"));
      return true;
    });
  }
  // Should a key ever reach a log line, it does not survive it.
  assert.equal(scrub(`key ${consumerKey} and ${consumerSecret}`), "key [woocommerce-key] and [woocommerce-key]");
});

// ----- Registration by command -----

test("create-woocommerce checks the key against the store, stores it encrypted and leaves the store pending its owner's setup", async () => {
  const run = fixture();
  const woo = await wooDouble({ onlyKey: credentials });
  try {
    const args = ["create-woocommerce", STORE, "--name", "Tienda Lila", "--url", `${woo.baseUrl}/`];
    const created = await run.merchant(args, { input: piped() });
    assert.equal(created.status, 0, created.stderr);
    const body = output(created);
    assert.deepEqual({ created: body.created, id: body.id, name: body.name, platform: body.platform, status: body.status, storeUrl: body.storeUrl, payoutAddress: body.payoutAddress, maxOrderUsdc: body.maxOrderUsdc, storeChecked: body.storeChecked, credentials: body.credentials },
      { created: true, id: STORE, name: "Tienda Lila", platform: "woocommerce", status: "pending_setup", storeUrl: woo.baseUrl, payoutAddress: null, maxOrderUsdc: null, storeChecked: { currency: "CLP", sampleProducts: 1 }, credentials: "stored encrypted" });
    assert.match(String(body.note), /setup-link tienda-lila/);
    assertNoSecret(created.stdout + created.stderr, "the command's output");
    assert.ok(args.every((arg) => !SECRETS.includes(arg)), "nothing secret travelled as an argument");

    // The check was two reads with the key in the Authorization header, and nothing was written to the store.
    assert.deepEqual(woo.requests.map((request) => `${request.method} ${request.path}`), ["GET /data/currencies/current", "GET /products"]);
    assert.ok(woo.requests.every((request) => request.headers.authorization === `Basic ${basic(credentials)}` && !request.rawUrl.includes("consumer")));
    assertNoSecret(JSON.stringify(run.rows()), "the table");
    assert.equal(run.rows().length, 1);

    const listed = output(await run.merchant(["list"]));
    assert.deepEqual((listed.merchants as Array<Record<string, unknown>>).map((merchant) => [merchant.id, merchant.platform, merchant.storeUrl, merchant.status]), [[STORE, "woocommerce", woo.baseUrl, "pending_setup"]]);
    assertNoSecret(JSON.stringify(listed), "the list");

    // The same id cannot be registered twice, on any platform, and the first registration stays as it was.
    const before = JSON.stringify(run.rows());
    const twice = await run.merchant(args, { input: piped(otherCredentials) });
    assert.notEqual(twice.status, 0);
    assert.match(twice.stderr, /A store with id tienda-lila is already registered/);
    assert.notEqual((await run.merchant(["create-native", STORE, "--name", "Otra"])).status, 0);
    assert.equal(JSON.stringify(run.rows()), before);
  } finally { await woo.close(); run.close(); }
});

test("create-woocommerce saves nothing when the store rejects the key, sells in another currency, cannot be reached or is not given safely", async () => {
  const run = fixture();
  const woo = await wooDouble({ onlyKey: credentials });
  const dollars = await wooDouble({ currency: "USD" });
  try {
    const create = (extra: string[], options?: { input?: string; env?: Record<string, string> }, url = woo.baseUrl) => run.merchant(["create-woocommerce", STORE, "--name", "Tienda Lila", "--url", url, ...extra], options);
    const nothingSaved = (result: Result, expected: RegExp) => {
      assert.notEqual(result.status, 0, "the command must fail");
      assert.match(result.stderr, expected);
      assertNoSecret(result.stdout + result.stderr, "the failed command's output");
      const db = run.open();
      try { assert.equal(db.getMerchant(STORE), undefined, "no store was registered"); } finally { db.close(); }
      assert.equal(run.rows().length, 0, "no credentials were stored");
    };

    // A key the store does not know: the store's 401 is reported in Setareh's own words.
    nothingSaved(await create([], { input: piped(otherCredentials) }), /did not pass the check, and nothing was saved\. WooCommerce rejected Setareh's REST API key \(401\)/);
    // A store that does not sell in Chilean pesos.
    nothingSaved(await create([], { input: piped() }, dollars.baseUrl), /nothing was saved\. This WooCommerce store sells in USD; Setareh only serves stores whose currency is CLP/);
    // A store that does not answer (nothing listens on port 9).
    nothingSaved(await create([], { input: piped(), env: { WOOCOMMERCE_TIMEOUT_MS: "500" } }, "http://127.0.0.1:9"), /nothing was saved\. WooCommerce REST API (unreachable|timed out)/);
    // An address that would send the key in the clear, or that carries credentials.
    nothingSaved(await create(["--skip-check"], { input: piped() }, "http://tienda.example"), /must use HTTPS/);
    nothingSaved(await create(["--skip-check"], { input: piped() }, "https://usuario:clave@tienda.example"), /must not contain credentials/);

    // Credentials that are missing, incomplete, in the wrong order, or passed where the shell would remember them.
    nothingSaved(await create([]), /Expected two lines.*received 0/);
    nothingSaved(await create([], { input: `${consumerKey}\n` }), /Expected two lines.*received 1/);
    nothingSaved(await create([], { input: `${consumerSecret}\n${consumerKey}\n` }), /wrong order/);
    nothingSaved(await create(["--skip-check", consumerKey, consumerSecret]), /never passed on the command line/);
    nothingSaved(await create(["--credentials-file", join(run.directory, "no-existe.txt")]), /credentials file .*no-existe\.txt could not be read/);
    // No encryption key: the credentials are not stored in the clear instead.
    nothingSaved(await create([], { input: piped(), env: { SETAREH_TOKEN_ENCRYPTION_KEY: "" } }), /SETAREH_TOKEN_ENCRYPTION_KEY is not set, and a WooCommerce store's consumer key and secret are only stored encrypted/);
    nothingSaved(await create([], { input: piped(), env: { SETAREH_TOKEN_ENCRYPTION_KEY: "corta" } }), /SETAREH_TOKEN_ENCRYPTION_KEY must be 32 random bytes/);
    // The usual rules for a name, an id and the arguments.
    nothingSaved(await run.merchant(["create-woocommerce", STORE, "--name", "<b>x</b>", "--url", woo.baseUrl], { input: piped() }), /Invalid name/);
    nothingSaved(await run.merchant(["create-woocommerce", STORE, "--name", "Tienda Lila"], { input: piped() }), /Usage:/);
    const badId = await run.merchant(["create-woocommerce", "Tienda.Lila", "--name", "Tienda Lila", "--url", woo.baseUrl, "--skip-check"], { input: piped() });
    assert.notEqual(badId.status, 0);
    assert.match(badId.stderr, /A WooCommerce store id uses lowercase letters, digits and hyphens only/);
    assert.equal(run.rows().length, 0);
  } finally { await woo.close(); await dollars.close(); run.close(); }
});

test("the credentials can come from a file of two lines, and --skip-check registers a store without asking it", async () => {
  const run = fixture();
  try {
    const file = join(run.directory, "woo-key.txt");
    writeFileSync(file, piped(), { mode: 0o600 });
    // Nothing answers at this address: with --skip-check the command does not find out.
    const created = await run.merchant(["create-woocommerce", STORE, "--skip-check", "--name", "Tienda Lila", "--url", "https://tienda.example/wp", "--credentials-file", file]);
    assert.equal(created.status, 0, created.stderr);
    const body = output(created);
    assert.deepEqual({ id: body.id, platform: body.platform, storeUrl: body.storeUrl, status: body.status }, { id: STORE, platform: "woocommerce", storeUrl: "https://tienda.example/wp", status: "pending_setup" });
    assert.match(String(body.storeChecked), /skipped \(--skip-check\)/);
    assertNoSecret(created.stdout + created.stderr, "the command's output");
    assert.doesNotMatch(created.stderr, /woocommerce\.call/, "the store was not called");
    // What was stored is the pair in the file.
    const db = run.open();
    try {
      const stored = db.getWooCommerceStore(STORE)!;
      const cipher = new TokenCipher(KEY);
      assert.deepEqual([cipher.decrypt(stored.consumerKeyEnc, "woocommerce:tienda-lila:consumer_key"), cipher.decrypt(stored.consumerSecretEnc, "woocommerce:tienda-lila:consumer_secret")], [consumerKey, consumerSecret]);
    } finally { db.close(); }
  } finally { run.close(); }
});

test("woocommerce-credentials replaces the key of a store after checking it, and a service that is running uses the new one", async () => {
  const run = fixture();
  let accepted = credentials;
  const woo = await wooDouble();
  // The store accepts whichever key is current: rotating it there is what makes the old one stop working.
  const gate = () => woo.faults.push((request, response, apply) => {
    gate();
    const ok = request.headers.authorization === `Basic ${basic(accepted)}`;
    const result = ok ? apply() : { status: 401, body: { code: "woocommerce_rest_cannot_view", message: "Sorry, you cannot list resources.", data: { status: 401 } } };
    response.writeHead(result.status, { "Content-Type": "application/json" });
    response.end(JSON.stringify(result.body));
  });
  gate();
  const restoreLogs = captureLogs(() => undefined);
  try {
    assert.equal((await run.merchant(["create-woocommerce", STORE, "--name", "Tienda Lila", "--url", woo.baseUrl], { input: piped() })).status, 0);
    const db = run.open();
    try {
      const directory = createWooCommerceDirectory(db, new TokenCipher(KEY));
      const merchant = () => db.getMerchant(STORE)!;
      const first = directory.clientFor(merchant());
      assert.equal(directory.clientFor(merchant()), first, "one client per store while its credentials stand");
      assert.equal((await first.searchVariants("llavero", 5)).length, 1);
      const before = run.rows()[0];

      // A key the store does not accept is not saved over the one that works.
      const wrong = await run.merchant(["woocommerce-credentials", STORE], { input: piped(otherCredentials) });
      assert.notEqual(wrong.status, 0);
      assert.match(wrong.stderr, /nothing was saved\. WooCommerce rejected Setareh's REST API key \(401\)/);
      assert.deepEqual(run.rows()[0], before);
      assert.equal(directory.clientFor(merchant()), first);

      // The store rotates its key; the operator enters the new one.
      accepted = otherCredentials;
      await assert.rejects(first.searchVariants("llavero", 5), /rejected Setareh's REST API key/, "the old key stopped working at the store");
      const replaced = await run.merchant(["woocommerce-credentials", STORE], { input: piped(otherCredentials) });
      assert.equal(replaced.status, 0, replaced.stderr);
      const body = output(replaced);
      assert.deepEqual({ updated: body.updated, id: body.id, storeUrl: body.storeUrl, storeChecked: body.storeChecked, status: body.status }, { updated: true, id: STORE, storeUrl: woo.baseUrl, storeChecked: { currency: "CLP", sampleProducts: 1 }, status: "pending_setup" });
      assert.match(replaced.stderr, /merchant\.woocommerce_credentials_replaced.*operadora/);
      assertNoSecret(replaced.stdout + replaced.stderr + wrong.stdout + wrong.stderr, "the commands' output");
      const after = run.rows()[0];
      assert.deepEqual([after.store_url, after.created_at], [before.store_url, before.created_at], "the address and the registration stay");
      assert.notEqual(after.consumer_secret_enc, before.consumer_secret_enc);
      assertNoSecret(JSON.stringify(after), "the table");

      // The directory was built before the command ran, as the service's is: it notices, with no restart.
      const second = directory.clientFor(merchant());
      assert.notEqual(second, first);
      assert.equal((await second.searchVariants("llavero", 5)).length, 1);
      assert.equal(directory.clientFor(merchant()), second);

      // Only a WooCommerce store has such credentials.
      db.createNativeMerchant({ id: "feria", name: "Feria" });
    } finally { db.close(); }
    const native = await run.merchant(["woocommerce-credentials", "feria", "--skip-check"], { input: piped() });
    assert.notEqual(native.status, 0);
    assert.match(native.stderr, /Store feria is on the native platform; only a WooCommerce store has WooCommerce credentials/);
    const unknown = await run.merchant(["woocommerce-credentials", "no-existe", "--skip-check"], { input: piped() });
    assert.match(unknown.stderr, /Merchant no-existe is not registered/);
    assert.equal(run.rows().length, 1);
  } finally { restoreLogs(); await woo.close(); run.close(); }
});

// ----- Directory and wiring -----

test("the directory refuses a store on another platform, an instance without the key and a store without credentials, each by name", async () => {
  const run = fixture();
  const db = run.open();
  const lines: string[] = [];
  const restoreLogs = captureLogs((line) => lines.push(line));
  try {
    const cipher = new TokenCipher(KEY);
    await registerWooCommerceStore(db, cipher, { id: STORE, name: "Tienda Lila", storeUrl: "https://tienda.example", credentials, skipCheck: true });
    db.createNativeMerchant({ id: "feria", name: "Feria" });
    db.registerInstalledMerchant("tienda-shopify.myshopify.com");
    const directory = createWooCommerceDirectory(db, cipher);
    assert.throws(() => directory.clientFor(db.getMerchant("feria")!), /Store feria is on the native platform, not a WooCommerce store/);
    assert.throws(() => directory.clientFor(db.getMerchant("tienda-shopify")!), /Store tienda-shopify is on the shopify platform, not a WooCommerce store/);
    assert.throws(() => createNativeDirectory(db).clientFor(db.getMerchant(STORE)!), /Store tienda-lila is on the woocommerce platform, not a native store/);

    const refused = (reason: string, message: RegExp) => (error: unknown) => error instanceof CommerceError && error.code === "store_platform_not_configured" && error.httpStatus === 503 && message.test(error.message) && lines.some((line) => line.includes(`"reason":"${reason}"`) && line.includes(STORE));
    assert.throws(() => createWooCommerceDirectory(db, undefined).clientFor(db.getMerchant(STORE)!), refused("encryption_key_not_set", /Store tienda-lila keeps its catalog and orders on WooCommerce\. SETAREH_TOKEN_ENCRYPTION_KEY is not set/));
    run.raw("DELETE FROM woocommerce_store WHERE merchant_id = ?", STORE);
    assert.throws(() => directory.clientFor(db.getMerchant(STORE)!), refused("woocommerce_credentials_missing", /has no credentials on record\. Enter them with: npm run merchant -- woocommerce-credentials tienda-lila/));
    await assert.rejects(replaceWooCommerceCredentials(db, cipher, { id: STORE, credentials, skipCheck: true }), /has no WooCommerce address on record/);
    await assert.rejects(registerWooCommerceStore(db, undefined, { id: "sin-llave", name: "Sin llave", storeUrl: "https://tienda.example", credentials, skipCheck: true }), /SETAREH_TOKEN_ENCRYPTION_KEY is not set/);
    assertNoSecret(lines.join("\n"), "the log");
  } finally { restoreLogs(); db.close(); run.close(); }
});

test("the runtime every command builds serves a WooCommerce store, and a bad or missing key only stops the stores that need it", async () => {
  const run = fixture();
  const woo = await wooDouble({ onlyKey: credentials });
  const db = run.open();
  const restoreLogs = captureLogs(() => undefined);
  try {
    await registerWooCommerceStore(db, new TokenCipher(KEY), { id: STORE, name: "Tienda Lila", storeUrl: woo.baseUrl, credentials });
    const payout = Keypair.random().publicKey();
    db.completeMerchantSetup({ shopDomain: STORE, name: "Tienda Lila", stellarRecipient: payout, maxOrderUsdc: 50, maxDayUsdc: 100 });
    db.createNativeMerchant({ id: "feria", name: "Feria" });
    db.completeMerchantSetup({ shopDomain: "feria", name: "Feria", stellarRecipient: payout, maxOrderUsdc: 50, maxDayUsdc: 100 });
    const merchant = (id: string) => db.getMerchant(id)!;

    await asInstance(async () => {
      const runtime = createStoreRuntime(db, undefined);
      assert.equal(runtime.shopify, undefined);
      assert.equal(runtime.stores.clientFor(merchant(STORE)).kind, "woocommerce");
      assert.equal(runtime.stores.clientFor(merchant(STORE)), runtime.woocommerce.clientFor(merchant(STORE)));
      assert.equal(runtime.stores.clientFor(merchant("feria")).kind, "native");
      const service = new CommerceService(config(run.databasePath), db, runtime.stores, confirmingChain(payout, 100_000_000n), liveFxDouble(RATE));
      const catalog = await service.searchCatalog(STORE, "llavero lila", 5);
      assert.deepEqual(catalog.products.map((entry) => [entry.variant.id, entry.variant.price, entry.variant.currency]), [[wooVariantId(simple.id), "10000", "CLP"]]);
      assert.equal(catalog.store, STORE, "the public answer names the store by its id, not by its address");
    });

    for (const [key, reason] of [["", /SETAREH_TOKEN_ENCRYPTION_KEY is not set/], ["no-es-una-llave", /SETAREH_TOKEN_ENCRYPTION_KEY is not 32 random bytes/]] as const) {
      await asInstance(async () => {
        // Building the runtime does not fail: an instance with native stores alone still starts.
        const runtime = createStoreRuntime(db, undefined);
        const service = new CommerceService(config(run.databasePath), db, runtime.stores, undefined, liveFxDouble(RATE));
        assert.equal((await service.searchCatalog("feria", "", 5)).products.length, 0, "the native store is served");
        await assert.rejects(service.searchCatalog(STORE, "", 5), (error: unknown) => error instanceof CommerceError && error.code === "store_platform_not_configured" && error.httpStatus === 503 && reason.test(error.message));
      }, { SETAREH_TOKEN_ENCRYPTION_KEY: key });
    }
  } finally { restoreLogs(); db.close(); await woo.close(); run.close(); }
});

// ----- Variant ids -----

test("the public schemas and the buyer package accept a WooCommerce variation and a simple product, and the two lists stay equal", () => {
  assert.deepEqual([...VARIANT_ID_PREFIXES], [SHOPIFY_VARIANT_PREFIX, NATIVE_VARIANT_PREFIX, WOO_VARIATION_PREFIX, WOO_PRODUCT_PREFIX]);
  assert.deepEqual(AGENT_VARIANT_ID_PREFIXES, [...VARIANT_ID_PREFIXES], "the buyer package's copy matches the service");
  assert.deepEqual([WOO_VARIATION_PREFIX, WOO_PRODUCT_PREFIX], ["gid://woocommerce/Variation/", "gid://woocommerce/Product/"]);
  for (const id of [wooVariantId(11), wooVariantId(20, 21), `${SHOPIFY_VARIANT_PREFIX}1`, `${NATIVE_VARIANT_PREFIX}x`]) {
    assert.ok(isVariantId(id), id);
    assert.ok(AGENT_VARIANT_ID_PREFIXES.some((prefix) => id.startsWith(prefix)), id);
  }
  // An order is not something to buy, and another platform's ids are nobody's.
  for (const id of [wooOrderId(501), "gid://woocommerce/Order/1", "gid://other/Variant/1", "11", ""]) {
    assert.equal(isVariantId(id), false, id);
    assert.equal(AGENT_VARIANT_ID_PREFIXES.some((prefix) => id.startsWith(prefix)), false, id);
  }
});

// ----- doctor --verify -----

test("doctor's store check asks a WooCommerce store itself: its credentials decrypt, it answers, and it sells in CLP", async () => {
  const run = fixture();
  const woo = await wooDouble({ onlyKey: credentials });
  const empty = await wooDouble({ products: [] });
  const db = run.open();
  const lines: string[] = [];
  const restoreLogs = captureLogs((line) => lines.push(line));
  try {
    const cipher = new TokenCipher(KEY);
    const payout = Keypair.random().publicKey();
    await registerWooCommerceStore(db, cipher, { id: STORE, name: "Tienda Lila", storeUrl: woo.baseUrl, credentials });
    db.completeMerchantSetup({ shopDomain: STORE, name: "Tienda Lila", stellarRecipient: payout, maxOrderUsdc: 50, maxDayUsdc: 100 });
    await registerWooCommerceStore(db, cipher, { id: "tienda-vacia", name: "Tienda vacía", storeUrl: empty.baseUrl, credentials });
    db.completeMerchantSetup({ shopDomain: "tienda-vacia", name: "Tienda vacía", stellarRecipient: payout, maxOrderUsdc: 50, maxDayUsdc: 100 });
    const checkRecipient = async (recipient: string) => (recipient === payout ? { ok: true as const } : { ok: false as const, reason: "account_not_found" as const });
    const merchant = (id = STORE) => db.getMerchant(id)!;

    await asInstance(async () => {
      // The directory doctor itself builds.
      const input = { config: config(run.databasePath), db, stores: createStoreRuntime(db, undefined).stores, checkRecipient };
      const checked = await verifyStore({ ...input, merchant: merchant() });
      assert.deepEqual(checked, { verified: { woocommerce: true, credentialsDecrypt: true, storeAnswers: true, currency: "CLP", sampleVariants: 1, payoutAccountTrustsUsdc: true, capsSet: true }, warnings: [] });
      assert.ok(woo.requests.length > 0 && woo.requests.every((request) => request.method === "GET"), "the check only reads");
      assertNoSecret(JSON.stringify(checked), "the report");

      // A store with nothing published is a warning, not a failure: its payments would still work.
      const nothing = await verifyStore({ ...input, merchant: merchant("tienda-vacia") });
      assert.equal(nothing.verified.sampleVariants, 0);
      assert.match(nothing.warnings.join(" "), /tienda-vacia: the store is active but WooCommerce lists no published product/);

      // The currency is asked again on every check, even through a client that saw CLP a moment ago.
      const inDollars = () => woo.faults.push((request, response, apply) => {
        inDollars();
        const result = request.url?.includes("/data/currencies/current") ? { status: 200, body: { code: "USD" } } : apply();
        response.writeHead(result.status, { "Content-Type": "application/json" });
        response.end(JSON.stringify(result.body));
      });
      inDollars();
      await assert.rejects(verifyStore({ ...input, merchant: merchant() }), /sells in USD; Setareh only serves stores whose currency is CLP/);
      woo.faults.length = 0;

      // The payout account and the caps are checked as for any store.
      db.completeMerchantSetup({ shopDomain: STORE, name: "Tienda Lila", stellarRecipient: Keypair.random().publicKey(), maxOrderUsdc: 50, maxDayUsdc: 100 });
      await assert.rejects(verifyStore({ ...input, merchant: merchant() }), /payout account on stellar:testnet: account_not_found/);
      db.completeMerchantSetup({ shopDomain: STORE, name: "Tienda Lila", stellarRecipient: payout, maxOrderUsdc: 50, maxDayUsdc: 100 });

      // The store stopped accepting the key that is on record.
      await replaceWooCommerceCredentials(db, cipher, { id: STORE, credentials: otherCredentials, skipCheck: true });
      await assert.rejects(verifyStore({ ...input, merchant: merchant() }), /WooCommerce rejected Setareh's REST API key \(401\)/);
      await replaceWooCommerceCredentials(db, cipher, { id: STORE, credentials, skipCheck: true });
      assert.equal((await verifyStore({ ...input, merchant: merchant() })).verified.woocommerce, true);

      // Credentials another key encrypted: said as what it is, before the store is asked anything.
      const asked = woo.requests.length;
      const otherKey = { ...input, stores: composeDirectories({ woocommerce: createWooCommerceDirectory(db, new TokenCipher(randomBytes(32).toString("base64"))) }) };
      await assert.rejects(verifyStore({ ...otherKey, merchant: merchant() }), /cannot be decrypted with this instance's SETAREH_TOKEN_ENCRYPTION_KEY/);
      assert.equal(woo.requests.length, asked);
    });
    // An instance that lost its key.
    await asInstance(async () => {
      await assert.rejects(verifyStore({ config: config(run.databasePath), db, stores: createStoreRuntime(db, undefined).stores, checkRecipient, merchant: merchant() }), /SETAREH_TOKEN_ENCRYPTION_KEY is not set/);
    }, { SETAREH_TOKEN_ENCRYPTION_KEY: "" });
    assertNoSecret(lines.join("\n"), "the log");
  } finally { restoreLogs(); db.close(); await woo.close(); await empty.close(); run.close(); }
});

// ----- End to end -----

test("end to end: registered by command, set up by its owner through the link, then quoted and paid once, with the transaction on the WooCommerce order", async () => {
  const run = fixture();
  const woo = await wooDouble({ onlyKey: credentials });
  const settle = { calls: 0 };
  const facilitator = createServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    if (request.url === "/supported") return response.end(JSON.stringify({ kinds: [{ x402Version: 2, scheme: "exact", network: "stellar:testnet", extra: { areFeesSponsored: true } }], extensions: [], signers: {} }));
    if (request.url === "/settle") settle.calls += 1;
    response.end(JSON.stringify({ success: true, payer: "GBUYER", transaction: TRANSACTION, network: "stellar:testnet", amount: "100000000" }));
  });
  await new Promise<void>((done) => facilitator.listen(0, "127.0.0.1", done));
  const facilitatorAddress = facilitator.address();
  assert.ok(facilitatorAddress && typeof facilitatorAddress !== "string");
  const lines: string[] = [];
  try {
    // 1. The operator registers the store: the key by standard input, checked against the store itself.
    const created = await run.merchant(["create-woocommerce", STORE, "--name", "Tienda Lila", "--url", woo.baseUrl], { input: piped() });
    assert.equal(created.status, 0, created.stderr);
    assert.deepEqual({ status: output(created).status, platform: output(created).platform, storeChecked: output(created).storeChecked }, { status: "pending_setup", platform: "woocommerce", storeChecked: { currency: "CLP", sampleProducts: 1 } });

    // 2. The operator issues its setup link, as for a native store.
    const issued = await run.merchant(["setup-link", STORE]);
    assert.equal(issued.status, 0, issued.stderr);
    const link = new URL(String(output(issued).link));
    assert.equal(`${link.origin}${link.pathname}`, "https://api.setareh.example/setup");
    const token = link.searchParams.get("token")!;
    assert.match(issued.stderr, /merchant\.setup_link_issued.*operadora/);
    assert.ok(!issued.stderr.includes(token), "the token is never logged");
    assertNoSecret(created.stdout + created.stderr + issued.stdout + issued.stderr, "the commands' output");

    await asInstance(async () => {
      const restoreLogs = captureLogs((line) => lines.push(line));
      const db = run.open();
      const payout = Keypair.random().publicKey();
      // 3. The service, built as index.ts builds it: the composed directory of createStoreRuntime.
      const service = new CommerceService(config(run.databasePath, `http://127.0.0.1:${facilitatorAddress.port}`), db, createStoreRuntime(db, undefined).stores, confirmingChain(payout, 100_000_000n), liveFxDouble(RATE));
      const server = createHttpApp(service, { checkRecipient: async (address) => (address === payout ? { ok: true } : { ok: false, reason: "account_not_found" }) }).listen(0, "127.0.0.1");
      const base = await new Promise<string>((done) => server.on("listening", () => { const at = server.address(); assert.ok(at && typeof at !== "string"); done(`http://127.0.0.1:${at.port}`); }));
      const json = { "Content-Type": "application/json" };
      try {
        await assert.rejects(service.searchCatalog(STORE, "", 5), /not enabled/, "a store that has not finished its setup sells nothing");

        // 4. The owner opens the link and enters the payout address and the caps. No Shopify anywhere on the page.
        const form = await fetch(`${base}${link.pathname}${link.search}`);
        assert.equal(form.status, 200);
        const html = await form.text();
        assert.doesNotMatch(html, /shopify/i, "a WooCommerce store's page does not mention Shopify");
        assert.match(html, /Tienda Lila/);
        assert.match(html, /action="\/setup"/);
        assert.match(html, /pide uno nuevo a la persona de Setareh/);
        const saved = await fetch(`${base}/setup`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token, name: "Tienda Lila", stellarRecipient: payout, maxOrderUsdc: "40", maxDayUsdc: "120" }) });
        assert.equal(saved.status, 200);
        const done = await saved.text();
        assert.match(done, /quedó activa/);
        assert.doesNotMatch(done, /shopify/i);
        const active = db.getMerchant(STORE)!;
        assert.deepEqual({ status: active.status, platform: active.platform, recipient: active.stellarRecipient, order: active.maxOrderUsdc, day: active.maxDayUsdc, by: active.configuredBy }, { status: "active", platform: "woocommerce", recipient: payout, order: 40, day: 120, by: "owner" });
        const used = await fetch(`${base}/setup?token=${token}`);
        assert.equal(used.status, 410, "the link worked once");
        assert.doesNotMatch(await used.text(), /shopify|install\?shop/i);

        // 5. An agent finds the product, with the store's own stock, and quotes it over the public route.
        const catalog = (await (await fetch(`${base}/v1/catalog?merchantId=${STORE}&query=llavero%20lila`)).json()) as { products: Array<{ product: { title: string }; variant: { id: string; price: string; currency: string }; availability: { canPurchase: boolean; inventoryQuantity: number } }> };
        assert.deepEqual(catalog.products.map((entry) => [entry.product.title, entry.variant.id, entry.variant.price, entry.variant.currency, entry.availability.canPurchase, entry.availability.inventoryQuantity]), [["Llavero lila", wooVariantId(simple.id), "10000", "CLP", true, 3]]);
        const quoted = await fetch(`${base}/v1/quotes`, { method: "POST", headers: json, body: JSON.stringify({ merchantId: STORE, items: [{ variantId: wooVariantId(simple.id), quantity: 1 }], ...buyer, userConfirmed: true }) });
        assert.equal(quoted.status, 201, "the public route accepts a WooCommerce variant id");
        const quote = (await quoted.json()) as { quoteId: string; merchantId: string; shopifyDraftOrder: { id: string; name: string; currency: string; total: string }; payment: { amount: string; payTo: string; network: string } };
        assert.deepEqual({ id: quote.shopifyDraftOrder.id, name: quote.shopifyDraftOrder.name, currency: quote.shopifyDraftOrder.currency, total: quote.shopifyDraftOrder.total, amount: quote.payment.amount, payTo: quote.payment.payTo, merchantId: quote.merchantId },
          { id: wooOrderId(501), name: "#501", currency: "CLP", total: "10000", amount: "10.0000000", payTo: payout, merchantId: STORE });
        const pending = woo.orders.get(501)!;
        assert.deepEqual({ status: pending.status, paid: pending.date_paid, quote: pending.meta_data.find((meta) => meta.key === WOO_META_QUOTE_ID)?.value }, { status: "pending", paid: null, quote: quote.quoteId });
        assert.equal(woo.products.get(simple.id)!.stock_quantity, 3, "a quote takes nothing from stock");

        // 6. The agent pays: one settlement, one order marked paid, one unit out of stock, the transaction on the order.
        const payEndpoint = `${base}/v1/quotes/${quote.quoteId}/pay-and-place`;
        const unpaid = await fetch(payEndpoint, { method: "POST", headers: json, body: JSON.stringify({ userConfirmed: true }) });
        assert.equal(unpaid.status, 402);
        const accepted = JSON.parse(Buffer.from(String(unpaid.headers.get("payment-required")), "base64url").toString("utf8")) as { resource: unknown; accepts: Array<{ payTo: string; amount: string }> };
        assert.deepEqual({ payTo: accepted.accepts[0].payTo, amount: accepted.accepts[0].amount }, { payTo: payout, amount: "100000000" });
        const pay = (signature: string) => fetch(payEndpoint, { method: "POST", headers: { ...json, "PAYMENT-SIGNATURE": Buffer.from(JSON.stringify({ x402Version: 2, resource: accepted.resource, accepted: accepted.accepts[0], payload: { signedAuthorization: signature } })).toString("base64url") }, body: JSON.stringify({ userConfirmed: true }) });
        const paid = await pay("first-signature");
        assert.equal(paid.status, 200);
        const order = (await paid.json()) as { status: string; shopifyOrder: { id: string; name: string }; payment: { transactionHash: string } };
        assert.deepEqual(order.shopifyOrder, { id: wooOrderId(501), name: "#501" });
        assert.deepEqual({ status: order.status, hash: order.payment.transactionHash }, { status: "created", hash: TRANSACTION });

        const stored = woo.orders.get(501)!;
        assert.equal(stored.status, "processing", "the store's order is the paid one");
        assert.ok(stored.date_paid);
        assert.equal(stored.transaction_id, TRANSACTION, "the paid order carries the transaction hash");
        assert.deepEqual(JSON.parse(String(stored.meta_data.find((meta) => meta.key === WOO_META_PAYMENT)?.value)), { quoteId: quote.quoteId, network: "stellar:testnet", asset: "USDC", transactionHash: TRANSACTION });
        assert.equal(woo.products.get(simple.id)!.stock_quantity, 2, "one unit left stock");
        const markedPaid = () => woo.requests.filter((request) => request.method === "PUT" && request.body?.set_paid === true).length;
        assert.equal(markedPaid(), 1);
        assert.equal(woo.orders.size, 1);

        // 7. Paying again, or asking for the order again, takes nothing more.
        assert.equal((await pay("second-signature")).status, 409);
        assert.deepEqual(await service.placePaidOrder(quote.quoteId, true).then((result) => result.shopifyOrder), order.shopifyOrder);
        assert.equal(settle.calls, 1);
        assert.equal(markedPaid(), 1, "the order was marked paid once");
        assert.equal(woo.products.get(simple.id)!.stock_quantity, 2, "stock was taken once");
        assert.equal(woo.orders.size, 1);
        const status = service.getOrderStatus(quote.quoteId);
        assert.deepEqual({ status: status.status, order: status.order, merchantId: status.merchantId }, { status: "created", order: order.shopifyOrder, merchantId: STORE });
        assert.ok(woo.requests.every((request) => request.headers.authorization === `Basic ${basic(credentials)}`), "every call carried the stored key");
      } finally {
        await new Promise<void>((closed) => server.close(() => closed()));
        db.close();
        restoreLogs();
      }
    });
    assertNoSecret(lines.join("\n"), "the service log");
    assert.ok(!lines.join("\n").includes(buyer.email), "nor the buyer");
  } finally {
    await new Promise<void>((done) => facilitator.close(() => done()));
    await woo.close();
    run.close();
  }
});

// ----- Reconciliation -----

test("reconcile:order adopts a WooCommerce order the store marked paid when its answer was lost, without paying it again", async () => {
  const run = fixture();
  const woo = await wooDouble({ onlyKey: credentials });
  const restoreLogs = captureLogs(() => undefined);
  try {
    const db = run.open();
    let quoteId: string;
    try {
      const cipher = new TokenCipher(KEY);
      const payout = Keypair.random().publicKey();
      await registerWooCommerceStore(db, cipher, { id: STORE, name: "Tienda Lila", storeUrl: woo.baseUrl, credentials });
      db.completeMerchantSetup({ shopDomain: STORE, name: "Tienda Lila", stellarRecipient: payout, maxOrderUsdc: 50, maxDayUsdc: 100 });
      const service = new CommerceService(config(run.databasePath), db, composeDirectories({ woocommerce: createWooCommerceDirectory(db, cipher) }), confirmingChain(payout, 200_000_000n), liveFxDouble(RATE));
      const quote = await service.createQuote({ merchantId: STORE, items: [{ variantId: wooVariantId(simple.id), quantity: 2 }], ...buyer, userConfirmed: true });
      quoteId = quote.quoteId;
      service.getPayableQuote(quoteId);
      service.markPaymentSubmitted(quoteId, {});
      db.recordPaymentSettled({ quoteId, network: "stellar:testnet", asset: "USDC", amount: db.getQuote(quoteId)!.totalUsdc, payTo: payout, paymentPayloadHash: "test", transactionHash: TRANSACTION, receipt: { transaction: TRANSACTION } });
      db.recordPaymentVerification(quoteId, { verdict: "verified" }, new Date().toISOString());
      // The store marks the order paid and the answer never arrives: the first PUT is applied, then dropped.
      const dropFirstUpdate = () => woo.faults.push((request, response, apply) => {
        if (request.method === "PUT") { apply(); request.socket.destroy(); return; }
        dropFirstUpdate();
        const result = apply();
        response.writeHead(result.status, { "Content-Type": "application/json" });
        response.end(JSON.stringify(result.body));
      });
      dropFirstUpdate();
      await assert.rejects(service.placePaidOrder(quoteId, true), /unreachable|timed out/);
      assert.equal(db.getQuote(quoteId)?.status, "manual_review");
      assert.equal(woo.orders.get(501)!.status, "processing", "the store did mark it paid");
      assert.equal(db.getOrderByQuote(quoteId), undefined);
    } finally { db.close(); }

    // The operator's command, in an instance with no Shopify variable, reaches the store with its stored key.
    const reconciled = await run.command("reconcile-order.ts", [quoteId]);
    assert.equal(reconciled.status, 0, reconciled.stderr);
    const report = JSON.parse(reconciled.stdout) as { status: string; shopifyOrder: { id: string; name: string } };
    assert.deepEqual({ status: report.status, order: report.shopifyOrder }, { status: "created", order: { id: wooOrderId(501), name: "#501" } });
    assert.equal(woo.orders.get(501)!.transaction_id, TRANSACTION);
    assert.equal(woo.requests.filter((request) => request.method === "PUT" && request.body?.set_paid === true).length, 1, "it was not marked paid a second time");
    assert.equal(woo.products.get(simple.id)!.stock_quantity, 1, "stock left once");
    assertNoSecret(reconciled.stdout + reconciled.stderr, "the command's output");
    const after = run.open();
    try { assert.equal(after.getQuote(quoteId)?.status, "created"); } finally { after.close(); }
  } finally { restoreLogs(); await woo.close(); run.close(); }
});
