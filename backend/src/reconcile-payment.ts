import dotenv from "dotenv";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { CommerceService } from "./commerce.js";
import { loadConfig } from "./config.js";
import { SetarehDatabase } from "./db.js";
import { reconcilePaymentCommand } from "./payment-reconciliation.js";
import { createStoreRuntime } from "./store-runtime.js";

dotenv.config({ path: resolve(dirname(fileURLToPath(import.meta.url)), "../.env"), quiet: true });

const args = process.argv.slice(2);
const quoteId = args.find((arg) => !arg.startsWith("--") && args[args.indexOf(arg) - 1] !== "--tx");
const txIndex = args.indexOf("--tx");
const operatorTransaction = txIndex >= 0 ? args[txIndex + 1] : undefined;
const apply = args.includes("--apply");
if (!quoteId || (txIndex >= 0 && !/^[0-9a-f]{64}$/i.test(operatorTransaction ?? ""))) {
  throw new Error("Usage: npm run reconcile:payment -- <quoteId> [--tx <transactionHash>] [--apply]");
}

const config = loadConfig();
const database = new SetarehDatabase(config.databasePath);
try {
  // Every store is reached on its own platform: a native store's quote is finished from here like any other.
  const commerce = new CommerceService(config, database, createStoreRuntime(database, config.baseUrl).stores);
  const { report, exitCode } = await reconcilePaymentCommand(commerce, { quoteId, operatorTransaction, apply });
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (exitCode) process.exitCode = exitCode;
} finally {
  database.close();
}
