import type { CommerceService } from "./commerce.js";
import type { PaymentAttemptRecord, QuoteRecord } from "./db.js";
import { lookupTransaction, searchTransfers, usdcUnits, type ExpectedSettlement, type SettlementRpc } from "./stellar-settlement.js";

/** Stellar closes a ledger roughly every five seconds; used only to bound the event search window. */
const LEDGER_SECONDS = 5;
/** Extra ledgers searched before the failed attempt, to absorb clock skew and settlement latency. */
const SEARCH_MARGIN_LEDGERS = 120;

export type ReconciliationVerdict =
  | { verdict: "paid"; transactionHash: string; ledger: number; source: "facilitator_transaction" | "operator_transaction" | "event_search" }
  | { verdict: "unpaid"; reason: "authorization_expired"; expiredAtLedger: number; latestLedger: number }
  | { verdict: "pending"; reason: string; retryAfterLedger?: number; latestLedger: number }
  | { verdict: "ambiguous"; candidates: Array<{ transactionHash: string; ledger: number }> }
  | { verdict: "needs_operator"; reason: string };

export type ReconciliationInput = {
  /** Only the amount is read: the network and asset come in `asset`, from the quote's own network. */
  quote: Pick<QuoteRecord, "totalUsdc"> & Partial<Pick<QuoteRecord, "createdAt">>;
  attempt: PaymentAttemptRecord;
  asset: string;
  payTo: string;
  /** A hash the operator found independently (for example in a block explorer). */
  operatorTransaction?: string;
  /** True when another quote already owns this transaction; one transfer settles one quote. */
  claimedElsewhere: (transactionHash: string) => boolean;
  now?: Date;
};

/**
 * Decides, from the network alone, whether a payment_unknown quote was paid. It never guesses:
 * "unpaid" requires the buyer's signed authorization to have expired with no matching transfer, and
 * more than one matching transfer is reported as ambiguous for an operator to resolve.
 */
export async function reconcileUnknownPayment(server: SettlementRpc, input: ReconciliationInput): Promise<ReconciliationVerdict> {
  const { quote, attempt } = input;
  const amount = usdcUnits(quote.totalUsdc);
  if (attempt.amount !== null && BigInt(attempt.amount) !== amount) return { verdict: "needs_operator", reason: "The signed authorization amount differs from the quote." };
  if (attempt.payTo !== null && attempt.payTo !== input.payTo) return { verdict: "needs_operator", reason: "The signed authorization pays a different account." };
  // A transfer that closed before the quote existed is never this quote's payment (review, P1).
  const quotedAt = new Date(quote.createdAt ?? Number.NaN);
  const expected: ExpectedSettlement = { asset: input.asset, payTo: input.payTo, amount, payer: attempt.payer ?? undefined, ...(Number.isNaN(quotedAt.getTime()) ? {} : { notBefore: quotedAt }) };

  const hash = input.operatorTransaction ?? attempt.facilitatorTransaction ?? undefined;
  if (hash) {
    if (input.claimedElsewhere(hash)) return { verdict: "needs_operator", reason: `Transaction ${hash} already settles another quote.` };
    const lookup = await lookupTransaction(server, hash, expected);
    if (lookup.found) return { verdict: "paid", transactionHash: hash, ledger: lookup.ledger, source: input.operatorTransaction ? "operator_transaction" : "facilitator_transaction" };
    if (lookup.reason === "mismatch") return { verdict: "needs_operator", reason: `Transaction ${hash} does not transfer the quoted amount to the merchant.` };
    if (input.operatorTransaction) return { verdict: "needs_operator", reason: `Transaction ${hash} is ${lookup.reason === "not_found" ? "not visible to the RPC" : "a failed transaction"}.` };
    // A failed or not-yet-visible facilitator transaction does not consume the authorization; keep searching.
  }

  if (!expected.payer) return { verdict: "needs_operator", reason: "The payer could not be read from the signed payload; pass --tx with the transaction hash." };
  const health = await server.getHealth();
  const now = input.now ?? new Date();
  const elapsedLedgers = Math.ceil((now.getTime() - new Date(attempt.createdAt).getTime()) / 1000 / LEDGER_SECONDS);
  const fromLedger = health.latestLedger - elapsedLedgers - SEARCH_MARGIN_LEDGERS;
  if (fromLedger < health.oldestLedger) return { verdict: "needs_operator", reason: `The attempt is older than the RPC event retention (oldest ledger ${health.oldestLedger}); find the transaction and pass --tx.` };
  const expiration = attempt.signatureExpirationLedger;
  const toLedger = expiration === null ? health.latestLedger : Math.min(expiration, health.latestLedger);

  const unclaimed = (await searchTransfers(server, { ...expected, payer: expected.payer }, fromLedger, toLedger))
    .filter((candidate) => !input.claimedElsewhere(candidate.transactionHash));
  // The search window opens a few minutes before the attempt, and events carry no close time. Each candidate
  // goes through the same lookup as a named hash, so a transfer that closed before the quote existed is not
  // taken for its payment (it would only be contradicted later by verification, with the wrong hash recorded).
  const candidates: typeof unclaimed = [];
  for (const candidate of unclaimed) if ((await lookupTransaction(server, candidate.transactionHash, expected)).found) candidates.push(candidate);
  if (candidates.length === 1) return { verdict: "paid", ...candidates[0], source: "event_search" };
  if (candidates.length > 1) return { verdict: "ambiguous", candidates };

  if (expiration !== null && health.latestLedger > expiration) return { verdict: "unpaid", reason: "authorization_expired", expiredAtLedger: expiration, latestLedger: health.latestLedger };
  return expiration === null
    ? { verdict: "pending", reason: "No transfer found and the authorization expiry is unknown; pass --tx once found, or review manually.", latestLedger: health.latestLedger }
    : { verdict: "pending", reason: "No transfer found yet, but the signed authorization can still be submitted.", retryAfterLedger: expiration + 1, latestLedger: health.latestLedger };
}

