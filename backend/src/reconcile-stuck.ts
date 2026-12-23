import dotenv from "dotenv";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { CommerceService } from "./commerce.js";
import { loadConfig } from "./config.js";
import { SetarehDatabase } from "./db.js";
import { reconcileStuckQuotes } from "./operations.js";
import { createStoreRuntime } from "./store-runtime.js";

dotenv.config({ path: resolve(dirname(fileURLToPath(import.meta.url)), "../.env"), quiet: true });

// Usage: npm run reconcile:stuck [-- --apply] [-- --quote <quoteId>]
const args = process.argv.slice(2);
const apply = args.includes("--apply");
const only = args[args.indexOf("--quote") + 1];
const filterQuote = args.includes("--quote") ? only : undefined;

const config = loadConfig();
const database = new SetarehDatabase(config.databasePath);
try {
  // Every store is reached on its own platform: a native store's quote is finished from here like any other.
  const commerce = apply ? new CommerceService(config, database, createStoreRuntime(database, config.baseUrl).stores) : undefined;
  const results = await reconcileStuckQuotes(database, commerce, { quoteId: filterQuote });
  process.stdout.write(`${JSON.stringify({ checkedAt: new Date().toISOString(), stuck: results, needsReview: database.listQuotesNeedingReview() }, null, 2)}\n`);
  if (results.some((entry) => entry.error) || (!apply && results.length > 0)) process.exitCode = 2;
} finally {
  database.close();
}
