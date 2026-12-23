import { randomUUID } from "node:crypto";
import type { MerchantRecord, NativeDraftItem, NativeDraftRecord, NativeVariantRecord, SetarehDatabase } from "./db.js";
import { log } from "./log.js";
import { quoteNote, quoteTags } from "./shopify.js";
import type { PaymentEvidence, StoreAddress, StoreDraft, StoreLineItem, StoreOrderRef, StorePlatform, StoreVariant } from "./store-platform.js";

/**
 * A store whose catalog, stock and orders live in Setareh's own database, with no outside platform.
 * It answers the same interface as Shopify, so quoting, payment and verification do not know the difference.
 * One instance serves one store: every read and write carries that store's id, and an id that belongs to
 * another store is simply not found.
 */

export const NATIVE_DRAFT_PREFIX = "gid://setareh/Draft/";
export const NATIVE_ORDER_PREFIX = "gid://setareh/Order/";
/** Catalog prices are whole Chilean pesos, tax included (commerce.ts reads every store's prices as CLP). */
const NATIVE_CURRENCY = "CLP";
/** Order names start at #S1001, as a new Shopify store's do at #1001. */
const FIRST_ORDER_NUMBER = 1001;

/** The variant title of a product with a single variant, as Shopify names it; it is left out of an order's item titles. */
export const DEFAULT_VARIANT_TITLE = "Default Title";

const draftName = (number: number) => `#B${number}`;
const orderName = (number: number) => `#S${number}`;

/** The number in an order name as a person types it: "#S1001", "S1001" or "s1001". */
export function nativeOrderNumber(name: string): number | undefined {
  const match = /^#?S(\d{1,15})$/i.exec(name.trim());
  return match ? Number(match[1]) : undefined;
}

/** A paid order could not be completed because a variant that refuses overselling ran out. Nothing was changed. */
export class NativeStockError extends Error {
  constructor(readonly sku: string, readonly requested: number, readonly available: number) {
    super(`Not enough stock of ${sku}: ${requested} requested, ${available} available.`);
    this.name = "NativeStockError";
  }
}

/** What the store owner needs to prepare an order; never logged, since it carries the buyer's email and address. */
export type NativeOrder = {
  id: string; name: string; quoteId: string;
  /** Paid with testnet USDC, which has no value: it must not be shipped. `note` and `tags` say the same in words. */
  test: boolean;
  note: string; tags: string[]; items: NativeDraftItem[]; shippingLine: { title: string; price: number } | null; totalPrice: string; currencyCode: string;
  /** Empty, and the address null, once the retention policy purged them (`personalDataPurgedAt` says when). */
  email: string; shippingAddress: StoreAddress | null; personalDataPurgedAt: string | null;
  paymentEvidence: PaymentEvidence | null; completedAt: string;
};

function toStoreVariant(variant: NativeVariantRecord): StoreVariant {
  return {
    id: variant.id, title: variant.title, sku: variant.sku, price: String(variant.priceClp), inventoryQuantity: variant.stock, inventoryPolicy: variant.policy,
    // Shopify's meaning: something can be sold right now, from stock or because the store accepts selling without it.
    availableForSale: variant.stock === null || variant.stock > 0 || variant.policy === "CONTINUE",
    product: { id: variant.productId, title: variant.productTitle, handle: variant.productHandle, status: variant.status.toUpperCase(), featuredMedia: variant.imageUrl ? { preview: { image: { url: variant.imageUrl } } } : null },
  };
}

function toOrder(draft: NativeDraftRecord & { order: NonNullable<NativeDraftRecord["order"]> }): NativeOrder {
  const purgedAt = draft.personalDataPurgedAt ?? null;
  return {
    id: draft.order.id, name: orderName(draft.order.number), quoteId: draft.quoteId, test: draft.test, note: draft.note, tags: quoteTags(draft.quoteId, draft.test), items: draft.items,
    shippingLine: draft.shippingTitle === null ? null : { title: draft.shippingTitle, price: draft.shippingClp }, totalPrice: String(draft.totalClp), currencyCode: NATIVE_CURRENCY,
    email: draft.email, shippingAddress: purgedAt ? null : JSON.parse(draft.shippingAddressJson) as StoreAddress, personalDataPurgedAt: purgedAt,
    paymentEvidence: draft.order.paymentEvidenceJson ? JSON.parse(draft.order.paymentEvidenceJson) as PaymentEvidence : null, completedAt: draft.order.completedAt,
  };
}

