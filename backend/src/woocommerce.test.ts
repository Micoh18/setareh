import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CommerceService } from "./commerce.js";
import { confirmingChain } from "./chain-double.test-support.js";
import { SetarehDatabase } from "./db.js";
import { captureLogs } from "./log.js";
import { availability, TEST_ORDER_TAG } from "./shopify.js";
import {
  WOO_CREATED_VIA, WOO_META_PAYMENT, WOO_META_QUOTE_ID, WOO_META_TAGS, WOO_META_TEST, WOO_PAYMENT_METHOD, WOO_PRODUCT_PREFIX, WOO_VARIATION_PREFIX,
  WooCommerceApiError, WooCommerceClient, WooCommerceCurrencyError, WooCommerceTransientError,
  isWooVariantId, parseWooVariantId, toStoreVariant, wooOrderId, wooVariantId, type WooProduct, type WooVariation,
} from "./woocommerce.js";

// Built at runtime so the fixtures never look like real keys to secret scanners.
const consumerKey = ["ck", "0123456789abcdef0123456789abcdef01234567"].join("_");
const consumerSecret = ["cs", "fedcba9876543210fedcba9876543210fedcba98"].join("_");
const buyer = { email: "comprador.real@correo-privado.cl", shippingAddress: { firstName: "Ana", lastName: "Rojas", address1: "Pasaje Secreto 4321", address2: "Depto 5", city: "Valparaíso", province: "VS", country: "CL", zip: "2340000", phone: "+56 9 8765 4321" } };

type Recorded = { method: string; path: string; query: URLSearchParams; headers: IncomingMessage["headers"]; body: any; rawUrl: string };
type Order = { id: number; number: string; status: string; currency: string; total: string; date_paid: string | null; transaction_id: string; created_via: string; payment_method: string; payment_method_title: string; customer_note: string; billing: any; shipping: any; line_items: any[]; shipping_lines: any[]; meta_data: Array<{ id: number; key: string; value: unknown }> };
type Fault = (request: IncomingMessage, response: ServerResponse, apply: () => { status: number; body: unknown }) => void;

const json = (response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
  response.writeHead(status, { "Content-Type": "application/json", ...headers });
  response.end(JSON.stringify(body));
};
const notFound = (code: string) => ({ status: 404, body: { code, message: "Invalid ID.", data: { status: 404 } } });

const simple: WooProduct = { id: 11, name: "Llavero lila", slug: "llavero-lila", type: "simple", status: "publish", sku: "LILA-1", price: "10000", purchasable: true, manage_stock: true, stock_quantity: 3, stock_status: "instock", backorders: "no", images: [{ src: "https://tienda.example/llavero.jpg" }] };
const variable: WooProduct = { id: 20, name: "Polera", slug: "polera", type: "variable", status: "publish", sku: "POL", price: "15000", purchasable: true, manage_stock: false, stock_quantity: null, stock_status: "instock", backorders: "no", images: [{ src: "https://tienda.example/polera.jpg" }] };
const variations: WooVariation[] = [
  { id: 21, status: "publish", sku: "POL-R-M", price: "15000", purchasable: true, manage_stock: true, stock_quantity: 2, stock_status: "instock", backorders: "no", image: { src: "https://tienda.example/polera-roja.jpg" }, attributes: [{ name: "Color", option: "Rojo" }, { name: "Talla", option: "M" }] },
  { id: 22, status: "publish", sku: "POL-A-L", price: "16000", purchasable: true, manage_stock: true, stock_quantity: 0, stock_status: "onbackorder", backorders: "notify", image: null, attributes: [{ name: "Color", option: "Azul" }, { name: "Talla", option: "L" }] },
  { id: 23, status: "private", sku: "POL-OCULTA", price: "1", purchasable: true, manage_stock: false, stock_status: "instock", backorders: "no", attributes: [{ name: "Color", option: "Oculta" }] },
];
const draftProduct: WooProduct = { id: 30, name: "Llavero en borrador", slug: "borrador", type: "simple", status: "draft", sku: "BORR", price: "5000", purchasable: true, manage_stock: false, stock_status: "onbackorder", backorders: "no" };
const grouped: WooProduct = { id: 40, name: "Llavero pack", slug: "pack", type: "grouped", status: "publish", sku: "", price: "0", purchasable: true };

/**
 * A WooCommerce REST API that keeps products and orders in memory and behaves as the documentation says for
 * what the client uses: an order is created pending, `set_paid` only acts on an order that still needs
 * payment, stock leaves when the order is paid, a meta key that exists is replaced, DELETE needs `force`.
 * `faults` answer the next calls in its place (throttling, 5xx, hung or dropped responses).
 */
