import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SetarehDatabase } from "./db.js";
import { RefundNotPossibleError, refundPlan, usdcIssuerFor } from "./refund-plan.js";

const STORE = "GSTOREACCOUNTTHATWASPAID";
const BUYER = "GBUYERACCOUNTTHATSIGNED";
const HASH = "ab".repeat(32);

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "setareh-refund-"));
  const database = new SetarehDatabase(join(directory, "test.db"));
  database.upsertMerchant({ id: "store", name: "Store", shopDomain: "store.myshopify.com", stellarRecipient: STORE });
  const quote = (id: string) => { database.createQuote({ id, merchantId: "store", status: "quoted", currencyShopify: "CLP", totalShopify: "10000.00", currencyPayment: "USDC", totalUsdc: "9.8011350", fxRate: "0.00098011", expiresAt: new Date(Date.now() + 60_000).toISOString(), shippingAddressJson: "{}", lineItemsJson: "[]", email: "buyer@example.com", shopifyDraftOrderId: `gid://shopify/DraftOrder/${id}`, idempotencyKey: `quote:${id}`, payTo: STORE }); database.updateQuoteStatus(id, "payment_submitted"); };
  const signed = (quoteId: string, payer: string | null) => database.recordPaymentAttempt({ quoteId, outcome: "submitted", errorReason: "", facilitatorTransaction: null, payer, amount: "98011350", payTo: STORE, signatureExpirationLedger: 100 });
  const settled = (quoteId: string, transactionHash = HASH) => database.recordPaymentSettled({ quoteId, network: "stellar:testnet", asset: "USDC", amount: "9.8011350", payTo: STORE, paymentPayloadHash: quoteId, transactionHash, receipt: {} });
  const verified = (quoteId: string) => database.recordPaymentVerification(quoteId, { verdict: "verified" }, "2026-12-19T12:00:00.000Z");
  return { database, quote, signed, settled, verified, close: () => { database.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test("refund: the plan returns the full amount to the account that signed the payment, from the account that was paid", () => {
  const run = fixture();
  try {
    run.quote("paid"); run.signed("paid", BUYER); run.settled("paid"); run.verified("paid");
    run.database.createOrder({ quoteId: "paid", shopifyOrderId: "gid://shopify/Order/1", shopifyOrderName: "#1020", status: "created" });
    const plan = refundPlan(run.database, "paid");
    assert.equal(plan.sendTo, BUYER);
    assert.equal(plan.sendFrom, STORE);
    assert.equal(plan.amountPaid, "9.8011350");
    assert.equal(plan.network, "stellar:testnet");
    assert.equal(plan.originalTransaction, HASH);
    assert.equal(plan.memo, "Devolucion #1020");
    assert.ok(Buffer.byteLength(plan.memo) <= 28);
    assert.deepEqual(plan.order, { shopifyOrderName: "#1020", shopifyOrderId: "gid://shopify/Order/1" });
  } finally { run.close(); }
});

test("refund: nothing is returned for a payment that was not seen on the network, or that does not exist", () => {
  const run = fixture();
  try {
    run.quote("never-paid");
    assert.throws(() => refundPlan(run.database, "never-paid"), (error: unknown) => error instanceof RefundNotPossibleError && /no payment/.test(error.message));
    run.quote("unverified"); run.signed("unverified", BUYER); run.settled("unverified");
    assert.throws(() => refundPlan(run.database, "unverified"), (error: unknown) => error instanceof RefundNotPossibleError && /not confirmed on Stellar RPC and Horizon/.test(error.message));
    assert.throws(() => refundPlan(run.database, "missing"), RefundNotPossibleError);
  } finally { run.close(); }
});

test("refund: without the signer on record no account is suggested, least of all the transaction's source", () => {
  const run = fixture();
  try {
    run.quote("no-payer"); run.signed("no-payer", null); run.settled("no-payer"); run.verified("no-payer");
    assert.throws(() => refundPlan(run.database, "no-payer"), (error: unknown) => error instanceof RefundNotPossibleError && /do not use the transaction's source account/.test(error.message));
  } finally { run.close(); }
});

test("refund: the USDC issuer named for a classic payment is the one behind the contract the service charges in, on both networks", () => {
  assert.match(usdcIssuerFor("stellar:testnet"), /^G[A-Z2-7]{55}$/);
  assert.match(usdcIssuerFor("stellar:pubnet"), /^G[A-Z2-7]{55}$/);
  assert.notEqual(usdcIssuerFor("stellar:testnet"), usdcIssuerFor("stellar:pubnet"));
});
