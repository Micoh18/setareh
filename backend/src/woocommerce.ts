import { errorMessage, log } from "./log.js";
import { quoteNote, quoteTags } from "./shopify.js";
import { WOO_PRODUCT_PREFIX, WOO_VARIATION_PREFIX, type PaymentEvidence, type StoreAddress, type StoreDraft, type StoreLineItem, type StoreOrderRef, type StorePlatform, type StoreVariant } from "./store-platform.js";

/**
 * A store that keeps its catalog, stock and orders in WooCommerce, reached through the WooCommerce REST API
 * (`/wp-json/wc/v3`) with a consumer key and secret the store owner generates in
 * WooCommerce > Settings > Advanced > REST API (Read/Write). Nothing is installed in the store.
 *
 * How the quote/payment cycle maps onto WooCommerce, which has no draft orders:
 *
 * - The "draft" of a quote is a normal order created with `status: "pending"` and `set_paid: false`.
 *   WooCommerce takes stock on payment or when an order enters processing, completed or on-hold, never for
 *   a pending one, and it only cancels on its own the unpaid orders created by its checkout. So a pending
 *   order created here neither reserves nor reduces stock. The client still checks that the store answered
 *   `pending`: a store whose plugins move a new order to another status is refused, not trusted.
 * - Completing the draft is one update with `set_paid: true`: WooCommerce marks the same order as paid
 *   (processing, or completed when nothing needs shipping), stamps `date_paid` and takes the items out of
 *   stock. The draft and the order are therefore the same WooCommerce order, under the same id.
 * - The Stellar transaction is written to the order's `transaction_id` and to order meta data.
 *
 * WooCommerce has no order tags. A Setareh order is recognised by `created_via: "setareh"`, by the meta
 * data `setareh_quote_id` / `setareh_tags` / `setareh_test`, and by the note the store reads on the order
 * (`customer_note`), which for a test purchase opens with "PRUEBA · NO DESPACHAR".
 *
 * Prices: `price` is the product's current price as the store entered it. Whether that figure includes tax
 * is a store setting; the amount a quote charges is always the total WooCommerce computes for the order.
 */

/**
 * Variant ids the API exposes for this platform: `gid://woocommerce/Variation/<productId>/<variationId>` and
 * `gid://woocommerce/Product/<productId>`. The prefixes are defined with the other platforms' (store-platform.ts).
 */
export { WOO_PRODUCT_PREFIX, WOO_VARIATION_PREFIX };
export const WOO_ORDER_PREFIX = "gid://woocommerce/Order/";

const VARIATION_ID = /^gid:\/\/woocommerce\/Variation\/([1-9]\d{0,14})\/([1-9]\d{0,14})$/;
const PRODUCT_ID = /^gid:\/\/woocommerce\/Product\/([1-9]\d{0,14})$/;
const ORDER_ID = /^gid:\/\/woocommerce\/Order\/([1-9]\d{0,14})$/;

export type WooVariantRef = { productId: number; variationId: number | null };

/** `gid://woocommerce/Variation/<productId>/<variationId>`, or `gid://woocommerce/Product/<productId>` for a simple product. */
export function wooVariantId(productId: number, variationId?: number | null): string {
  return variationId ? `${WOO_VARIATION_PREFIX}${productId}/${variationId}` : `${WOO_PRODUCT_PREFIX}${productId}`;
}

export function parseWooVariantId(value: string): WooVariantRef | null {
  const variation = VARIATION_ID.exec(value);
  if (variation) return { productId: Number(variation[1]), variationId: Number(variation[2]) };
  const product = PRODUCT_ID.exec(value);
  return product ? { productId: Number(product[1]), variationId: null } : null;
}

export function isWooVariantId(value: string): boolean { return parseWooVariantId(value) !== null; }

export function wooOrderId(id: number): string { return `${WOO_ORDER_PREFIX}${id}`; }

function parseWooOrderId(value: string): number {
  const match = ORDER_ID.exec(value);
  if (!match) throw new Error("Not a WooCommerce order id.");
  return Number(match[1]);
}