const isOrder = (draft: NativeDraftRecord | undefined): draft is NativeDraftRecord & { order: NonNullable<NativeDraftRecord["order"]> } => Boolean(draft?.order);

function toStoreDraft(draft: NativeDraftRecord): StoreDraft {
  return { id: draft.id, name: draftName(draft.number), invoiceUrl: null, status: draft.status === "completed" ? "COMPLETED" : "OPEN", totalPrice: String(draft.totalClp), currencyCode: NATIVE_CURRENCY };
}

export class NativeStore implements StorePlatform {
  readonly kind = "native" as const;

  constructor(private readonly db: SetarehDatabase, private readonly merchantId: string) {}

  /** Every word of the query must appear in the product title, the variant title or the SKU; an empty query lists the catalog. */
  async searchVariants(query: string, limit: number): Promise<StoreVariant[]> {
    const terms = query.toLocaleLowerCase().split(/\s+/).filter(Boolean);
    return this.db.listNativeVariants(this.merchantId)
      .filter((variant) => variant.status === "active")
      .filter((variant) => { const text = `${variant.productTitle}\n${variant.title}\n${variant.sku}`.toLocaleLowerCase(); return terms.every((term) => text.includes(term)); })
      .slice(0, Math.max(0, Math.floor(limit)))
      .map(toStoreVariant);
  }

  /**
   * A variant that is not active is answered as not found: `availability` would otherwise offer a hidden
   * variant that accepts overselling as made to order.
   */
  async getVariant(id: string): Promise<StoreVariant | null> {
    const variant = this.db.getNativeVariant(this.merchantId, id);
    return variant && variant.status === "active" ? toStoreVariant(variant) : null;
  }

  async createDraftOrder(input: { items: StoreLineItem[]; email: string; shippingAddress: StoreAddress; quoteId: string; shippingLine?: { title: string; price: number }; test?: boolean }): Promise<StoreDraft> {
    if (input.items.length === 0) throw new Error("A draft needs at least one item.");
    const shippingClp = input.shippingLine?.price ?? 0;
    if (!Number.isSafeInteger(shippingClp) || shippingClp < 0) throw new Error("The shipping price of a native store must be a whole amount of Chilean pesos.");
    // The prices are read and the draft written in one transaction: an import running at the same time cannot land between them.
    const draft = this.db.transaction(() => {
      const items = input.items.map((item): NativeDraftItem => {
        if (!Number.isSafeInteger(item.quantity) || item.quantity < 1) throw new Error(`Invalid quantity for variant ${item.variantId}.`);
        const variant = this.db.getNativeVariant(this.merchantId, item.variantId);
        if (!variant || variant.status !== "active") throw new Error(`Variant ${item.variantId} is not in this store's catalog.`);
        const title = variant.title === DEFAULT_VARIANT_TITLE ? variant.productTitle : `${variant.productTitle} · ${variant.title}`;
        // The price of this moment stays with the draft: the quote's USDC amount was computed from this total.
        return { variantId: variant.id, sku: variant.sku, title, quantity: item.quantity, unitPriceClp: variant.priceClp };
      });
      const totalClp = items.reduce((sum, item) => sum + item.unitPriceClp * item.quantity, 0) + shippingClp;
      return this.db.insertNativeDraft({
        id: `${NATIVE_DRAFT_PREFIX}${randomUUID()}`, merchantId: this.merchantId, number: this.db.nextNativeNumber(this.merchantId, "draft", 1), quoteId: input.quoteId,
        // A testnet purchase becomes an order that looks paid: the flag and the note say it must not ship.
        test: input.test === true, note: quoteNote(input.quoteId, input.test === true),
        email: input.email, shippingAddressJson: JSON.stringify(input.shippingAddress), shippingTitle: input.shippingLine?.title ?? null, shippingClp, totalClp, items,
      });
    });
    log("info", "native.draft_created", { merchantId: this.merchantId, quoteId: input.quoteId });
    return toStoreDraft(draft);
  }

  async deleteDraftOrder(id: string): Promise<void> {
    this.db.transaction(() => {
      const draft = this.db.getNativeDraft(this.merchantId, id);
      if (!draft) throw new Error("Draft not found in this store.");
      if (draft.order) throw new Error("This draft was completed into an order and cannot be deleted.");
      this.db.deleteNativeDraft(this.merchantId, id);
    });
  }

  async getDraftOrder(id: string): Promise<(StoreDraft & { order: StoreOrderRef | null }) | null> {
    const draft = this.db.getNativeDraft(this.merchantId, id);
    return draft ? { ...toStoreDraft(draft), order: draft.order ? { id: draft.order.id, name: orderName(draft.order.number) } : null } : null;
  }

