import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { WooCommerceClient, type WooProduct, type WooVariation } from "./woocommerce.js";

/**
 * Test-only double of a WooCommerce store's REST API, with the fixtures its tests share. Excluded from the
 * production build. It lives here, and not in woocommerce.test.ts where it was written, so that other test
 * files can stand a store up without importing (and so re-running) that file's tests.
 */

// Built at runtime so the fixtures never look like real keys to secret scanners.
export const consumerKey = ["ck", "0123456789abcdef0123456789abcdef01234567"].join("_");
export const consumerSecret = ["cs", "fedcba9876543210fedcba9876543210fedcba98"].join("_");
export const buyer = { email: "comprador.real@correo-privado.cl", shippingAddress: { firstName: "Ana", lastName: "Rojas", address1: "Pasaje Secreto 4321", address2: "Depto 5", city: "Valparaíso", province: "VS", country: "CL", zip: "2340000", phone: "+56 9 8765 4321" } };

export type Recorded = { method: string; path: string; query: URLSearchParams; headers: IncomingMessage["headers"]; body: any; rawUrl: string };
export type Order = { id: number; number: string; status: string; currency: string; total: string; date_paid: string | null; transaction_id: string; created_via: string; payment_method: string; payment_method_title: string; customer_note: string; billing: any; shipping: any; line_items: any[]; shipping_lines: any[]; meta_data: Array<{ id: number; key: string; value: unknown }> };
export type Fault = (request: IncomingMessage, response: ServerResponse, apply: () => { status: number; body: unknown }) => void;

export const json = (response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
  response.writeHead(status, { "Content-Type": "application/json", ...headers });
  response.end(JSON.stringify(body));
};
const notFound = (code: string) => ({ status: 404, body: { code, message: "Invalid ID.", data: { status: 404 } } });

export const simple: WooProduct = { id: 11, name: "Llavero lila", slug: "llavero-lila", type: "simple", status: "publish", sku: "LILA-1", price: "10000", purchasable: true, manage_stock: true, stock_quantity: 3, stock_status: "instock", backorders: "no", images: [{ src: "https://tienda.example/llavero.jpg" }] };
export const variable: WooProduct = { id: 20, name: "Polera", slug: "polera", type: "variable", status: "publish", sku: "POL", price: "15000", purchasable: true, manage_stock: false, stock_quantity: null, stock_status: "instock", backorders: "no", images: [{ src: "https://tienda.example/polera.jpg" }] };
export const variations: WooVariation[] = [
  { id: 21, status: "publish", sku: "POL-R-M", price: "15000", purchasable: true, manage_stock: true, stock_quantity: 2, stock_status: "instock", backorders: "no", image: { src: "https://tienda.example/polera-roja.jpg" }, attributes: [{ name: "Color", option: "Rojo" }, { name: "Talla", option: "M" }] },
  { id: 22, status: "publish", sku: "POL-A-L", price: "16000", purchasable: true, manage_stock: true, stock_quantity: 0, stock_status: "onbackorder", backorders: "notify", image: null, attributes: [{ name: "Color", option: "Azul" }, { name: "Talla", option: "L" }] },
  { id: 23, status: "private", sku: "POL-OCULTA", price: "1", purchasable: true, manage_stock: false, stock_status: "instock", backorders: "no", attributes: [{ name: "Color", option: "Oculta" }] },
];
export const draftProduct: WooProduct = { id: 30, name: "Llavero en borrador", slug: "borrador", type: "simple", status: "draft", sku: "BORR", price: "5000", purchasable: true, manage_stock: false, stock_status: "onbackorder", backorders: "no" };
export const grouped: WooProduct = { id: 40, name: "Llavero pack", slug: "pack", type: "grouped", status: "publish", sku: "", price: "0", purchasable: true };

/**
 * A WooCommerce REST API that keeps products and orders in memory and behaves as the documentation says for
 * what the client uses: an order is created pending, `set_paid` only acts on an order that still needs
 * payment, stock leaves when the order is paid, a meta key that exists is replaced, DELETE needs `force`.
 * `faults` answer the next calls in its place (throttling, 5xx, hung or dropped responses).
 * `client` is one built for the double; `baseUrl` is where a store registered for a test must point.
 */
export async function wooDouble(options: { currency?: string; products?: WooProduct[]; timeoutMs?: number; createStatus?: string; onlyKey?: { consumerKey: string; consumerSecret: string } } = {}) {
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
      // With `onlyKey`, any other key is refused as WooCommerce refuses one it does not know; without it every key is accepted.
      const authorized = !options.onlyKey || request.headers.authorization === `Basic ${Buffer.from(`${options.onlyKey.consumerKey}:${options.onlyKey.consumerSecret}`).toString("base64")}`;
      const apply = () => !authorized ? { status: 401, body: { code: "woocommerce_rest_cannot_view", message: "Sorry, you cannot list resources.", data: { status: 401 } } }
        : url.pathname.startsWith("/wp-json/wc/v3/") ? route(recorded) : { status: 404, body: { code: "rest_no_route", message: "No route.", data: { status: 404 } } };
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
