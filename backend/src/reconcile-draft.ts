import dotenv from "dotenv";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { loadConfig } from "./config.js";
import { SetarehDatabase } from "./db.js";
import { NATIVE_DRAFT_PREFIX } from "./native-store.js";
import { createStoreRuntime } from "./store-runtime.js";

dotenv.config({ path: resolve(dirname(fileURLToPath(import.meta.url)), "../.env"), quiet: true });

const draftOrderId = process.argv[2];
// Shopify-only: it asks Shopify's admin what became of a draft. A native draft is a row in this database.
if (draftOrderId?.startsWith(NATIVE_DRAFT_PREFIX)) {
  throw new Error("reconcile:draft only serves stores on Shopify, and this is the draft of a native store: it lives in Setareh's own database, with nothing outside to compare it with. To read the orders of a native store run: npm run orders -- list <merchantId>. To finish a paid quote run: npm run reconcile:stuck -- --apply --quote <quoteId>");
}
if (!draftOrderId?.startsWith("gid://shopify/DraftOrder/")) {
  throw new Error("Usage: npm run reconcile:draft -- gid://shopify/DraftOrder/<id>");
}

const config = loadConfig();
const database = new SetarehDatabase(config.databasePath);
try {
  const { shopify } = createStoreRuntime(database, config.baseUrl);
  if (!shopify) throw new Error("reconcile:draft only serves stores on Shopify, and this instance has no Shopify configuration (SHOPIFY_STORE_DOMAIN, SHOPIFY_CLIENT_ID, SHOPIFY_CLIENT_SECRET).");
  const draft = await shopify.client.getDraftStatus(draftOrderId);
  process.stdout.write(`${JSON.stringify(draft, null, 2)}\n`);
} finally {
  database.close();
}
