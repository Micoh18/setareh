import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { issueAgentKey } from "./agent-keys.js";
import { importCatalog } from "./catalog-import.js";
import { SetarehDatabase } from "./db.js";
import { captureLogs } from "./log.js";
import { onboardingReport } from "./onboarding.js";

const STORE = "tienda-tres";
const backendDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function withDatabase(work: (database: SetarehDatabase, path: string) => void) {
  const directory = mkdtempSync(join(tmpdir(), "setareh-onboard-"));
  const restore = captureLogs(() => undefined);
  const path = join(directory, "setareh.db");
  const database = new SetarehDatabase(path);
  try { work(database, path); } finally { database.close(); restore(); rmSync(directory, { recursive: true, force: true }); }
}

const report = (database: SetarehDatabase, now?: Date) => onboardingReport({ merchant: database.getMerchant(STORE)!, variants: database.listNativeVariants(STORE), firstProductAt: database.firstNativeProductAt(STORE), keys: database.listAgentKeys(STORE), now });
const pending = (database: SetarehDatabase) => report(database).steps.filter((step) => !step.done).map((step) => step.step);
const csv = (stock: number) => `sku,product,variant,price_clp,stock,policy,image_url,status\nUNO,Producto uno,,1000,${stock},DENY,,active`;

test("onboarding: a store is ready only with payout and caps, a product that can be sold and a usable key", () => withDatabase((database) => {
  database.createNativeMerchant({ id: STORE, name: "Tienda tres" });
  assert.deepEqual(pending(database), ["payout_and_caps", "catalog", "agent_key"]);
  assert.equal(report(database).minutes, null);

  database.completeMerchantSetup({ shopDomain: STORE, name: "Tienda tres", stellarRecipient: Keypair.random().publicKey(), maxOrderUsdc: 5, maxDayUsdc: 20 });
  assert.ok(importCatalog(database, STORE, csv(0)).ok);
  assert.deepEqual(pending(database), ["catalog", "agent_key"], "a product with no stock cannot be sold");
  database.setNativeStock(STORE, "UNO", 2);
  issueAgentKey(database, { merchantId: STORE, label: "Prueba", days: 1 });

  const done = report(database);
  assert.equal(done.ready, true);
  assert.equal(done.withinTarget, true);
  assert.ok(done.minutes !== null && done.minutes >= 0 && done.minutes < 1);
  assert.equal(report(database, new Date(Date.now() + 2 * 24 * 60 * 60_000)).ready, false, "an expired key does not count");
}));

test("onboarding: a store takes the time to its last step, and one registered before the start was recorded reports none", () => withDatabase((database, path) => {
  database.createNativeMerchant({ id: STORE, name: "Tienda tres" });
  database.completeMerchantSetup({ shopDomain: STORE, name: "Tienda tres", stellarRecipient: Keypair.random().publicKey(), maxOrderUsdc: 5, maxDayUsdc: 20 });
  assert.ok(importCatalog(database, STORE, csv(1)).ok);
  issueAgentKey(database, { merchantId: STORE, label: "Prueba" });
  const raw = new DatabaseSync(path);
  try {
    raw.prepare("UPDATE merchant SET created_at = ? WHERE id = ?").run(new Date(Date.now() - 45 * 60_000).toISOString(), STORE);
    const late = report(database);
    assert.ok(late.minutes !== null && late.minutes >= 45 && late.minutes < 46);
    assert.equal(late.withinTarget, false);
    raw.prepare("UPDATE merchant SET created_at = NULL WHERE id = ?").run(STORE);
    const unknown = report(database);
    assert.deepEqual([unknown.ready, unknown.minutes, unknown.withinTarget], [true, null, null]);
  } finally { raw.close(); }
}));

test("onboarding: the command registers the store once, prints its link and reports what is missing", () => withDatabase((database, path) => {
  const run = (...args: string[]) => spawnSync(process.execPath, ["./node_modules/tsx/dist/cli.mjs", "src/onboard.ts", ...args], {
    cwd: backendDirectory, encoding: "utf8", timeout: 60_000,
    env: { ...process.env, SHOPIFY_STORE_DOMAIN: "", SHOPIFY_CLIENT_ID: "", SHOPIFY_CLIENT_SECRET: "", SHOPIFY_AUTH_MODE: "", SHOPIFY_APPS: "", STELLAR_MERCHANT_ADDRESS: "", SETAREH_PUBNET: "", SETAREH_FX_MODE: "fixed", SETAREH_USDC_PER_CLP: "0.001", SETAREH_DATABASE_PATH: path, SETAREH_BASE_URL: "https://api.example.com" },
  });
  const started = run("start", STORE, "--name", "Tienda tres");
  assert.equal(started.status, 0, started.stderr);
  const output = JSON.parse(started.stdout) as { link: string; startedAt: string };
  assert.match(output.link, /^https:\/\/api\.example\.com\/setup\?token=[\w-]{43}$/);
  assert.ok(output.startedAt);
  assert.ok(!started.stderr.includes(new URL(output.link).searchParams.get("token")!), "the link is never logged");
  assert.notEqual(run("start", STORE, "--name", "Otra").status, 0, "an existing store is not registered again");
  assert.equal(database.getMerchant(STORE)!.name, "Tienda tres");
  const status = run("status", STORE);
  assert.equal(status.status, 2);
  assert.equal((JSON.parse(status.stdout) as { ready: boolean }).ready, false);
}));
