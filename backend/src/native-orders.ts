import type { MerchantRecord, SetarehDatabase } from "./db.js";
import { createNativeDirectory, nativeOrderNumber, type NativeOrder } from "./native-store.js";

/**
 * A native store's orders as the store must read them to prepare and ship them. A store on Shopify reads its
 * own admin; a native store has none, so its operator reads them here, on its behalf (`npm run orders`).
 *
 * What this returns carries the buyer's name, address and email. It is for the terminal of whoever acts for
 * the store and goes nowhere else: nothing in this file logs.
 */

export type NativeOrderSummary = {
  order: string;
  /** When the payment was verified and the order created. */
  date: string;
  /** Paid with testnet USDC, which has no value: it must not be shipped. */
  test: boolean;
  items: Array<{ sku: string; title: string; quantity: number; unitPriceClp: number }>;
  shipping: { title: string; priceClp: number } | null;
  totalClp: number;
  /** What the buyer paid, as fixed by the quote; null if the quote can no longer be read. */
  amountUsdc: string | null;
  network: string | null;
  transactionHash: string | null;
  quoteId: string;
  /** Null once the retention policy purged the buyer's data from the order (`personalDataPurgedAt` says when). */
  shipTo: { name: string; address1: string; address2: string | null; city: string; province: string | null; zip: string; country: string; phone: string | null } | null;
  personalDataPurgedAt: string | null;
};

export type NativeOrderDetail = NativeOrderSummary & { email: string | null; note: string };

function summarize(db: SetarehDatabase, order: NativeOrder): NativeOrderSummary {
  const quote = db.getQuote(order.quoteId);
  const payment = db.getPayment(order.quoteId);
  const address = order.shippingAddress;
  // The payment row is what the network verified; the evidence on the order is the same hash, kept with the order.
  const hash = typeof payment?.stellar_transaction_hash === "string" && payment.stellar_transaction_hash ? payment.stellar_transaction_hash : order.paymentEvidence?.transactionHash ?? null;
  return {
    order: order.name, date: order.completedAt, test: order.test,
    items: order.items.map((item) => ({ sku: item.sku, title: item.title, quantity: item.quantity, unitPriceClp: item.unitPriceClp })),
    shipping: order.shippingLine ? { title: order.shippingLine.title, priceClp: order.shippingLine.price } : null,
    totalClp: Number(order.totalPrice), amountUsdc: quote?.totalUsdc ?? null, network: quote?.network ?? order.paymentEvidence?.network ?? null, transactionHash: hash, quoteId: order.quoteId,
    shipTo: address ? { name: `${address.firstName} ${address.lastName}`.trim(), address1: address.address1, address2: address.address2 ?? null, city: address.city, province: address.province ?? null, zip: address.zip, country: address.country, phone: address.phone ?? null } : null,
    personalDataPurgedAt: order.personalDataPurgedAt,
  };
}

/** Refuses a store on another platform by name: its orders are not here. */
function nativeStoreOf(db: SetarehDatabase, merchant: MerchantRecord) {
  if (merchant.platform !== "native") throw new Error(`Store ${merchant.id} keeps its orders on ${merchant.platform}: read them in its own admin. This command only serves native stores.`);
  return createNativeDirectory(db).clientFor(merchant);
}

/** A `--since` value as an instant: a date ("2026-12-01", from 00:00 UTC) or a full ISO timestamp. */
export function parseSince(value: string): Date {
  const date = /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:\d{2})?)?$/.test(value) ? new Date(value) : new Date(Number.NaN);
  if (Number.isNaN(date.getTime())) throw new Error(`--since expects a date such as 2026-12-01 or a full ISO timestamp, not "${value}".`);
  return date;
}

export function listNativeOrders(db: SetarehDatabase, merchant: MerchantRecord, since?: Date): NativeOrderSummary[] {
  return nativeStoreOf(db, merchant).listOrders(since).map((order) => summarize(db, order));
}

export function showNativeOrder(db: SetarehDatabase, merchant: MerchantRecord, orderName: string): NativeOrderDetail {
  const store = nativeStoreOf(db, merchant);
  if (nativeOrderNumber(orderName) === undefined) throw new Error(`"${orderName}" is not an order name of a native store: they look like #S1001.`);
  const order = store.getOrderByName(orderName);
  if (!order) throw new Error(`Store ${merchant.id} has no order ${orderName}. Run: npm run orders -- list ${merchant.id}`);
  return { ...summarize(db, order), email: order.personalDataPurgedAt ? null : order.email, note: order.note };
}