/** The conversion to USDC and the flat shipping are defined in Chilean pesos (commerce.ts): a store in another currency is refused. */
export const WOO_STORE_CURRENCY = "CLP";
/** How the payment reads on the order in the store's admin. */
export const WOO_PAYMENT_METHOD = "setareh_usdc_stellar";
export const WOO_PAYMENT_METHOD_TITLE = "USDC en Stellar (Setareh)";
/** `created_via` of every order Setareh creates; the store can filter its orders by it. */
export const WOO_CREATED_VIA = "setareh";
export const WOO_META_QUOTE_ID = "setareh_quote_id";
export const WOO_META_TAGS = "setareh_tags";
export const WOO_META_TEST = "setareh_test";
export const WOO_META_PAYMENT = "setareh_stellar_payment";
/** The variant title of a product without variations, named as Shopify names it. */
export const WOO_DEFAULT_VARIANT_TITLE = "Default Title";

const WOO_TIMEOUT_MS = Number(process.env.WOOCOMMERCE_TIMEOUT_MS) > 0 ? Number(process.env.WOOCOMMERCE_TIMEOUT_MS) : 10_000;
const MAX_BACKOFF_MS = 5_000;
const CURRENCY_CACHE_MS = 5 * 60_000;
/** WooCommerce serves at most 100 items per page. */
const MAX_PER_PAGE = 100;

/** Thrown for failures that may succeed on a retry: throttling, 5xx, network errors and timeouts. */
export class WooCommerceTransientError extends Error {
  constructor(message: string, readonly retryAfterMs?: number) { super(message); this.name = "WooCommerceTransientError"; }
}

/** An answer WooCommerce gave on purpose (4xx): repeating the call would get the same answer. */
export class WooCommerceApiError extends Error {
  constructor(readonly httpStatus: number, readonly code: string, message: string) { super(message); this.name = "WooCommerceApiError"; }
}

/** The store sells in a currency Setareh does not price. */
export class WooCommerceCurrencyError extends Error {
  constructor(readonly currency: string) {
    super(`This WooCommerce store sells in ${currency || "an unknown currency"}; Setareh only serves stores whose currency is ${WOO_STORE_CURRENCY}.`);
    this.name = "WooCommerceCurrencyError";
  }
}

type WooMeta = { id?: number; key: string; value: unknown };
type WooImage = { src?: string } | null;
type WooStock = { manage_stock?: boolean | "parent"; stock_quantity?: number | null; stock_status?: string; backorders?: string };
export type WooProduct = WooStock & { id: number; name: string; slug: string; type: string; status: string; sku?: string; price?: string; purchasable?: boolean; parent_id?: number; images?: WooImage[] };
export type WooVariation = WooStock & { id: number; status?: string; sku?: string; price?: string; purchasable?: boolean; image?: WooImage; attributes?: Array<{ name?: string; option?: string }> };
export type WooOrder = { id: number; number?: string; status: string; currency: string; total: string; date_paid?: string | null; date_paid_gmt?: string | null; transaction_id?: string; created_via?: string; meta_data?: WooMeta[] };

/** Whether this product (and variation) can be offered at all: published, with a price, and purchasable. */
export function wooSellable(product: WooProduct, variation?: WooVariation): boolean {
  const item = variation ?? product;
  return product.status === "publish" && (!variation || (variation.status ?? "publish") === "publish") && item.purchasable !== false && typeof item.price === "string" && item.price.trim() !== "";
}

/**
 * WooCommerce's stock fields as the platform-neutral variant `availability()` reads (shopify.ts):
 *
 * - `inventoryQuantity`: `stock_quantity` when stock is managed (on the variation, or on its product when the
 *   variation says `manage_stock: "parent"`); null when the store does not count units.
 * - `inventoryPolicy`: CONTINUE when the store accepts backorders (`backorders` is `yes` or `notify` on
 *   managed stock, or the status is `onbackorder`), otherwise DENY.
 * - `availableForSale`: true only for a sellable item whose `stock_status` is `instock`. An item on
 *   backorder is not available from stock, so with CONTINUE it is offered as made to order, not as ready to ship.
 */
