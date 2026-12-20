import dotenv from "dotenv";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { Asset } from "@stellar/stellar-sdk";
import { loadConfig } from "./config.js";
import { SetarehDatabase } from "./db.js";
import { isStellarNetwork, passphraseFor, usdcAddressFor, type StellarNetwork } from "./networks.js";

/**
 * What a store owner needs to return a payment by hand: which account to pay, how much, in which asset and
 * on which network. Read-only. Setareh holds no keys and sends nothing: the owner sends the refund from
 * the account that was paid, and the hash of that transfer is kept by the operator.
 *
 * The account to pay is the one that signed the payment authorization. It is never the source account of
 * the settlement transaction: that one is the facilitator's, which only submits and pays the fee.
 */

/** Circle's USDC issuer on each network, for a classic payment; checked in tests against the contract the service charges in. */
const USDC_ISSUER: Record<StellarNetwork, string> = {
  "stellar:pubnet": "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
  "stellar:testnet": "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
};

export function usdcIssuerFor(network: StellarNetwork) {
  const issuer = USDC_ISSUER[network];
  if (new Asset("USDC", issuer).contractId(passphraseFor(network)) !== usdcAddressFor(network)) throw new Error(`The USDC issuer known for ${network} does not match the contract payments are charged in.`);
  return issuer;
}

export class RefundNotPossibleError extends Error {}

export interface RefundPlan {
  quoteId: string;
  order: { shopifyOrderName: string; shopifyOrderId: string } | null;
  network: StellarNetwork;
  asset: { code: "USDC"; issuer: string; contract: string };
  /** Full amount that was paid, in USDC. A partial refund is the owner's decision and is never more than this. */
  amountPaid: string;
  /** The store's account that received the payment, and that should send the refund. */
  sendFrom: string;
  /** The buyer's account: the one that signed the payment. */
  sendTo: string;
  /** Text memo for the refund, at most 28 bytes. */
  memo: string;
  originalTransaction: string;
  verifiedAt: string;
}

export function refundPlan(db: SetarehDatabase, quoteId: string): RefundPlan {
  const quote = db.getQuote(quoteId);
  if (!quote) throw new RefundNotPossibleError(`No quote ${quoteId}.`);
  const payment = db.getPayment(quoteId);
  if (!payment) throw new RefundNotPossibleError(`Quote ${quoteId} (${quote.status}) has no payment: there is nothing to return.`);
  const hash = typeof payment.stellar_transaction_hash === "string" ? payment.stellar_transaction_hash : "";
  if (!payment.verified_at || !hash) throw new RefundNotPossibleError(`The payment of quote ${quoteId} was not confirmed on Stellar RPC and Horizon. Resolve it first (reconcile:payment): money that was never seen arriving is not returned.`);
  const network = payment.network;
  if (!isStellarNetwork(network)) throw new RefundNotPossibleError(`Unknown network ${String(network)}.`);
  if (payment.asset !== "USDC") throw new RefundNotPossibleError(`Unexpected asset ${String(payment.asset)}.`);
  const sendFrom = String(payment.pay_to);
  const sendTo = db.getSignedPayer(quoteId);
  if (!sendTo) throw new RefundNotPossibleError(`The account that signed the payment of quote ${quoteId} is not on record. Read the transfer in the transaction ${hash} on Horizon; do not use the transaction's source account, which is the facilitator's.`);
  if (sendTo === sendFrom) throw new RefundNotPossibleError(`The payer and the store account are the same (${sendTo}): nothing to return.`);
  const order = db.getOrderByQuote(quoteId);
  const memo = `Devolucion ${order?.shopifyOrderName ?? quoteId.slice(0, 8)}`.slice(0, 28);
  return {
    quoteId,
    order: order ? { shopifyOrderName: order.shopifyOrderName, shopifyOrderId: order.shopifyOrderId } : null,
    network,
    asset: { code: "USDC", issuer: usdcIssuerFor(network), contract: usdcAddressFor(network) },
    amountPaid: String(payment.amount),
    sendFrom,
    sendTo,
    memo,
    originalTransaction: hash,
    verifiedAt: String(payment.verified_at),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  dotenv.config({ path: resolve(dirname(fileURLToPath(import.meta.url)), "../.env"), quiet: true });
  const quoteId = process.argv[2];
  if (!quoteId) throw new Error("Usage: npm run refund-plan -- <quoteId>");
  const database = new SetarehDatabase(loadConfig().databasePath);
  try {
    process.stdout.write(`${JSON.stringify(refundPlan(database, quoteId), null, 2)}\n`);
  } catch (error) {
    if (!(error instanceof RefundNotPossibleError)) throw error;
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  } finally {
    database.close();
  }
}