/**
 * `npm run reconcile:payment`: decides a payment_unknown quote from the network and, with `apply`, acts on
 * it. A paid quote is verified by both readers and its order placed through the service, which reaches the
 * quote's store on whatever platform it is on. The exit code is 2 when the network gave no decision.
 */
export async function reconcilePaymentCommand(commerce: CommerceService, input: { quoteId: string; operatorTransaction?: string; apply: boolean; now?: Date }): Promise<{ report: Record<string, unknown>; exitCode: number }> {
  const { quoteId } = input;
  const db = commerce.db;
  const quote = db.getQuote(quoteId);
  if (!quote) throw new Error("Quote not found.");
  if (quote.status !== "payment_unknown") throw new Error(`Quote is ${quote.status}; reconcile:payment only resolves payment_unknown quotes.`);
  const attempt = db.getLatestPaymentAttempt(quoteId);
  if (!attempt || attempt.outcome !== "unknown") throw new Error("No unknown settlement attempt is recorded for this quote.");

  // Read on the quote's own network (its RPC from the configuration), whatever network the store is on now.
  const expected = commerce.expectedSettlement(quote);
  const verdict = await reconcileUnknownPayment(commerce.chainFor(quote.network).rpc, {
    quote, attempt, asset: expected.asset, payTo: expected.payTo, operatorTransaction: input.operatorTransaction, now: input.now,
    claimedElsewhere: (hash) => { const owner = db.getQuoteIdByTransaction(hash); return owner !== undefined && owner !== quoteId; },
  });
  const report: Record<string, unknown> = { quoteId, network: quote.network, attempt: { reason: attempt.errorReason, recordedAt: attempt.createdAt }, ...verdict, applied: false };

  if (input.apply && (verdict.verdict === "paid" || verdict.verdict === "unpaid")) {
    if (verdict.verdict === "paid") {
      commerce.recordReconciledSettlement(quoteId, verdict.transactionHash);
      // Same rule as the automatic path: the order needs Stellar RPC and Horizon to agree on the hash.
      const verification = await commerce.verifySettlementWithRetries(quoteId);
      report.verification = { verdict: verification.verdict, reason: "reason" in verification ? verification.reason : undefined };
      if (verification.verdict !== "verified") throw new Error(`The transaction was found by the RPC but not confirmed by both readers (${verification.verdict}); the quote is ${db.getQuote(quoteId)?.status}.`);
      report.order = await commerce.placePaidOrder(quoteId, true);
    } else {
      commerce.markReconciledUnpaid(quoteId);
    }
    report.applied = true;
  }
  report.status = db.getQuote(quoteId)?.status;
  return { report, exitCode: verdict.verdict !== "paid" && verdict.verdict !== "unpaid" ? 2 : 0 };
}