  /**
   * One transaction: every item leaves stock and the draft becomes an order, or nothing changes at all
   * (the order number included, so a refused attempt leaves no gap). Completing a completed draft answers
   * the order it already became, without touching stock again: a retry after a lost response is safe.
   */
  async completeDraftOrder(id: string): Promise<StoreOrderRef> {
    const result = this.db.transaction(() => {
      const draft = this.db.getNativeDraft(this.merchantId, id);
      if (!draft) throw new Error("Draft not found in this store.");
      if (draft.order) return { order: { id: draft.order.id, name: orderName(draft.order.number) }, quoteId: draft.quoteId, created: false };
      for (const item of draft.items) {
        // Read again for every line: two lines of the same variant must not both count the same units.
        const variant = this.db.getNativeVariant(this.merchantId, item.variantId);
        if (!variant) throw new Error(`Variant ${item.variantId} is no longer in this store's catalog.`);
        if (variant.stock === null) continue;
        if (variant.policy === "DENY" && variant.stock < item.quantity) throw new NativeStockError(variant.sku, item.quantity, variant.stock);
        this.db.takeNativeStock(this.merchantId, variant.id, item.quantity);
      }
      const order = { id: `${NATIVE_ORDER_PREFIX}${randomUUID()}`, number: this.db.nextNativeNumber(this.merchantId, "order", FIRST_ORDER_NUMBER) };
      if (!this.db.completeNativeDraft(this.merchantId, id, order)) throw new Error("The draft changed while it was being completed.");
      return { order: { id: order.id, name: orderName(order.number) }, quoteId: draft.quoteId, created: true };
    });
    if (result.created) log("info", "native.order_created", { merchantId: this.merchantId, quoteId: result.quoteId, orderId: result.order.id });
    return result.order;
  }

  async attachPaymentEvidence(orderId: string, evidence: PaymentEvidence): Promise<void> {
    const value = JSON.stringify({ quoteId: evidence.quoteId, network: evidence.network, asset: evidence.asset, transactionHash: evidence.transactionHash ?? null });
    if (!this.db.setNativeOrderEvidence(this.merchantId, orderId, value)) throw new Error("Order not found in this store.");
  }

  /** The order as the store must read it to prepare it. Not part of StorePlatform: on Shopify the store reads its own admin. */
  getOrder(orderId: string): NativeOrder | null {
    const draft = this.db.getNativeDraftByOrder(this.merchantId, orderId);
    return isOrder(draft) ? toOrder(draft) : null;
  }

  /** The order with this name ("#S1001"), in this store only. */
  getOrderByName(name: string): NativeOrder | null {
    const number = nativeOrderNumber(name);
    const draft = number === undefined ? undefined : this.db.getNativeDraftByOrderNumber(this.merchantId, number);
    return isOrder(draft) ? toOrder(draft) : null;
  }

  /** This store's orders, oldest first; with `since`, the ones completed from that instant on. */
  listOrders(since?: Date): NativeOrder[] {
    return this.db.listNativeOrders(this.merchantId, since?.toISOString()).filter(isOrder).map(toOrder);
  }
}

/**
 * Removes, in every native store, the open drafts whose quote can no longer be paid (it expired unpaid or
 * its payment was refused): they hold a buyer's email and address for an order that will never exist.
 * Nothing expires a quote on a timer, so this is what notices; the settlement worker runs it on every tick
 * and `npm run purge` on demand. Only counts are logged.
 */
export function sweepUnpayableDrafts(db: SetarehDatabase, options: { now?: Date; apply: boolean }) {
  const drafts = db.removeUnpayableNativeDrafts(options);
  const removed = drafts.filter((draft) => draft.removed).length;
  if (removed > 0) log("info", "native.drafts_removed", { amount: removed, reason: "quote_can_no_longer_be_paid" });
  return drafts;
}

/** The native stores of one database, as a StoreDirectory. A store on another platform is refused rather than served an empty catalog. */
export function createNativeDirectory(db: SetarehDatabase): { clientFor(merchant: MerchantRecord): NativeStore } {
  const stores = new Map<string, NativeStore>();
  return {
    clientFor(merchant) {
      if (merchant.platform !== "native") throw new Error(`Store ${merchant.id} is on the ${merchant.platform} platform, not a native store.`);
      let store = stores.get(merchant.id);
      if (!store) { store = new NativeStore(db, merchant.id); stores.set(merchant.id, store); }
      return store;
    },
  };
}
