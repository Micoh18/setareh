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
  // It adopts the order a draft became where the store keeps its orders. A native quote is refused by name:
  // its order is written together with its draft, so there is nothing to adopt.
  const quote = assertQuoteOnShopify(database, quoteId, "reconcile:order");
  const runtime = createStoreRuntime(database, config.baseUrl);
  let commerce: CommerceService;
  if (database.getMerchant(quote.merchantId)?.platform === "woocommerce") {
    // A WooCommerce order is the draft itself once paid: the store is asked, with its own stored key, whether it is.
    commerce = new CommerceService(config, database, runtime.stores);
  } else {
    if (!runtime.shopify) throw new Error("reconcile:order only serves stores on Shopify, and this instance has no Shopify configuration (SHOPIFY_STORE_DOMAIN, SHOPIFY_CLIENT_ID, SHOPIFY_CLIENT_SECRET).");
    commerce = new CommerceService(config, database, runtime.shopify.client);
  }
  process.stdout.write(`${JSON.stringify(await commerce.reconcilePaidDraftOrder(quoteId), null, 2)}\n`);
} finally {
  database.close();
}