export function toStoreVariant(product: WooProduct, variation?: WooVariation): StoreVariant {
  const item = variation ?? product;
  const inherits = item.manage_stock === "parent";
  const managed = item.manage_stock === true || inherits;
  const quantity = typeof item.stock_quantity === "number" ? item.stock_quantity : inherits && typeof product.stock_quantity === "number" ? product.stock_quantity : null;
  const backorders = item.backorders ?? (inherits ? product.backorders : undefined) ?? "no";
  const stockStatus = item.stock_status ?? "instock";
  const options = (variation?.attributes ?? []).flatMap((attribute) => attribute.option ? [attribute.option] : []);
  const image = variation?.image?.src || product.images?.[0]?.src;
  return {
    id: wooVariantId(product.id, variation?.id),
    title: variation ? options.join(" / ") || `#${variation.id}` : WOO_DEFAULT_VARIANT_TITLE,
    sku: item.sku || product.sku || null,
    price: String(item.price ?? ""),
    inventoryQuantity: managed ? quantity : null,
    inventoryPolicy: (managed && backorders !== "no") || stockStatus === "onbackorder" ? "CONTINUE" : "DENY",
    availableForSale: wooSellable(product, variation) && stockStatus === "instock",
    product: { id: `${WOO_PRODUCT_PREFIX}${product.id}`, title: product.name, handle: product.slug, status: product.status === "publish" ? "ACTIVE" : product.status.toUpperCase(), featuredMedia: image ? { preview: { image: { url: image } } } : null },
  };
}

/** Paid, as WooCommerce records it: a payment date, or a status only a paid order reaches. */
function isPaid(order: WooOrder): boolean {
  return Boolean(order.date_paid || order.date_paid_gmt) || order.status === "processing" || order.status === "completed";
}

function metaValue(order: WooOrder, key: string): string | undefined {
  const value = order.meta_data?.find((meta) => meta.key === key)?.value;
  return typeof value === "string" ? value : undefined;
}

const orderRef = (order: WooOrder): StoreOrderRef => ({ id: wooOrderId(order.id), name: `#${order.number || order.id}` });

function toStoreDraft(order: WooOrder): StoreDraft {
  // `payment_url` is deliberately not offered as an invoice: it would let the buyer pay the same order again through the store's own checkout.
  return { id: wooOrderId(order.id), name: `#${order.number || order.id}`, invoiceUrl: null, status: isPaid(order) ? "COMPLETED" : order.status === "pending" ? "OPEN" : order.status.toUpperCase(), totalPrice: order.total, currencyCode: order.currency };
}

function retryAfterMs(response: Response): number | undefined {
  const header = response.headers.get("retry-after");
  if (header === null || header.trim() === "") return undefined;
  const seconds = Number(header);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** The store's address as the REST API is reached at: HTTPS, except a local address (tests), and never with credentials in it. */
function storeBase(value: string): URL {
  let url: URL;
  try { url = new URL(value.trim()); } catch { throw new Error("The WooCommerce store URL is not a valid URL."); }
  if (url.username || url.password) throw new Error("The WooCommerce store URL must not contain credentials.");
  if (url.search || url.hash) throw new Error("The WooCommerce store URL must not contain a query or a fragment.");
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname))) throw new Error("The WooCommerce store URL must use HTTPS: the consumer key and secret travel in every request.");
  return url;
}

type CallOptions = { query?: Record<string, string | number>; body?: unknown; retries?: number };

export class WooCommerceClient implements StorePlatform {
  readonly kind = "woocommerce" as const;
  private readonly storeHost: string;
  private readonly apiBase: string;
  private readonly authorization: string;
  private readonly timeoutMs: number;
  private currencyCheckedAt = 0;

  /**
   * `storeUrl` is the address of the WordPress site (it may include a path when WordPress lives in a folder).
   * `options.baseUrl` replaces the address requests are sent to, for tests with a local double.
   */
  constructor(storeUrl: string, consumerKey: string, consumerSecret: string, options: { baseUrl?: string; timeoutMs?: number } = {}) {
    if (!consumerKey.trim() || !consumerSecret.trim()) throw new Error("A WooCommerce store needs a REST API consumer key and consumer secret.");
    const store = storeBase(storeUrl);
    const base = options.baseUrl ? storeBase(options.baseUrl) : store;
    this.storeHost = store.host;
    this.apiBase = `${base.origin}${base.pathname.replace(/\/+$/, "")}/wp-json/wc/v3`;
    // Sent as HTTP Basic auth and never in the URL, where proxies and access logs would keep the secret.
    this.authorization = `Basic ${Buffer.from(`${consumerKey.trim()}:${consumerSecret.trim()}`).toString("base64")}`;
    this.timeoutMs = options.timeoutMs ?? WOO_TIMEOUT_MS;
  }

