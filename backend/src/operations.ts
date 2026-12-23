import type { CommerceService } from "./commerce.js";
import type { QuoteStatus, SetarehDatabase } from "./db.js";
import { errorMessage } from "./log.js";

/** A quote should leave an intermediate status within the facilitator's 60 s settle window plus Shopify's deadline. */
export const STUCK_AFTER_MS = 5 * 60_000;

export type StuckQuote = { quoteId: string; status: QuoteStatus; since: string; ageMinutes: number; action: string };

const STUCK_ACTIONS: Record<string, string> = {
  payment_submitted: "The process was interrupted during settlement. --apply moves it to payment_unknown; then run reconcile:payment.",
  payment_settled: "Paid but no order attempt is in progress. --apply places the order again through the idempotent path.",
  creating_shopify_order: "An order attempt was interrupted. --apply adopts the Shopify order if the draft completed, otherwise retries once.",
};

export function findStuckQuotes(db: SetarehDatabase, now = new Date()): StuckQuote[] {
  const threshold = new Date(now.getTime() - STUCK_AFTER_MS).toISOString();
  return db.listStuckQuotes(threshold).map((row) => ({ ...row, ageMinutes: Math.round((now.getTime() - new Date(row.since).getTime()) / 60_000), action: STUCK_ACTIONS[row.status] ?? "" }));
}

/**
 * `npm run reconcile:stuck`: lists the quotes sitting in an intermediate status and, given a service, moves
 * each one on. The service reaches every store through the platform recorded on it, so a native store's
 * paid quote is finished here exactly like a Shopify one. Without a service it is a dry run.
 */
export async function reconcileStuckQuotes(db: SetarehDatabase, commerce: CommerceService | undefined, options: { quoteId?: string; now?: Date } = {}) {
  const stuck = findStuckQuotes(db, options.now).filter((quote) => !options.quoteId || quote.quoteId === options.quoteId);
  const results: Array<Record<string, unknown>> = [];
  for (const quote of stuck) {
    const entry: Record<string, unknown> = { ...quote, applied: false };
    if (commerce) {
      try {
        if (quote.status === "payment_submitted") { commerce.markInterruptedSettlement(quote.quoteId); entry.next = "run reconcile:payment"; }
        else if (quote.status === "creating_shopify_order") entry.order = await commerce.resumeInterruptedOrder(quote.quoteId);
        else if (quote.status === "payment_settled") entry.order = await commerce.placePaidOrder(quote.quoteId, true);
        entry.applied = true;
      } catch (error) {
        entry.error = errorMessage(error);
      }
      entry.status = db.getQuote(quote.quoteId)?.status;
    }
    results.push(entry);
  }
  return results;
}

/**
 * `reconcile:order` and `reconcile:draft` read a draft in Shopify's admin and adopt the order it became.
 * A native store has no such second place: its draft and its order are one row in this database, written
 * in one transaction. Rather than fail on a missing Shopify client, a native quote is refused by name, with
 * the commands that do serve it.
 */
export function assertQuoteOnShopify(db: SetarehDatabase, quoteId: string, command: string) {
  const quote = db.getQuote(quoteId);
  if (!quote) throw new Error("Quote not found.");
  const merchant = db.getMerchant(quote.merchantId);
  if (merchant?.platform === "native") {
    throw new Error(`${command} only serves stores on Shopify, and quote ${quoteId} belongs to the native store ${merchant.id}. A native order is written together with its draft, so there is nothing to adopt. To finish a paid quote run: npm run reconcile:stuck -- --apply --quote ${quoteId}. To read the store's orders run: npm run orders -- list ${merchant.id}`);
  }
  return quote;
}

function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

function latency(events: Array<{ quoteId: string; to: QuoteStatus; at: string }>, from: QuoteStatus, to: QuoteStatus) {
  const starts = new Map<string, number>();
  const samples: number[] = [];
  for (const event of events) {
    if (event.to === from) starts.set(event.quoteId, new Date(event.at).getTime());
    if (event.to === to && starts.has(event.quoteId)) { samples.push(new Date(event.at).getTime() - starts.get(event.quoteId)!); starts.delete(event.quoteId); }
  }
  samples.sort((a, b) => a - b);
  return { samples: samples.length, p50Ms: percentile(samples, 50), p95Ms: percentile(samples, 95) };
}

/**
 * Quote -> payment -> order metrics derived from quote_event, so they survive restarts and need no extra
 * infrastructure. Counts are transitions (a quote that reaches a status twice counts twice), which is
 * what the operator wants to see when something loops.
 */
export function computeMetrics(db: SetarehDatabase, options: { since?: string; now?: Date } = {}) {
  const now = options.now ?? new Date();
  const events = db.listQuoteEvents(options.since);
  const reached = (status: QuoteStatus) => new Set(events.filter((event) => event.to === status).map((event) => event.quoteId)).size;
  const quotes = reached("quoted");
  const challenged = reached("payment_required");
  const submitted = reached("payment_submitted");
  const settled = reached("payment_settled");
  const created = reached("created");
  const rate = (n: number, d: number) => (d === 0 ? null : Number((n / d).toFixed(3)));
  return {
    window: { since: options.since ?? "beginning", until: now.toISOString() },
    funnel: { quotes, challenged, submitted, settled, created, quoteToSettled: rate(settled, quotes), settledToCreated: rate(created, settled), quoteToCreated: rate(created, quotes) },
    exceptions: { expired: reached("expired"), paymentFailed: reached("payment_failed"), paymentUnknown: reached("payment_unknown"), outOfStock: reached("out_of_stock"), manualReview: reached("manual_review") },
    latency: {
      submittedToSettled: latency(events, "payment_submitted", "payment_settled"),
      settledToCreated: latency(events, "payment_settled", "created"),
      quotedToCreated: latency(events, "quoted", "created"),
    },
    currentStatuses: db.countQuotesByStatus(options.since),
    // D1: settled payments confirmed by both readers, and how payment_unknown quotes were resolved.
    verification: db.countPaymentsByVerification(),
    reconciliation: {
      unknownResolved: events.filter((event) => event.from === "payment_unknown" && (event.to === "payment_settled" || event.to === "payment_failed")).length,
      unknownEscalated: events.filter((event) => event.from === "payment_unknown" && event.to === "manual_review").length,
      settledHeld: events.filter((event) => event.from === "payment_settled" && event.to === "manual_review").length,
    },
    alerts: { stuck: findStuckQuotes(db, now), needsReview: db.listQuotesNeedingReview() },
  };
}
