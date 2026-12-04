import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { CommerceService } from "./commerce.js";
import type { SetarehConfig } from "./config.js";
import { SetarehDatabase } from "./db.js";

/** `npm run merchant -- rename`: the display name agents see, for owner-configured and environment stores alike. */

const backendDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ENV_SHOP = "tienda-piloto.myshopify.com";
const OWNER_SHOP = "segunda-tienda.myshopify.com";

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "setareh-merchant-cli-"));
  const databasePath = join(directory, "setareh.db");
  const recipient = Keypair.random().publicKey();
  const config: SetarehConfig = { databasePath, merchantName: "Tienda piloto", stellarNetwork: "stellar:testnet", stellarAsset: "USDC", stellarMerchantAddress: recipient, facilitatorUrl: "http://127.0.0.1:9", maxQuoteUsdc: 30, quoteTtlMinutes: 10, usdcPerClp: 0.001 };
  const variant = { id: "gid://shopify/ProductVariant/1", title: "Default Title", sku: null, price: "5000", inventoryQuantity: 5, inventoryPolicy: "DENY", availableForSale: true, product: { id: "gid://shopify/Product/1", title: "Producto", handle: "producto", status: "ACTIVE" } };
  const client = (domain: string) => ({ domain, searchVariants: async () => [variant], getVariant: async () => variant });
  /** One process start: the environment store is upserted from config, as the server does on boot. */
  const boot = () => {
    const db = new SetarehDatabase(databasePath);
    return { db, service: new CommerceService(config, db, { environmentStore: client(ENV_SHOP) as any, clientFor: (merchant) => client(merchant.shopDomain) as any }) };
  };
  const first = boot();
  first.db.registerInstalledMerchant(OWNER_SHOP);
  first.db.completeMerchantSetup({ shopDomain: OWNER_SHOP, name: "segunda-tienda", stellarRecipient: Keypair.random().publicKey(), maxOrderUsdc: 40, maxDayUsdc: 120 });
  first.db.close();
  const cli = (...args: string[]) => spawnSync(process.execPath, ["./node_modules/tsx/dist/cli.mjs", "src/merchant.ts", ...args], {
    cwd: backendDirectory, encoding: "utf8", timeout: 120_000,
    env: { ...process.env, SETAREH_DATABASE_PATH: databasePath, STELLAR_MERCHANT_ADDRESS: recipient, SETAREH_USDC_PER_CLP: "0.001" },
  });
  return { boot, cli, close: () => rmSync(directory, { recursive: true, force: true }) };
}

const output = (result: ReturnType<typeof spawnSync>) => JSON.parse(String(result.stdout)) as Record<string, unknown>;

test("rename changes the name agents see in the catalog, for a store configured by its owner", async () => {
  const run = fixture();
  try {
    const result = run.cli("rename", "segunda-tienda", "--name", "Abrigarte");
    assert.equal(result.status, 0, result.stderr);
    const body = output(result);
    assert.equal(body.previousName, "segunda-tienda");
    assert.equal(body.name, "Abrigarte");
    assert.match(String(body.note), /store owner/);
    assert.match(String(result.stderr) + String(result.stdout), /merchant\.display_name_changed/);

    const { db, service } = run.boot();
    try {
      assert.equal((await service.searchCatalog("segunda-tienda", "", 5)).storeName, "Abrigarte");
      assert.equal(db.getMerchant("segunda-tienda")?.stellarRecipient.length, 56, "the payout address is untouched");
    } finally { db.close(); }
  } finally { run.close(); }
});

test("rename of the environment store survives a restart and says that it overrides SETAREH_MERCHANT_NAME", async () => {
  const run = fixture();
  try {
    const result = run.cli("rename", "tienda-piloto", "--name", "Art.esmako");
    assert.equal(result.status, 0, result.stderr);
    assert.match(String(output(result).note), /SETAREH_MERCHANT_NAME/);

    // The next boot upserts the environment store with config.merchantName = "Tienda piloto" again.
    const { db, service } = run.boot();
    try {
      assert.equal(db.getMerchant("tienda-piloto")?.name, "Art.esmako");
      assert.equal(db.getMerchant("tienda-piloto")?.nameSetByOperator, true);
      assert.equal((await service.searchCatalog("tienda-piloto", "", 5)).storeName, "Art.esmako");
    } finally { db.close(); }
  } finally { run.close(); }
});

test("rename rejects an empty or unreasonable name and an unknown store, changing nothing", () => {
  const run = fixture();
  try {
    for (const name of ["", "   ", "x", "a".repeat(81), "<b>Tienda</b>"]) {
      const result = run.cli("rename", "segunda-tienda", "--name", name);
      assert.notEqual(result.status, 0, `accepted ${JSON.stringify(name)}`);
      assert.match(String(result.stderr), /Invalid name/);
    }
    assert.notEqual(run.cli("rename", "segunda-tienda").status, 0, "a missing --name is a usage error");

    const unknown = run.cli("rename", "no-existe", "--name", "Otra");
    const limits = run.cli("limits", "no-existe", "--order", "1", "--day", "2");
    const notRegistered = /Merchant no-existe is not registered\. Run: npm run merchant -- list/;
    assert.notEqual(unknown.status, 0);
    assert.match(String(unknown.stderr), notRegistered);
    assert.match(String(limits.stderr), notRegistered, "same error as the other commands");

    const { db } = run.boot();
    try { assert.equal(db.getMerchant("segunda-tienda")?.name, "segunda-tienda"); } finally { db.close(); }
  } finally { run.close(); }
});
