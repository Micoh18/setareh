import dotenv from "dotenv";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { CommerceService } from "./commerce.js";
import { loadConfig } from "./config.js";
import { SetarehDatabase } from "./db.js";
import { assertQuoteOnShopify } from "./operations.js";
import { createStoreRuntime } from "./store-runtime.js";

dotenv.config({ path: resolve(dirname(fileURLToPath(import.meta.url)), "../.env"), quiet: true });

const quoteId = process.argv[2];
if (!quoteId) throw new Error("Usage: npm run reconcile:order -- <quoteId>");

const config = loadConfig();
const database = new SetarehDatabase(config.databasePath);
try {
  // Shopify-only: it adopts the order a draft became in Shopify's admin. A native quote is refused by name.
  assertQuoteOnShopify(database, quoteId, "reconcile:order");
  const { shopify } = createStoreRuntime(database, config.baseUrl);
  if (!shopify) throw new Error("reconcile:order only serves stores on Shopify, and this instance has no Shopify configuration (SHOPIFY_STORE_DOMAIN, SHOPIFY_CLIENT_ID, SHOPIFY_CLIENT_SECRET).");
  const commerce = new CommerceService(config, database, shopify.client);
  process.stdout.write(`${JSON.stringify(await commerce.reconcilePaidDraftOrder(quoteId), null, 2)}\n`);
} finally {
  database.close();
}