  get domain() { return this.storeHost; }

  /**
   * Products whose name or description match the query, then, if none does, the one whose SKU is exactly the
   * query. A variable product contributes one entry per variation; grouped and external products are not sold here.
   */
  async searchVariants(query: string, limit: number): Promise<StoreVariant[]> {
    const max = Math.max(0, Math.floor(limit));
    if (max === 0) return [];
    await this.assertStoreCurrency();
    const text = query.trim();
    const page = { status: "publish", per_page: Math.min(max, MAX_PER_PAGE) };
    let products = await this.call<WooProduct[]>("SearchProducts", "GET", "/products", { query: text ? { ...page, search: text } : page, retries: 2 });
    if (products.length === 0 && text) products = await this.call<WooProduct[]>("SearchProductsBySku", "GET", "/products", { query: { ...page, sku: text }, retries: 2 });
    const variants: StoreVariant[] = [];
    const seen = new Set<string>();
    const add = (product: WooProduct, variation?: WooVariation) => {
      if (variants.length >= max || !wooSellable(product, variation)) return;
      const variant = toStoreVariant(product, variation);
      if (!seen.has(variant.id)) { seen.add(variant.id); variants.push(variant); }
    };
    for (const product of products) {
      if (variants.length >= max) break;
      if (product.type === "simple") add(product);
      else if (product.type === "variable") {
        const variations = await this.call<WooVariation[]>("ListVariations", "GET", `/products/${product.id}/variations`, { query: { status: "publish", per_page: MAX_PER_PAGE }, retries: 2 });
        for (const variation of variations) add(product, variation);
      } else if (product.type === "variation" && product.parent_id) {
        // A search by SKU can answer the variation itself; it is read again under its product.
        const found = await this.readVariation(product.parent_id, product.id);
        if (found) add(found.product, found.variation);
      }
    }
    return variants;
  }

  /**
   * Null for an id that is not WooCommerce's, that no longer exists, or that cannot be sold (unpublished, no
   * price): `availability` would otherwise offer a hidden product that accepts backorders as made to order.
   */
  async getVariant(id: string): Promise<StoreVariant | null> {
    const ref = parseWooVariantId(id);
    if (!ref) return null;
    await this.assertStoreCurrency();
    if (ref.variationId === null) {
      const product = await this.callOrNull<WooProduct>("GetProduct", "GET", `/products/${ref.productId}`, { retries: 2 });
      // A variable product is not something to buy: one of its variations is.
      return product && product.type === "simple" && wooSellable(product) ? toStoreVariant(product) : null;
    }
    const found = await this.readVariation(ref.productId, ref.variationId);
    return found && wooSellable(found.product, found.variation) ? toStoreVariant(found.product, found.variation) : null;
  }

  private async readVariation(productId: number, variationId: number): Promise<{ product: WooProduct; variation: WooVariation } | null> {
    const [product, variation] = await Promise.all([
      this.callOrNull<WooProduct>("GetProduct", "GET", `/products/${productId}`, { retries: 2 }),
      this.callOrNull<WooVariation>("GetVariation", "GET", `/products/${productId}/variations/${variationId}`, { retries: 2 }),
    ]);
    return product && variation && product.type === "variable" ? { product, variation } : null;
  }

