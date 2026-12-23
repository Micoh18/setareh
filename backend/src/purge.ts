import dotenv from "dotenv";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { loadConfig } from "./config.js";
import { SetarehDatabase } from "./db.js";
import { sweepUnpayableDrafts } from "./native-store.js";

dotenv.config({ path: resolve(dirname(fileURLToPath(import.meta.url)), "../.env"), quiet: true });

// Applies the personal-data retention policy (Docs/operaciones/logs-y-retencion.md).
// Usage: npm run purge [-- --apply] [-- --expired-days 30] [-- --ordered-days 90]
// Dry run by default: lists what would be purged and changes nothing.
// It also removes the open drafts of native stores whose quote can no longer be paid, which the settlement
// worker does on every tick: this is the same sweep for an instance that runs without the worker.
const args = process.argv.slice(2);
const apply = args.includes("--apply");
function days(flag: string, fallback: number) {
  const index = args.indexOf(flag);
  if (index === -1) return fallback;
  const value = Number(args[index + 1]);
  if (!Number.isInteger(value) || value < 1) throw new Error(`${flag} expects a whole number of days.`);
  return value;
}
const expiredAfterDays = days("--expired-days", 30);
const orderedAfterDays = days("--ordered-days", 90);

const config = loadConfig();
const database = new SetarehDatabase(config.databasePath);
try {
  const results = database.purgePersonalData({ expiredAfterDays, orderedAfterDays, apply });
  const drafts = sweepUnpayableDrafts(database, { apply });
  process.stdout.write(`${JSON.stringify({
    checkedAt: new Date().toISOString(),
    policy: { expiredAfterDays, orderedAfterDays, fields: ["quote.email", "quote.shipping_address_json", "payment.facilitator_receipt_json (ordered only)", "native_draft.email", "native_draft.shipping_address_json"] },
    apply,
    candidates: results.length,
    quotes: results,
    // Native drafts of quotes that expired unpaid: removed whole, whatever their age.
    unpayableDrafts: drafts,
  }, null, 2)}\n`);
  if (!apply && (results.length > 0 || drafts.length > 0)) process.exitCode = 2;
} finally {
  database.close();
}
