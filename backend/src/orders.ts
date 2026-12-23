import dotenv from "dotenv";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { loadConfig } from "./config.js";
import { SetarehDatabase } from "./db.js";
import { log } from "./log.js";
import { listNativeOrders, parseSince, showNativeOrder } from "./native-orders.js";

dotenv.config({ path: resolve(dirname(fileURLToPath(import.meta.url)), "../.env"), quiet: true });

/**
 * Operator command to read the orders of a native store, on the store's behalf: it is how the store learns
 * what to prepare and where to send it.
 *   npm run orders -- list <merchantId> [--since <date>]     every order, oldest first; a date is read as 00:00 UTC
 *   npm run orders -- show <merchantId> <orderName>          one order ("#S1001"; quote the # or leave it out), with the buyer's email
 * An order marked `test` was paid with testnet USDC, which has no value: it must not be shipped.
 *
 * The output carries the buyer's name and address. It is written to this terminal only; what is logged is
 * that orders were read, of which store and how many, never anything about a buyer. A store on Shopify is
 * refused: its orders are in its own admin.
 */
const USAGE = "Usage: npm run orders -- list <merchantId> [--since <date>] | show <merchantId> <orderName>";

const [command, ...rest] = process.argv.slice(2);
const positional = rest.filter((value, index) => !value.startsWith("--") && !rest[index - 1]?.startsWith("--"));
const option = (name: string) => { const index = rest.indexOf(`--${name}`); return index >= 0 ? rest[index + 1] : undefined; };
const print = (value: unknown) => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);

const config = loadConfig();
const database = new SetarehDatabase(config.databasePath);
try {
  const [merchantId, orderName] = positional;
  if ((command !== "list" && command !== "show") || !merchantId) throw new Error(USAGE);
  const merchant = database.getMerchant(merchantId);
  if (!merchant) throw new Error(`Merchant ${merchantId} is not registered. Run: npm run merchant -- list`);
  if (command === "list") {
    const sinceText = option("since");
    if (rest.includes("--since") && (sinceText === undefined || sinceText.startsWith("--"))) throw new Error(USAGE);
    const since = sinceText === undefined ? undefined : parseSince(sinceText);
    const orders = listNativeOrders(database, merchant, since);
    log("info", "orders.read", { merchantId: merchant.id, action: "list", amount: orders.length });
    print({ merchant: merchant.id, name: merchant.name, since: since?.toISOString() ?? null, count: orders.length, orders });
  } else {
    if (!orderName) throw new Error(USAGE);
    const order = showNativeOrder(database, merchant, orderName);
    log("info", "orders.read", { merchantId: merchant.id, action: "show", amount: 1 });
    print({ merchant: merchant.id, name: merchant.name, ...order });
  }
} finally {
  database.close();
}