  /**
   * The unpaid order of a quote: `pending`, `set_paid: false`. WooCommerce does not take stock for a pending
   * order. Never retried: a lost response may still have created the order.
   */
  async createDraftOrder(input: { items: StoreLineItem[]; email: string; shippingAddress: StoreAddress; quoteId: string; shippingLine?: { title: string; price: number }; test?: boolean }): Promise<StoreDraft> {
    if (input.items.length === 0) throw new Error("A draft needs at least one item.");
    const test = input.test === true;
    const lineItems = input.items.map((item) => {
      const ref = parseWooVariantId(item.variantId);
      if (!ref) throw new Error(`Variant ${item.variantId} is not a WooCommerce variant id.`);
      if (!Number.isSafeInteger(item.quantity) || item.quantity < 1) throw new Error(`Invalid quantity for variant ${item.variantId}.`);
      return { product_id: ref.productId, ...(ref.variationId ? { variation_id: ref.variationId } : {}), quantity: item.quantity };
    });
    const address = input.shippingAddress;
    const shipping = { first_name: address.firstName, last_name: address.lastName, address_1: address.address1, address_2: address.address2 ?? "", city: address.city, state: address.province ?? "", postcode: address.zip, country: address.country, ...(address.phone ? { phone: address.phone } : {}) };
    const order = await this.call<WooOrder>("CreateOrder", "POST", "/orders", {
      body: {
        status: "pending", set_paid: false, created_via: WOO_CREATED_VIA,
        payment_method: WOO_PAYMENT_METHOD, payment_method_title: WOO_PAYMENT_METHOD_TITLE,
        // The note is what the store owner reads on the order; for a test purchase it opens by saying it must not ship.
        customer_note: quoteNote(input.quoteId, test),
        billing: { ...shipping, email: input.email }, shipping, line_items: lineItems,
        ...(input.shippingLine ? { shipping_lines: [{ method_id: "flat_rate", method_title: input.shippingLine.title, total: String(input.shippingLine.price) }] } : {}),
        meta_data: [{ key: WOO_META_QUOTE_ID, value: input.quoteId }, { key: WOO_META_TAGS, value: quoteTags(input.quoteId, test).join(", ") }, { key: WOO_META_TEST, value: test ? "yes" : "no" }],
      },
    });
    if (!Number.isSafeInteger(order?.id) || order.id < 1) throw new Error("WooCommerce did not return an order.");
    if (order.status !== "pending" || isPaid(order)) {
      // Something in the store moved the new order out of pending, where WooCommerce may already have taken
      // stock. Cancelling restores it; the quote is refused either way.
      await this.cleanup("CancelUnexpectedOrder", "PUT", `/orders/${order.id}`, { body: { status: "cancelled" } });
      throw new Error(`WooCommerce created the order as ${order.status} instead of pending; it was cancelled and no quote was created.`);
    }
    if (order.currency !== WOO_STORE_CURRENCY) {
      await this.cleanup("DeleteForeignCurrencyOrder", "DELETE", `/orders/${order.id}`, { query: { force: "true" } });
      throw new WooCommerceCurrencyError(order.currency);
    }
    return toStoreDraft(order);
  }

  /** Permanently removes the unpaid order of a quote that will never be paid. An order that is already gone counts as removed. */
  async deleteDraftOrder(id: string): Promise<void> {
    const orderId = parseWooOrderId(id);
    const order = await this.callOrNull<WooOrder>("GetOrder", "GET", `/orders/${orderId}`, { retries: 2 });
    if (!order) return;
    this.assertSetarehOrder(order);
    if (isPaid(order)) throw new Error("This order is already paid and cannot be deleted.");
    // on-hold and refunded orders hold or held stock and money: only an order nothing happened to is removed.
    if (!["pending", "failed", "cancelled", "trash"].includes(order.status)) throw new Error(`This order is ${order.status} in WooCommerce and cannot be deleted as an unpaid draft.`);
    // Repeating a delete finds nothing (404), which is the result wanted: one retry is safe.
    await this.callOrNull<unknown>("DeleteOrder", "DELETE", `/orders/${orderId}`, { query: { force: "true" }, retries: 1 });
  }

  /** `order` is the same WooCommerce order once it is paid; null while it is not. Null overall when it does not exist or sits in the trash. */
  async getDraftOrder(id: string): Promise<(StoreDraft & { order: StoreOrderRef | null }) | null> {
    const order = await this.callOrNull<WooOrder>("GetOrder", "GET", `/orders/${parseWooOrderId(id)}`, { retries: 2 });
    if (!order || order.status === "trash") return null;
    return { ...toStoreDraft(order), order: isPaid(order) ? orderRef(order) : null };
  }

