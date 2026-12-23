import type { MerchantRecord } from "./db.js";

/**
 * What Setareh needs from wherever a store keeps its catalog, stock and orders. Quoting, payment and
 * verification never talk to a platform directly: they go through this interface, so a store can live on
 * Shopify or entirely inside Setareh ("native") without the payment path changing.
 */
export type StorePlatformKind = "shopify" | "native" | "woocommerce";

export type StoreAddress = { address1: string; address2?: string; city: string; province?: string; country: string; zip: string; firstName: string; lastName: string; phone?: string };
export type StoreLineItem = { variantId: string; quantity: number };
export type StoreVariant = { id: string; title: string; sku: string | null; price: string; inventoryQuantity: number | null; inventoryPolicy: "CONTINUE" | "DENY"; availableForSale: boolean; product: { id: string; title: string; handle: string; status: string; featuredMedia?: { preview?: { image?: { url: string } } } | null } };
/** An order that exists but is not paid yet: it fixes the items and the total a quote is priced on. */
export type StoreDraft = { id: string; name: string; invoiceUrl: string | null; status: string; totalPrice: string; currencyCode: string };
export type StoreOrderRef = { id: string; name: string };
export type PaymentEvidence = { quoteId: string; network: string; asset: string; transactionHash?: string };

export interface StorePlatform {
  readonly kind: StorePlatformKind;
  searchVariants(query: string, limit: number): Promise<StoreVariant[]>;
  getVariant(id: string): Promise<StoreVariant | null>;
  /** Creates the unpaid order of a quote. Must not reserve or decrement stock. */
  createDraftOrder(input: { items: StoreLineItem[]; email: string; shippingAddress: StoreAddress; quoteId: string; shippingLine?: { title: string; price: number }; test?: boolean }): Promise<StoreDraft>;
  /** Removes a draft that will never be paid. */
  deleteDraftOrder(id: string): Promise<void>;
  /** The draft and, once completed, the order it became. Null when the draft does not exist. */
  getDraftOrder(id: string): Promise<(StoreDraft & { order: StoreOrderRef | null }) | null>;
  /** Turns a draft into a paid order and takes its items out of stock. Called only after the payment is verified on the network. */
  completeDraftOrder(id: string): Promise<StoreOrderRef>;
  /** Records on the order which Stellar transaction paid it. Safe to repeat. */
  attachPaymentEvidence(orderId: string, evidence: PaymentEvidence): Promise<void>;
}

/** How the service reaches the platform of each registered store. */
export type StoreDirectory = { clientFor(merchant: MerchantRecord): StorePlatform };

/**
 * Variant ids the public API accepts: Shopify's, Setareh's own and WooCommerce's. The prefixes live here and
 * not with each platform because the database and the public schemas read them, and neither may import a platform.
 */
export const NATIVE_VARIANT_PREFIX = "gid://setareh/Variant/";
export const SHOPIFY_VARIANT_PREFIX = "gid://shopify/ProductVariant/";
/** A WooCommerce variation needs its product's id to be read, so both travel in the id (woocommerce.ts). */
export const WOO_VARIATION_PREFIX = "gid://woocommerce/Variation/";
/** A simple WooCommerce product has no variations: the product itself is the one thing that can be bought. */
export const WOO_PRODUCT_PREFIX = "gid://woocommerce/Product/";
/** In the order agent-mcp.ts repeats them (a test keeps the two lists equal). */
export const VARIANT_ID_PREFIXES = [SHOPIFY_VARIANT_PREFIX, NATIVE_VARIANT_PREFIX, WOO_VARIATION_PREFIX, WOO_PRODUCT_PREFIX] as const;
export function isVariantId(value: string) { return VARIANT_ID_PREFIXES.some((prefix) => value.startsWith(prefix)); }

/**
 * One directory over several platforms: each store is served by the platform recorded on it. `native` is
 * optional so a deployment that only has Shopify stores does not need it, and so is `woocommerce`.
 */
export function composeDirectories(byKind: Partial<Record<StorePlatformKind, StoreDirectory>>): StoreDirectory {
  return {
    clientFor(merchant) {
      const directory = byKind[merchant.platform];
      if (!directory) throw new Error(`Store ${merchant.id} is on the ${merchant.platform} platform, which this instance does not serve.`);
      return directory.clientFor(merchant);
    },
  };
}