async function wooDouble(options: { currency?: string; products?: WooProduct[]; timeoutMs?: number; createStatus?: string } = {}) {
  const products = new Map<number, WooProduct>((options.products ?? [simple, variable, draftProduct, grouped]).map((product) => [product.id, structuredClone(product)]));
  const variationsOf = new Map<number, WooVariation[]>([[variable.id, structuredClone(variations)]]);
  const orders = new Map<number, Order>();
  const requests: Recorded[] = [];
  const faults: Fault[] = [];
  const open = new Set<ServerResponse>();
  let nextOrder = 501;
  let nextMeta = 1;
  const currency = options.currency ?? "CLP";

  const stockOf = (productId: number, variationId?: number) => variationId ? variationsOf.get(productId)?.find((variation) => variation.id === variationId) : products.get(productId);
  const setMeta = (order: Order, entries: Array<{ key: string; value: unknown }>) => {
    for (const entry of entries) {
      const existing = order.meta_data.find((meta) => meta.key === entry.key);
      if (existing) existing.value = entry.value; else order.meta_data.push({ id: nextMeta++, key: entry.key, value: entry.value });
    }
  };
  const pay = (order: Order, transactionId?: string) => {
    if (transactionId) order.transaction_id = transactionId;
    order.date_paid = "2026-12-21T12:00:00";
    order.status = "processing";
    for (const line of order.line_items) {
      const item = stockOf(line.product_id, line.variation_id);
      if (item && typeof item.stock_quantity === "number") item.stock_quantity -= line.quantity;
    }
  };

  function route(recorded: Recorded): { status: number; body: unknown } {
    const { method, path, query, body } = recorded;
    let match: RegExpExecArray | null;
    if (method === "GET" && path === "/data/currencies/current") return { status: 200, body: { code: currency, name: "Moneda", symbol: "$" } };
    if (method === "GET" && path === "/products") {
      const search = query.get("search")?.toLowerCase();
      const sku = query.get("sku");
      const status = query.get("status");
      let found = [...products.values()].filter((product) => !status || product.status === status);
      if (search !== undefined) found = found.filter((product) => product.name.toLowerCase().includes(search));
      if (sku !== null) {
        const parents = found.filter((product) => product.sku === sku);
        const children = [...variationsOf.entries()].flatMap(([parentId, list]) => list.filter((variation) => variation.sku === sku).map((variation) => ({ ...variation, name: "Polera", slug: "polera-v", type: "variation", status: variation.status ?? "publish", parent_id: parentId }) as WooProduct));
        found = [...parents, ...children];
      }
      return { status: 200, body: found.slice(0, Number(query.get("per_page") ?? 10)) };
    }
    if (method === "GET" && (match = /^\/products\/(\d+)$/.exec(path))) {
      const product = products.get(Number(match[1]));
      return product ? { status: 200, body: product } : notFound("woocommerce_rest_product_invalid_id");
    }
    if (method === "GET" && (match = /^\/products\/(\d+)\/variations$/.exec(path))) {
      const status = query.get("status");
      return { status: 200, body: (variationsOf.get(Number(match[1])) ?? []).filter((variation) => !status || variation.status === status) };
    }
    if (method === "GET" && (match = /^\/products\/(\d+)\/variations\/(\d+)$/.exec(path))) {
      const variation = variationsOf.get(Number(match[1]))?.find((candidate) => candidate.id === Number(match![2]));
      return variation ? { status: 200, body: variation } : notFound("woocommerce_rest_product_variation_invalid_id");
    }
    if (method === "POST" && path === "/orders") {
      let total = 0;
      for (const line of body.line_items ?? []) {
        const item = stockOf(line.product_id, line.variation_id);
        if (!item) return { status: 400, body: { code: "woocommerce_rest_invalid_product_id", message: `Invalid product ID for ${body.billing?.email}.`, data: { status: 400 } } };
        total += Number(item.price) * line.quantity;
      }
      for (const line of body.shipping_lines ?? []) total += Number(line.total);
      const order: Order = { id: nextOrder, number: String(nextOrder), status: options.createStatus ?? body.status ?? "pending", currency, total: String(total), date_paid: null, transaction_id: "", created_via: body.created_via ?? "rest-api", payment_method: body.payment_method ?? "", payment_method_title: body.payment_method_title ?? "", customer_note: body.customer_note ?? "", billing: body.billing, shipping: body.shipping, line_items: body.line_items, shipping_lines: body.shipping_lines ?? [], meta_data: [] };
      nextOrder += 1;
      setMeta(order, body.meta_data ?? []);
      orders.set(order.id, order);
      if (body.set_paid === true) pay(order, body.transaction_id);
      return { status: 201, body: order };
    }
    if ((match = /^\/orders\/(\d+)$/.exec(path))) {
      const order = orders.get(Number(match[1]));
      if (!order) return notFound("woocommerce_rest_shop_order_invalid_id");
      if (method === "GET") return { status: 200, body: order };
      if (method === "PUT") {
        if (body.payment_method !== undefined) order.payment_method = body.payment_method;
        if (body.payment_method_title !== undefined) order.payment_method_title = body.payment_method_title;
        if (body.transaction_id !== undefined) order.transaction_id = body.transaction_id;
        if (body.status !== undefined) order.status = body.status;
        setMeta(order, body.meta_data ?? []);
        // As WooCommerce: set_paid only acts on an order that still needs payment.
        if (body.set_paid === true && (order.status === "pending" || order.status === "failed")) pay(order, body.transaction_id);
        return { status: 200, body: order };
      }
      if (method === "DELETE") {
        if (query.get("force") === "true") orders.delete(order.id); else order.status = "trash";
        return { status: 200, body: order };
      }
    }
    return { status: 404, body: { code: "rest_no_route", message: "No route was found matching the URL and request method.", data: { status: 404 } } };
  }

  const server = createServer((request, response) => {
    open.add(response);
    response.on("close", () => open.delete(response));
    let raw = "";
    request.on("data", (chunk) => { raw += chunk; });
    request.on("end", () => {
      const url = new URL(request.url ?? "/", "http://double");
      const recorded: Recorded = { method: request.method ?? "GET", path: url.pathname.replace(/^\/wp-json\/wc\/v3/, ""), query: url.searchParams, headers: request.headers, body: raw ? JSON.parse(raw) : undefined, rawUrl: request.url ?? "" };
      requests.push(recorded);
      const apply = () => url.pathname.startsWith("/wp-json/wc/v3/") ? route(recorded) : { status: 404, body: { code: "rest_no_route", message: "No route.", data: { status: 404 } } };
      const fault = faults.shift();
      if (fault) return fault(request, response, apply);
      const result = apply();
      json(response, result.status, result.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const client = new WooCommerceClient("https://tienda.example", consumerKey, consumerSecret, { baseUrl, timeoutMs: options.timeoutMs ?? 300 });
  return {
    client, baseUrl, requests, faults, orders, products, variationsOf,
    count: (method: string, path: RegExp) => requests.filter((request) => request.method === method && path.test(request.path)).length,
    close: () => { for (const response of open) response.destroy(); return new Promise<void>((resolve) => server.close(() => resolve())); },
  };
}

const status = (code: number, headers: Record<string, string> = { "Retry-After": "0" }): Fault => (_request, response) => json(response, code, { code: "boom", message: "boom", data: { status: code } }, headers);
const hang: Fault = () => { /* never answers */ };
/** The store does what was asked and the answer never arrives. */
const appliedThenDropped: Fault = (request, _response, apply) => { apply(); request.socket.destroy(); };

const draftInput = (quoteId: string, items = [{ variantId: wooVariantId(simple.id), quantity: 2 }], extra: { test?: boolean; shippingLine?: { title: string; price: number } } = {}) => ({ items, email: buyer.email, shippingAddress: buyer.shippingAddress, quoteId, ...extra });

test("variant ids encode the product and, for a variation, its variation, and read back exactly", () => {
  assert.equal(wooVariantId(20, 21), "gid://woocommerce/Variation/20/21");
  assert.equal(wooVariantId(11), "gid://woocommerce/Product/11");
  assert.deepEqual(parseWooVariantId(wooVariantId(20, 21)), { productId: 20, variationId: 21 });
  assert.deepEqual(parseWooVariantId(wooVariantId(11)), { productId: 11, variationId: null });
  assert.ok(WOO_VARIATION_PREFIX.startsWith("gid://woocommerce/") && WOO_PRODUCT_PREFIX.startsWith("gid://woocommerce/"));
  for (const valid of ["gid://woocommerce/Product/1", "gid://woocommerce/Variation/1/2"]) assert.equal(isWooVariantId(valid), true, valid);
  for (const invalid of ["gid://shopify/ProductVariant/1", "gid://setareh/Variant/abc", "gid://woocommerce/Product/", "gid://woocommerce/Product/0", "gid://woocommerce/Product/1/2", "gid://woocommerce/Variation/1", "gid://woocommerce/Variation/1/2/3", "gid://woocommerce/Product/1?force=true", "gid://woocommerce/Product/1/../orders", "gid://woocommerce/Order/1", " gid://woocommerce/Product/1"]) assert.equal(isWooVariantId(invalid), false, invalid);
});

test("the store must be reached over HTTPS, a local address excepted, and its URL carries no credentials", () => {
  assert.throws(() => new WooCommerceClient("http://tienda.example", consumerKey, consumerSecret), /must use HTTPS/);
  assert.throws(() => new WooCommerceClient("https://tienda.example", consumerKey, consumerSecret, { baseUrl: "http://tienda.example" }), /must use HTTPS/);
  assert.throws(() => new WooCommerceClient(`https://${consumerKey}:${consumerSecret}@tienda.example`, consumerKey, consumerSecret), /must not contain credentials/);
  assert.throws(() => new WooCommerceClient("https://tienda.example/?consumer_secret=x", consumerKey, consumerSecret), /query/);
  assert.throws(() => new WooCommerceClient("tienda.example", consumerKey, consumerSecret), /not a valid URL/);
  assert.throws(() => new WooCommerceClient("https://tienda.example", consumerKey, " "), /consumer key and consumer secret/);
  const client = new WooCommerceClient("https://tienda.example/tienda/", consumerKey, consumerSecret);
  assert.equal(client.kind, "woocommerce");
  assert.equal(client.domain, "tienda.example");
  assert.doesNotThrow(() => new WooCommerceClient("http://localhost:8080", consumerKey, consumerSecret));
});

test("every call authenticates with HTTP Basic (key as user, secret as password) and never puts the secret in the URL", async () => {
  const woo = await wooDouble();
  try {
    await woo.client.getVariant(wooVariantId(simple.id));
    await woo.client.createDraftOrder(draftInput("q-auth"));
    assert.ok(woo.requests.length >= 3);
    for (const request of woo.requests) {
      assert.equal(request.headers.authorization, `Basic ${Buffer.from(`${consumerKey}:${consumerSecret}`).toString("base64")}`);
      assert.ok(request.rawUrl.startsWith("/wp-json/wc/v3/"), request.rawUrl);
      assert.ok(!request.rawUrl.includes(consumerSecret) && !request.rawUrl.includes(consumerKey) && !request.rawUrl.includes("consumer_"));
    }
  } finally { await woo.close(); }
});

test("a store installed in a folder is reached under that folder", async () => {
  const woo = await wooDouble();
  try {
    const client = new WooCommerceClient("https://tienda.example", consumerKey, consumerSecret, { baseUrl: `${woo.baseUrl}/tienda/`, timeoutMs: 300 });
    await assert.rejects(client.getVariant(wooVariantId(simple.id)), (error: unknown) => error instanceof WooCommerceApiError && error.code === "rest_no_route");
    assert.equal(woo.requests[0].rawUrl, "/tienda/wp-json/wc/v3/data/currencies/current");
  } finally { await woo.close(); }
});

test("stock fields map onto the neutral variant: quantity only when managed, policy from backorders, available only from stock", () => {
  const managed = toStoreVariant(simple);
  assert.deepEqual(managed, {
    id: "gid://woocommerce/Product/11", title: "Default Title", sku: "LILA-1", price: "10000", inventoryQuantity: 3, inventoryPolicy: "DENY", availableForSale: true,
    product: { id: "gid://woocommerce/Product/11", title: "Llavero lila", handle: "llavero-lila", status: "ACTIVE", featuredMedia: { preview: { image: { url: "https://tienda.example/llavero.jpg" } } } },
  });
  assert.equal(availability(managed, 3).status, "READY_TO_SHIP");
  assert.equal(availability(managed, 4).status, "OUT_OF_STOCK");

  const unmanaged = toStoreVariant({ ...simple, manage_stock: false, stock_quantity: null, backorders: "yes" });
  assert.equal(unmanaged.inventoryQuantity, null);
  assert.equal(unmanaged.inventoryPolicy, "DENY", "backorders only mean something when stock is managed");
  assert.equal(availability(unmanaged, 50).status, "READY_TO_SHIP");

  const soldOut = toStoreVariant({ ...simple, stock_quantity: 0, stock_status: "outofstock" });
  assert.equal(soldOut.availableForSale, false);
  assert.equal(availability(soldOut, 1).status, "OUT_OF_STOCK");
  const unmanagedSoldOut = toStoreVariant({ ...simple, manage_stock: false, stock_quantity: null, stock_status: "outofstock" });
  assert.equal(availability(unmanagedSoldOut, 1).canPurchase, false);

  for (const backorders of ["yes", "notify"]) {
    const backorder = toStoreVariant({ ...simple, stock_quantity: 1, backorders });
    assert.equal(backorder.inventoryPolicy, "CONTINUE");
    assert.equal(availability(backorder, 1).status, "READY_TO_SHIP");
    assert.equal(availability(backorder, 2).status, "MADE_TO_ORDER");
  }
  const onBackorder = toStoreVariant({ ...simple, stock_quantity: -2, stock_status: "onbackorder", backorders: "yes" });
  assert.deepEqual([onBackorder.inventoryQuantity, onBackorder.inventoryPolicy, onBackorder.availableForSale], [-2, "CONTINUE", false]);
  assert.equal(availability(onBackorder, 1).status, "MADE_TO_ORDER");
  const unmanagedBackorder = toStoreVariant({ ...simple, manage_stock: false, stock_quantity: null, stock_status: "onbackorder" });
  assert.equal(availability(unmanagedBackorder, 1).status, "MADE_TO_ORDER", "a product the store marks as on backorder is not ready to ship");

  const variation = toStoreVariant(variable, variations[0]);
  assert.deepEqual([variation.id, variation.title, variation.sku, variation.price, variation.inventoryQuantity], ["gid://woocommerce/Variation/20/21", "Rojo / M", "POL-R-M", "15000", 2]);
  assert.equal(variation.product.id, "gid://woocommerce/Product/20");
  assert.equal(variation.product.featuredMedia?.preview?.image?.url, "https://tienda.example/polera-roja.jpg");
  assert.equal(toStoreVariant(variable, variations[1]).product.featuredMedia?.preview?.image?.url, "https://tienda.example/polera.jpg", "a variation without image shows its product's");

  // Stock counted on the product and shared by its variations.
  const parent = { ...variable, manage_stock: true, stock_quantity: 7, backorders: "notify" };
  const inherited = toStoreVariant(parent, { id: 24, price: "15000", manage_stock: "parent", stock_status: "instock", attributes: [] });
  assert.deepEqual([inherited.inventoryQuantity, inherited.inventoryPolicy, inherited.title, inherited.sku], [7, "CONTINUE", "#24", "POL"]);

  const hidden = toStoreVariant(draftProduct);
  assert.deepEqual([hidden.product.status, hidden.availableForSale], ["DRAFT", false]);
  assert.equal(toStoreVariant({ ...simple, price: "" }).availableForSale, false, "a product without a price cannot be sold");
});

test("searchVariants lists published simple products and the published variations of variable ones, up to the limit", async () => {
  const woo = await wooDouble();
  try {
    const found = await woo.client.searchVariants("", 10);
    assert.deepEqual(found.map((variant) => variant.id), ["gid://woocommerce/Product/11", "gid://woocommerce/Variation/20/21", "gid://woocommerce/Variation/20/22"]);
    const search = woo.requests.find((request) => request.path === "/products")!;
    assert.deepEqual([search.query.get("status"), search.query.get("per_page"), search.query.get("search")], ["publish", "10", null]);
    assert.equal(woo.requests.find((request) => request.path === "/products/20/variations")!.query.get("status"), "publish");

    assert.deepEqual((await woo.client.searchVariants("  polera ", 1)).map((variant) => variant.id), ["gid://woocommerce/Variation/20/21"]);
    assert.equal(woo.requests.at(-2)!.query.get("search"), "polera");
    assert.deepEqual(await woo.client.searchVariants("llavero", 0), []);
    assert.deepEqual((await woo.client.searchVariants("llavero", 5)).map((variant) => variant.product.title), ["Llavero lila"], "the draft and the grouped product are not offered");
    assert.equal(woo.count("GET", /^\/data\/currencies\/current$/), 1, "the store's currency is read once and remembered");
  } finally { await woo.close(); }
});

test("a query that matches no name is tried as an exact SKU, of a product or of a variation", async () => {
  const woo = await wooDouble();
  try {
    assert.deepEqual((await woo.client.searchVariants("LILA-1", 5)).map((variant) => variant.id), ["gid://woocommerce/Product/11"]);
    assert.deepEqual((await woo.client.searchVariants("POL-A-L", 5)).map((variant) => variant.id), ["gid://woocommerce/Variation/20/22"]);
    assert.deepEqual(await woo.client.searchVariants("POL-OCULTA", 5), [], "a private variation is not offered");
    assert.deepEqual(await woo.client.searchVariants("no-existe", 5), []);
  } finally { await woo.close(); }
});

test("getVariant reads a simple product or a variation, and answers null for what cannot be sold or does not exist", async () => {
  const woo = await wooDouble();
  try {
    assert.deepEqual(await woo.client.getVariant(wooVariantId(simple.id)), toStoreVariant(simple));
    assert.deepEqual(await woo.client.getVariant(wooVariantId(20, 22)), toStoreVariant(variable, variations[1]));
    assert.equal(await woo.client.getVariant(wooVariantId(20, 23)), null, "private variation");
    assert.equal(await woo.client.getVariant(wooVariantId(20)), null, "a variable product itself is not a variant");
    assert.equal(await woo.client.getVariant(wooVariantId(30)), null, "draft product");
    assert.equal(await woo.client.getVariant(wooVariantId(999)), null);
    assert.equal(await woo.client.getVariant(wooVariantId(20, 999)), null);
    assert.equal(await woo.client.getVariant(wooVariantId(11, 21)), null, "a variation asked under a product that is not its parent");
    const before = woo.requests.length;
    assert.equal(await woo.client.getVariant("gid://shopify/ProductVariant/1"), null);
    assert.equal(woo.requests.length, before, "an id of another platform never reaches the store");
  } finally { await woo.close(); }
});

test("a store that does not sell in CLP is refused before any price is shown", async () => {
  const woo = await wooDouble({ currency: "USD" });
  try {
    await assert.rejects(woo.client.searchVariants("llavero", 5), (error: unknown) => error instanceof WooCommerceCurrencyError && error.currency === "USD" && /sells in USD.*CLP/.test(error.message));
    await assert.rejects(woo.client.getVariant(wooVariantId(simple.id)), WooCommerceCurrencyError);
    assert.equal(woo.count("GET", /^\/products/), 0);
    assert.equal(woo.count("GET", /^\/data\/currencies\/current$/), 2, "a refusal is not remembered: the store may fix its currency");
  } finally { await woo.close(); }
});

test("an order that comes back in another currency is deleted and the quote refused", async () => {
  const woo = await wooDouble({ currency: "USD" });
  try {
    await assert.rejects(woo.client.createDraftOrder(draftInput("q-usd")), WooCommerceCurrencyError);
    assert.equal(woo.orders.size, 0, "nothing is left behind in the store");
    assert.equal(woo.requests.at(-1)!.method, "DELETE");
    assert.equal(woo.requests.at(-1)!.query.get("force"), "true");
  } finally { await woo.close(); }
});

test("createDraftOrder creates a pending, unpaid order tagged as Setareh's, and stock does not move", async () => {
  const woo = await wooDouble();
  try {
    const draft = await woo.client.createDraftOrder(draftInput("0c98f51e-e19f-4875-bf59-a49062dcf088", [{ variantId: wooVariantId(simple.id), quantity: 2 }, { variantId: wooVariantId(20, 21), quantity: 1 }], { shippingLine: { title: "Despacho Setareh", price: 3000 } }));
    assert.deepEqual(draft, { id: "gid://woocommerce/Order/501", name: "#501", invoiceUrl: null, status: "OPEN", totalPrice: "38000", currencyCode: "CLP" });
    const sent = woo.requests.find((request) => request.method === "POST")!;
    assert.equal(sent.path, "/orders");
    assert.equal(sent.body.status, "pending");
    assert.equal(sent.body.set_paid, false);
    assert.equal(sent.body.created_via, WOO_CREATED_VIA);
    assert.equal(sent.body.payment_method, WOO_PAYMENT_METHOD);
    assert.equal(sent.body.transaction_id, undefined);
    assert.deepEqual(sent.body.line_items, [{ product_id: 11, quantity: 2 }, { product_id: 20, variation_id: 21, quantity: 1 }]);
    assert.deepEqual(sent.body.shipping_lines, [{ method_id: "flat_rate", method_title: "Despacho Setareh", total: "3000" }]);
    assert.deepEqual(sent.body.shipping, { first_name: "Ana", last_name: "Rojas", address_1: "Pasaje Secreto 4321", address_2: "Depto 5", city: "Valparaíso", state: "VS", postcode: "2340000", country: "CL", phone: "+56 9 8765 4321" });
    assert.deepEqual(sent.body.billing, { ...sent.body.shipping, email: buyer.email });
    assert.deepEqual(sent.body.meta_data, [{ key: WOO_META_QUOTE_ID, value: "0c98f51e-e19f-4875-bf59-a49062dcf088" }, { key: WOO_META_TAGS, value: "setareh, q:0c98f51e-e19f-4875-bf59-a49062dcf088" }, { key: WOO_META_TEST, value: "no" }]);
    assert.match(sent.body.customer_note, /^Setareh quote 0c98f51e/);
    assert.doesNotMatch(sent.body.customer_note, /PRUEBA/);
    assert.equal(woo.products.get(simple.id)!.stock_quantity, 3);
    assert.equal(woo.variationsOf.get(20)![0].stock_quantity, 2);
    assert.deepEqual(await woo.client.getDraftOrder(draft.id), { ...draft, order: null });
  } finally { await woo.close(); }
});

test("a test purchase is marked on the order as a test that must not ship", async () => {
  const woo = await wooDouble();
  try {
    await woo.client.createDraftOrder(draftInput("q-test", undefined, { test: true }));
    const sent = woo.requests.find((request) => request.method === "POST")!;
    assert.match(sent.body.customer_note, /^PRUEBA · NO DESPACHAR\. .*USDC de testnet.*Setareh quote q-test/);
    assert.deepEqual(sent.body.meta_data.slice(1), [{ key: WOO_META_TAGS, value: `setareh, q:q-test, ${TEST_ORDER_TAG}` }, { key: WOO_META_TEST, value: "yes" }]);
    assert.equal(sent.body.shipping_lines, undefined);
  } finally { await woo.close(); }
});

test("createDraftOrder refuses ids of another platform and bad quantities before calling the store", async () => {
  const woo = await wooDouble();
  try {
    await assert.rejects(woo.client.createDraftOrder(draftInput("q", [{ variantId: "gid://shopify/ProductVariant/1", quantity: 1 }])), /not a WooCommerce variant id/);
    await assert.rejects(woo.client.createDraftOrder(draftInput("q", [{ variantId: wooVariantId(11), quantity: 0 }])), /Invalid quantity/);
    await assert.rejects(woo.client.createDraftOrder(draftInput("q", [])), /at least one item/);
    assert.equal(woo.requests.length, 0);
  } finally { await woo.close(); }
});

test("a store that answers a new order in a status other than pending is refused and the order cancelled", async () => {
  const woo = await wooDouble({ createStatus: "on-hold" });
  try {
    await assert.rejects(woo.client.createDraftOrder(draftInput("q-hold")), /as on-hold instead of pending/);
    assert.equal(woo.orders.get(501)!.status, "cancelled");
  } finally { await woo.close(); }
});

test("completeDraftOrder marks the order paid once: stock leaves then, and the same order is the paid one", async () => {
  const woo = await wooDouble();
  try {
    const draft = await woo.client.createDraftOrder(draftInput("q-pay"));
    const order = await woo.client.completeDraftOrder(draft.id);
    assert.deepEqual(order, { id: "gid://woocommerce/Order/501", name: "#501" });
    const update = woo.requests.find((request) => request.method === "PUT")!;
    assert.deepEqual(update.body, { set_paid: true, payment_method: WOO_PAYMENT_METHOD, payment_method_title: "USDC en Stellar (Setareh)" });
    assert.equal(woo.products.get(simple.id)!.stock_quantity, 1);
    assert.deepEqual(await woo.client.getDraftOrder(draft.id), { ...draft, status: "COMPLETED", order });
    // Completing again reads the paid order and changes nothing.
    assert.deepEqual(await woo.client.completeDraftOrder(draft.id), order);
    assert.equal(woo.count("PUT", /^\/orders\/501$/), 1);
    assert.equal(woo.products.get(simple.id)!.stock_quantity, 1);
  } finally { await woo.close(); }
});

test("a lost response to marking paid is not retried; getDraftOrder then shows the order as paid", async () => {
  const woo = await wooDouble();
  try {
    const draft = await woo.client.createDraftOrder(draftInput("q-lost"));
    woo.faults.push((request, response, apply) => json(response, 200, apply().body), appliedThenDropped);
    await assert.rejects(woo.client.completeDraftOrder(draft.id), WooCommerceTransientError);
    assert.equal(woo.count("PUT", /^\/orders\/501$/), 1, "the update is sent once");
    const reconciled = await woo.client.getDraftOrder(draft.id);
    assert.deepEqual(reconciled?.order, { id: draft.id, name: "#501" });
    assert.deepEqual(await woo.client.completeDraftOrder(draft.id), { id: draft.id, name: "#501" });
    assert.equal(woo.count("PUT", /^\/orders\/501$/), 1, "an order that is already paid is not updated again");
    assert.equal(woo.products.get(simple.id)!.stock_quantity, 1, "stock left once");
  } finally { await woo.close(); }
});

test("completeDraftOrder refuses an order it cannot pay: cancelled, missing, in the trash or not Setareh's", async () => {
  const woo = await wooDouble();
  try {
    const cancelled = await woo.client.createDraftOrder(draftInput("q-cancelled"));
    woo.orders.get(501)!.status = "cancelled";
    await assert.rejects(woo.client.completeDraftOrder(cancelled.id), /is cancelled and cannot be marked as paid/);
    woo.orders.get(501)!.status = "trash";
    await assert.rejects(woo.client.completeDraftOrder(cancelled.id), /no longer exists/);
    assert.equal(await woo.client.getDraftOrder(cancelled.id), null, "an order in the trash does not exist for a quote");
    await assert.rejects(woo.client.completeDraftOrder(wooOrderId(999)), /no longer exists/);
    const foreign = await woo.client.createDraftOrder(draftInput("q-foreign"));
    woo.orders.get(502)!.meta_data = [];
    await assert.rejects(woo.client.completeDraftOrder(foreign.id), /not created by Setareh/);
    await assert.rejects(woo.client.deleteDraftOrder(foreign.id), /not created by Setareh/);
    await assert.rejects(woo.client.completeDraftOrder("gid://shopify/DraftOrder/1"), /Not a WooCommerce order id/);
    assert.equal(woo.count("PUT", /^\/orders\//), 0);
    assert.equal(woo.count("DELETE", /^\/orders\//), 0);
    assert.equal(await woo.client.getDraftOrder(wooOrderId(999)), null);
  } finally { await woo.close(); }
});

test("attachPaymentEvidence stores the Stellar transaction as transaction id and meta data, and repeating it adds nothing", async () => {
  const woo = await wooDouble();
  try {
    const draft = await woo.client.createDraftOrder(draftInput("q-evidence"));
    const order = await woo.client.completeDraftOrder(draft.id);
    const evidence = { quoteId: "q-evidence", network: "stellar:testnet", asset: "USDC", transactionHash: "ab".repeat(32) };
    woo.faults.push(status(500));
    await woo.client.attachPaymentEvidence(order.id, evidence);
    await woo.client.attachPaymentEvidence(order.id, evidence);
    const updates = woo.requests.filter((request) => request.method === "PUT" && request.body.meta_data);
    assert.equal(updates.length, 3, "one failed attempt, its retry, and the repetition");
    assert.deepEqual(updates[0].body, { transaction_id: "ab".repeat(32), meta_data: [{ key: WOO_META_PAYMENT, value: JSON.stringify(evidence) }] });
    const stored = woo.orders.get(501)!;
    assert.equal(stored.transaction_id, "ab".repeat(32));
    assert.equal(stored.meta_data.filter((meta) => meta.key === WOO_META_PAYMENT).length, 1);
    assert.deepEqual(JSON.parse(String(stored.meta_data.find((meta) => meta.key === WOO_META_PAYMENT)!.value)), evidence);
    assert.equal(stored.status, "processing", "attaching evidence does not touch the status");

    await woo.client.attachPaymentEvidence(order.id, { quoteId: "q-evidence", network: "stellar:testnet", asset: "USDC" });
    assert.equal(woo.requests.at(-1)!.body.transaction_id, undefined, "without a hash the transaction id is left alone");
    assert.equal(JSON.parse(woo.requests.at(-1)!.body.meta_data[0].value).transactionHash, null);
    await assert.rejects(woo.client.attachPaymentEvidence(wooOrderId(999), evidence), /404/);
  } finally { await woo.close(); }
});

test("deleteDraftOrder removes an unpaid order for good, and never a paid one", async () => {
  const woo = await wooDouble();
  try {
    const unpaid = await woo.client.createDraftOrder(draftInput("q-delete"));
    await woo.client.deleteDraftOrder(unpaid.id);
    assert.equal(woo.orders.has(501), false);
    assert.equal(woo.requests.at(-1)!.query.get("force"), "true");
    assert.equal(await woo.client.getDraftOrder(unpaid.id), null);
    await woo.client.deleteDraftOrder(unpaid.id);
    assert.equal(woo.count("DELETE", /^\/orders\/501$/), 1, "an order that is already gone is not deleted again");

    const paid = await woo.client.createDraftOrder(draftInput("q-paid", [{ variantId: wooVariantId(simple.id), quantity: 1 }]));
    await woo.client.completeDraftOrder(paid.id);
    await assert.rejects(woo.client.deleteDraftOrder(paid.id), /already paid/);
    const held = await woo.client.createDraftOrder(draftInput("q-held", [{ variantId: wooVariantId(simple.id), quantity: 1 }]));
    woo.orders.get(503)!.status = "on-hold";
    await assert.rejects(woo.client.deleteDraftOrder(held.id), /is on-hold in WooCommerce/);
    assert.equal(woo.orders.size, 2);
  } finally { await woo.close(); }
});

test("a delete whose response is lost is retried and finds the order already gone", async () => {
  const woo = await wooDouble();
  try {
    const draft = await woo.client.createDraftOrder(draftInput("q-delete-lost"));
    woo.faults.push((request, response, apply) => json(response, 200, apply().body), appliedThenDropped);
    await woo.client.deleteDraftOrder(draft.id);
    assert.equal(woo.count("DELETE", /^\/orders\/501$/), 2);
    assert.equal(woo.orders.size, 0);
  } finally { await woo.close(); }
});

test("throttled reads back off and succeed within the retry budget", async () => {
  const woo = await wooDouble();
  try {
    const startedAt = Date.now();
    woo.faults.push((request, response, apply) => json(response, 200, apply().body), status(429), status(503));
    assert.equal((await woo.client.getVariant(wooVariantId(simple.id)))?.sku, "LILA-1");
    assert.equal(woo.count("GET", /^\/products\/11$/), 3);
    assert.ok(Date.now() - startedAt < 2_000, "Retry-After: 0 must not wait for the default backoff");
  } finally { await woo.close(); }
});

test("a read that keeps failing gives up after its retries with the transient error", async () => {
  const woo = await wooDouble();
  try {
    woo.faults.push(status(503), status(503), status(503));
    await assert.rejects(woo.client.getDraftOrder(wooOrderId(501)), (error: unknown) => error instanceof WooCommerceTransientError && /WooCommerce REST API error \(503\)/.test(error.message));
    assert.equal(woo.requests.length, 3, "one attempt plus two retries");
  } finally { await woo.close(); }
});

test("a hung call times out instead of holding the request open", async () => {
  const woo = await wooDouble({ timeoutMs: 150 });
  try {
    woo.faults.push(hang, hang, hang);
    await assert.rejects(woo.client.getDraftOrder(wooOrderId(501)), /timed out after 150 ms/);
    assert.equal(woo.requests.length, 3);
    woo.faults.push(hang);
    await assert.rejects(woo.client.createDraftOrder(draftInput("q-hang")), (error: unknown) => error instanceof WooCommerceTransientError && /timed out/.test(error.message));
    assert.equal(woo.count("POST", /^\/orders$/), 1, "a creation that timed out is not sent again");
  } finally { await woo.close(); }
});

test("creating an order and marking it paid are never retried, even on a 5xx or a 429", async () => {
  const woo = await wooDouble();
  try {
    woo.faults.push(status(502));
    await assert.rejects(woo.client.createDraftOrder(draftInput("q-502")), /502/);
    assert.equal(woo.count("POST", /^\/orders$/), 1);
    const draft = await woo.client.createDraftOrder(draftInput("q-ok"));
    woo.faults.push((request, response, apply) => json(response, 200, apply().body), status(429));
    await assert.rejects(woo.client.completeDraftOrder(draft.id), WooCommerceTransientError);
    assert.equal(woo.count("PUT", /^\/orders\//), 1);
    assert.equal(woo.orders.get(501)!.status, "pending");
  } finally { await woo.close(); }
});

test("a rejected key, a refused request, a redirect and a page that is not JSON are final: no retry", async () => {
  const woo = await wooDouble();
  try {
    woo.faults.push((_request, response) => json(response, 401, { code: "woocommerce_rest_cannot_view", message: "Sorry, you cannot list resources.", data: { status: 401 } }));
    await assert.rejects(woo.client.getDraftOrder(wooOrderId(501)), (error: unknown) => error instanceof WooCommerceApiError && error.httpStatus === 401 && /rejected Setareh's REST API key \(401\) on tienda\.example/.test(error.message) && !error.message.includes(consumerSecret));
    assert.equal(woo.requests.length, 1);

    woo.faults.push((_request, response) => { response.writeHead(301, { Location: "https://otra.example/wp-json/wc/v3/orders/501" }); response.end(); });
    await assert.rejects(woo.client.getDraftOrder(wooOrderId(501)), /answered with a redirect \(301\)/);
    assert.equal(woo.requests.length, 2, "the redirect is not followed");

    woo.faults.push((_request, response) => { response.writeHead(200, { "Content-Type": "text/html" }); response.end("<html>Mantenimiento</html>"); });
    await assert.rejects(woo.client.getDraftOrder(wooOrderId(501)), /did not answer with JSON/);
    woo.faults.push((_request, response) => { response.writeHead(404, { "Content-Type": "text/html" }); response.end("<html>Not Found</html>"); });
    await assert.rejects(woo.client.getDraftOrder(wooOrderId(501)), /404/, "a 404 that is not WooCommerce's is not read as 'the order does not exist'");
    assert.equal(woo.requests.length, 4);

    await assert.rejects(woo.client.createDraftOrder(draftInput("q-400", [{ variantId: wooVariantId(999), quantity: 1 }])), (error: unknown) => error instanceof WooCommerceApiError && error.httpStatus === 400 && error.code === "woocommerce_rest_invalid_product_id");
    assert.equal(woo.count("POST", /^\/orders$/), 1);
  } finally { await woo.close(); }
});

test("a store that is unreachable is a transient failure", async () => {
  const woo = await wooDouble();
  await woo.close();
  await assert.rejects(woo.client.getDraftOrder(wooOrderId(1)), (error: unknown) => error instanceof WooCommerceTransientError && /unreachable/.test(error.message));
});

test("logs carry the operation name and status only: no buyer data, no key, no order path", async () => {
  const lines: string[] = [];
  const restore = captureLogs((line) => lines.push(line));
  const woo = await wooDouble();
  try {
    const draft = await woo.client.createDraftOrder(draftInput("q-logs"));
    await woo.client.completeDraftOrder(draft.id);
    await woo.client.attachPaymentEvidence(draft.id, { quoteId: "q-logs", network: "stellar:testnet", asset: "USDC", transactionHash: "ef".repeat(32) });
    // WooCommerce quotes the buyer's email back in this error: its text must not reach the log.
    await assert.rejects(woo.client.createDraftOrder(draftInput("q-logs-2", [{ variantId: wooVariantId(999), quantity: 1 }])), /Invalid product ID/);
    woo.faults.push(status(401, {}));
    await assert.rejects(woo.client.getDraftOrder(draft.id), /401/);
  } finally { restore(); await woo.close(); }
  const entries = lines.map((line) => JSON.parse(line)).filter((entry) => entry.event === "woocommerce.call");
  assert.deepEqual(entries.map((entry) => [entry.level, entry.operation, entry.httpStatus]), [["info", "CreateOrder", 201], ["info", "GetOrder", 200], ["info", "MarkOrderPaid", 200], ["info", "AttachSetarehPayment", 200], ["warn", "CreateOrder", 400], ["warn", "GetOrder", 401]]);
  assert.equal(entries[4].errorCode, "woocommerce_rest_invalid_product_id");
  assert.equal(entries[4].message, undefined);
  const all = lines.join("\n");
  for (const secret of [buyer.email, "correo-privado", "Pasaje Secreto", "8765 4321", "Rojas", consumerSecret, consumerKey, Buffer.from(`${consumerKey}:${consumerSecret}`).toString("base64"), "/orders/"]) assert.ok(!all.includes(secret), `leaked ${secret.slice(0, 12)}`);
  for (const entry of entries) assert.deepEqual(Object.keys(entry).filter((key) => !["ts", "level", "event", "operation", "httpStatus", "attempt", "durationMs", "errorCode", "message", "correlationId"].includes(key)), []);
});

function paidQuote(draftId: string) {
  const directory = mkdtempSync(join(tmpdir(), "setareh-woo-"));
  const database = new SetarehDatabase(join(directory, "test.db"));
  database.upsertMerchant({ id: "tienda", name: "Tienda", shopDomain: "tienda.example", stellarRecipient: "GTEST" });
  const quote = database.createQuote({ id: "paid", merchantId: "tienda", status: "quoted", currencyShopify: "CLP", totalShopify: "20000", currencyPayment: "USDC", totalUsdc: "20.0000000", fxRate: "0.001", expiresAt: new Date(Date.now() + 60_000).toISOString(), shippingAddressJson: "{}", lineItemsJson: JSON.stringify([{ variantId: wooVariantId(simple.id), quantity: 2 }]), email: buyer.email, shopifyDraftOrderId: draftId, idempotencyKey: "quote:paid" });
  database.recordPaymentSettled({ quoteId: quote.id, network: "stellar:testnet", asset: "USDC", amount: "20.0000000", payTo: "GTEST", paymentPayloadHash: "payload", transactionHash: "cd".repeat(32), receipt: {} });
  const config = { databasePath: join(directory, "test.db"), merchantName: "Tienda", agentAuth: "off" as const, stellarNetwork: "stellar:testnet" as const, stellarAsset: "USDC", stellarMerchantAddress: "GTEST", facilitatorUrl: "https://example.test", maxQuoteUsdc: 30, quoteTtlMinutes: 10, usdcPerClp: 0.001 };
  return { database, quote, config, cleanup: () => { database.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test("through CommerceService: a paid quote becomes a paid WooCommerce order with the transaction on it", async () => {
  const woo = await wooDouble();
  const draft = await woo.client.createDraftOrder(draftInput("paid"));
  const run = paidQuote(draft.id);
  try {
    const service = new CommerceService(run.config, run.database, { clientFor: () => woo.client }, confirmingChain("GTEST", 200_000_000n));
    const placed = await service.placePaidOrder(run.quote.id, true);
    assert.equal(placed.status, "created");
    assert.deepEqual(placed.shopifyOrder, { id: draft.id, name: "#501" });
    assert.equal(woo.orders.get(501)!.status, "processing");
    assert.equal(woo.orders.get(501)!.transaction_id, "cd".repeat(32));
    assert.equal(woo.products.get(simple.id)!.stock_quantity, 1);
  } finally { run.cleanup(); await woo.close(); }
});

test("through CommerceService: the answer to marking paid is lost, the quote waits in manual_review, and reconciliation adopts the paid order without paying twice", async () => {
  const woo = await wooDouble();
  const draft = await woo.client.createDraftOrder(draftInput("paid"));
  const run = paidQuote(draft.id);
  try {
    const service = new CommerceService(run.config, run.database, { clientFor: () => woo.client }, confirmingChain("GTEST", 200_000_000n));
    // placePaidOrder reads the variant (currency, product), then the order, then updates it.
    const pass: typeof woo.faults[number] = (request, response, apply) => json(response, 200, apply().body);
    woo.faults.push(pass, pass, pass, appliedThenDropped);
    await assert.rejects(service.placePaidOrder(run.quote.id, true), /unreachable|timed out/);
    assert.equal(run.database.getQuote(run.quote.id)?.status, "manual_review");
    assert.equal(run.database.getOrderByQuote(run.quote.id), undefined);
    assert.equal(woo.orders.get(501)!.status, "processing", "the store did mark it paid");

    const reconciled = await service.reconcilePaidDraftOrder(run.quote.id);
    assert.equal(reconciled.status, "created");
    assert.deepEqual(reconciled.shopifyOrder, { id: draft.id, name: "#501" });
    assert.equal(run.database.getQuote(run.quote.id)?.status, "created");
    assert.equal(woo.count("PUT", /^\/orders\/501$/), 2, "one update marked it paid, one attached the evidence");
    assert.equal(woo.requests.filter((request) => request.method === "PUT" && request.body.set_paid === true).length, 1);
    assert.equal(woo.orders.get(501)!.transaction_id, "cd".repeat(32));
    assert.equal(woo.products.get(simple.id)!.stock_quantity, 1, "stock left once");
  } finally { run.cleanup(); await woo.close(); }
});