  /**
   * Marks the order paid with `set_paid: true`, which also takes its items out of stock. The order is read
   * first: one that is already paid is answered as it is, so calling this again after a lost response
   * cannot pay or reduce stock twice. The update itself is never retried here; if its response is lost,
   * `getDraftOrder` shows whether it took effect.
   */
  async completeDraftOrder(id: string): Promise<StoreOrderRef> {
    const orderId = parseWooOrderId(id);
    const current = await this.callOrNull<WooOrder>("GetOrder", "GET", `/orders/${orderId}`, { retries: 2 });
    if (!current || current.status === "trash") throw new Error("The WooCommerce order of this quote no longer exists.");
    this.assertSetarehOrder(current);
    if (isPaid(current)) return orderRef(current);
    // WooCommerce only applies set_paid to an order that still needs payment (pending or failed).
    if (current.status !== "pending" && current.status !== "failed") throw new Error(`The WooCommerce order is ${current.status} and cannot be marked as paid automatically.`);
    const order = await this.call<WooOrder>("MarkOrderPaid", "PUT", `/orders/${orderId}`, { body: { set_paid: true, payment_method: WOO_PAYMENT_METHOD, payment_method_title: WOO_PAYMENT_METHOD_TITLE } });
    if (!isPaid(order)) throw new Error(`WooCommerce did not mark the order as paid (status ${order.status}).`);
    return orderRef(order);
  }

  /**
   * The Stellar transaction on the order: `transaction_id` and one meta data entry. Writing a meta key that
   * exists replaces its value and the transaction id is a plain field, so repeating this changes nothing.
   */
  async attachPaymentEvidence(orderId: string, evidence: PaymentEvidence): Promise<void> {
    const value = JSON.stringify({ quoteId: evidence.quoteId, network: evidence.network, asset: evidence.asset, transactionHash: evidence.transactionHash ?? null });
    const order = await this.call<WooOrder>("AttachSetarehPayment", "PUT", `/orders/${parseWooOrderId(orderId)}`, {
      body: { ...(evidence.transactionHash ? { transaction_id: evidence.transactionHash } : {}), meta_data: [{ key: WOO_META_PAYMENT, value }] },
      retries: 1,
    });
    if (!Number.isSafeInteger(order?.id)) throw new Error("WooCommerce did not return an order after attaching payment evidence.");
  }

  /**
   * What registration and `doctor --verify` ask of a store before trusting it: the key is accepted, the store
   * answers as WooCommerce does, and it sells in CLP. Two reads, nothing written; the currency is read from
   * the store every time, never from this client's memory of it. `sampleProducts` is 0 for a store with
   * nothing published. A key with Read permission only passes: nothing here writes.
   */
  async checkStore(): Promise<{ currency: string; sampleProducts: number }> {
    this.currencyCheckedAt = 0;
    await this.assertStoreCurrency();
    const products = await this.call<WooProduct[]>("SampleProducts", "GET", "/products", { query: { status: "publish", per_page: 1 }, retries: 2 });
    if (!Array.isArray(products)) throw new WooCommerceApiError(200, "not_a_list", "The WooCommerce store did not answer the product list as WooCommerce does. Verify the store address.");
    return { currency: WOO_STORE_CURRENCY, sampleProducts: products.length };
  }

  /** Setareh only pays or deletes the orders it created: an id that points at any other order of the store is refused. */
  private assertSetarehOrder(order: WooOrder) {
    if (!metaValue(order, WOO_META_QUOTE_ID)) throw new Error("This WooCommerce order was not created by Setareh.");
  }

  /** The store's currency, read from the store and remembered for a few minutes. Anything but CLP is refused before a price is shown. */
  private async assertStoreCurrency(): Promise<void> {
    if (Date.now() - this.currencyCheckedAt < CURRENCY_CACHE_MS) return;
    const currency = await this.call<{ code?: string }>("GetStoreCurrency", "GET", "/data/currencies/current", { retries: 2 });
    if (currency?.code !== WOO_STORE_CURRENCY) throw new WooCommerceCurrencyError(String(currency?.code ?? ""));
    this.currencyCheckedAt = Date.now();
  }

  /**
   * A call whose "not found" answer is a result, not a failure. A missing route, or a 404 that is not
   * WooCommerce's own JSON error, is still a failure: it means WooCommerce is not at this address.
   */
  private async callOrNull<T>(operation: string, method: string, path: string, options: CallOptions = {}): Promise<T | null> {
    try {
      return await this.call<T>(operation, method, path, options);
    } catch (error) {
      if (error instanceof WooCommerceApiError && error.httpStatus === 404 && error.code !== "rest_no_route" && error.code !== "error") return null;
      throw error;
    }
  }

