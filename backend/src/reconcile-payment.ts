import dotenv from "dotenv";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { CommerceService } from "./commerce.js";
import { loadConfig } from "./config.js";
import { SetarehDatabase } from "./db.js";
import { reconcileUnknownPayment } from "./payment-reconciliation.js";
import { createShopifyRuntime } from "./shopify-oauth.js";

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
  const quote = database.getQuote(quoteId);
  if (!quote) throw new Error("Quote not found.");
  if (quote.status !== "payment_unknown") throw new Error(`Quote is ${quote.status}; reconcile:payment only resolves payment_unknown quotes.`);
  const attempt = database.getLatestPaymentAttempt(quoteId);
  if (!attempt || attempt.outcome !== "unknown") throw new Error("No unknown settlement attempt is recorded for this quote.");

  // Read on the quote's own network (its RPC from the configuration), whatever network the store is on now.
  const commerce = new CommerceService(config, database, createShopifyRuntime(database, config.baseUrl).directory);
  const expected = commerce.expectedSettlement(quote);
  const verdict = await reconcileUnknownPayment(commerce.chainFor(quote.network).rpc, {
    quote, attempt, asset: expected.asset, payTo: expected.payTo, operatorTransaction,
    claimedElsewhere: (hash) => { const owner = database.getQuoteIdByTransaction(hash); return owner !== undefined && owner !== quoteId; },
  });
  const report: Record<string, unknown> = { quoteId, network: quote.network, attempt: { reason: attempt.errorReason, recordedAt: attempt.createdAt }, ...verdict, applied: false };

  if (apply && (verdict.verdict === "paid" || verdict.verdict === "unpaid")) {
    if (verdict.verdict === "paid") {
      commerce.recordReconciledSettlement(quoteId, verdict.transactionHash);
      // Same rule as the automatic path: the order needs Stellar RPC and Horizon to agree on the hash.
      const verification = await commerce.verifySettlementWithRetries(quoteId);
      report.verification = { verdict: verification.verdict, reason: "reason" in verification ? verification.reason : undefined };
      if (verification.verdict !== "verified") throw new Error(`The transaction was found by the RPC but not confirmed by both readers (${verification.verdict}); the quote is ${database.getQuote(quoteId)?.status}.`);
      report.order = await commerce.placePaidOrder(quoteId, true);
    } else {
      commerce.markReconciledUnpaid(quoteId);
    }
    report.applied = true;
  }
  report.status = database.getQuote(quoteId)?.status;
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (verdict.verdict !== "paid" && verdict.verdict !== "unpaid") process.exitCode = 2;
} finally {
  database.close();
}