  /** Best effort after a refusal that already stands; its failure is logged by `callOnce` and changes nothing. */
  private async cleanup(operation: string, method: string, path: string, options: CallOptions) {
    try { await this.call<unknown>(operation, method, path, options); } catch { /* the refusal is thrown by the caller */ }
  }

  /**
   * One REST call under a deadline. `retries` must only be set by callers whose operation is safe to repeat
   * (reads, idempotent updates): creating an order and marking it paid are never retried here, because a
   * lost response may still have taken effect; that case belongs to reconciliation.
   */
  private async call<T>(operation: string, method: string, path: string, options: CallOptions = {}): Promise<T> {
    const retries = options.retries ?? 0;
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.callOnce<T>(operation, method, path, options, attempt);
      } catch (error) {
        if (!(error instanceof WooCommerceTransientError) || attempt > retries) throw error;
        await sleep(Math.min(error.retryAfterMs ?? 500 * 2 ** (attempt - 1), MAX_BACKOFF_MS));
      }
    }
  }

  private async callOnce<T>(operation: string, method: string, path: string, options: CallOptions, attempt: number): Promise<T> {
    // Only the operation name is logged: paths carry order ids, bodies carry buyer email and shipping address.
    const startedAt = performance.now();
    let httpStatus: number | undefined;
    try {
      const url = new URL(`${this.apiBase}${path}`);
      for (const [key, value] of Object.entries(options.query ?? {})) url.searchParams.set(key, String(value));
      let response: Response;
      let text: string;
      try {
        response = await fetch(url, {
          method,
          headers: { Accept: "application/json", Authorization: this.authorization, ...(options.body === undefined ? {} : { "Content-Type": "application/json" }) },
          body: options.body === undefined ? undefined : JSON.stringify(options.body),
          // A redirect would turn a POST into a GET and could carry the request to another host: it is refused instead.
          redirect: "manual",
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        httpStatus = response.status;
        text = await response.text();
      } catch (error) {
        const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
        throw new WooCommerceTransientError(timedOut ? `WooCommerce REST API timed out after ${this.timeoutMs} ms.` : `WooCommerce REST API unreachable: ${errorMessage(error)}`);
      }
      if (response.status === 429 || response.status >= 500) throw new WooCommerceTransientError(`WooCommerce REST API error (${response.status}): ${response.statusText}`, retryAfterMs(response));
      if (response.status >= 300 && response.status < 400) throw new WooCommerceApiError(response.status, "redirected", `The WooCommerce store answered with a redirect (${response.status}). Register the store with its final HTTPS address.`);
      let payload: unknown;
      try { payload = JSON.parse(text); } catch { payload = undefined; }
      if (response.status === 401 || response.status === 403) throw new WooCommerceApiError(response.status, errorCode(payload) ?? "unauthorized", `WooCommerce rejected Setareh's REST API key (${response.status}) on ${this.storeHost}. Verify that the key still exists and has Read/Write permission.`);
      if (!response.ok) throw new WooCommerceApiError(response.status, errorCode(payload) ?? "error", `WooCommerce REST API error (${response.status}${errorCode(payload) ? ` ${errorCode(payload)}` : ""}): ${errorText(payload) ?? response.statusText}`);
      if (payload === undefined || payload === null) throw new WooCommerceApiError(response.status, "not_json", "The WooCommerce store did not answer with JSON. Verify the store address, that WooCommerce is active and that permalinks are not set to Plain.");
      log("info", "woocommerce.call", { operation, httpStatus, attempt, durationMs: Math.round(performance.now() - startedAt) });
      return payload as T;
    } catch (error) {
      // WooCommerce's own error text is not logged (it can quote what was sent); its machine code is.
      const fields = error instanceof WooCommerceApiError ? { errorCode: error.code } : { message: errorMessage(error) };
      log("warn", "woocommerce.call", { operation, httpStatus, attempt, durationMs: Math.round(performance.now() - startedAt), ...fields });
      throw error;
    }
  }
}

function errorCode(payload: unknown): string | undefined {
  const code = (payload as { code?: unknown } | undefined)?.code;
  return typeof code === "string" && code ? code.slice(0, 80) : undefined;
}

function errorText(payload: unknown): string | undefined {
  const message = (payload as { message?: unknown } | undefined)?.message;
  return typeof message === "string" && message ? message.slice(0, 200) : undefined;
}
