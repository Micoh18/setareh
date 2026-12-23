import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SetarehDatabase, type NativeCatalogRow } from "./db.js";
import { captureLogs } from "./log.js";
import { NATIVE_DRAFT_PREFIX, NATIVE_ORDER_PREFIX, NativeStockError, NativeStore, createNativeDirectory } from "./native-store.js";
import { TEST_ORDER_TAG } from "./shopify.js";
import { NATIVE_VARIANT_PREFIX, composeDirectories, isVariantId } from "./store-platform.js";

/** A native store's own rules: catalog search, drafts that fix a price, and the completion that takes stock exactly once. */

const address = { address1: "Calle 1", city: "Temuco", country: "CL", zip: "4780000", firstName: "Ana", lastName: "Díaz" };
const row = (overrides: Partial<NativeCatalogRow> & Pick<NativeCatalogRow, "sku">): NativeCatalogRow => ({ product: "Gato mago", variant: "Default Title", priceClp: 5_000, stock: 5, policy: "DENY", imageUrl: null, status: "active", ...overrides });

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "setareh-native-store-"));
  const restoreLogs = captureLogs(() => undefined);
  const db = new SetarehDatabase(join(directory, "setareh.db"));
  db.createNativeMerchant({ id: "tienda-a", name: "Tienda A" });
  db.createNativeMerchant({ id: "tienda-b", name: "Tienda B" });
  const stores = createNativeDirectory(db);
  const a = stores.clientFor(db.getMerchant("tienda-a")!);
  const b = stores.clientFor(db.getMerchant("tienda-b")!);
  /** Imports rows into a store and answers each SKU's variant id. */
  const load = (merchantId: string, rows: NativeCatalogRow[]) => Object.fromEntries(db.importNativeCatalog(merchantId, rows).map((variant) => [variant.sku, variant.variantId]));
  const draft = (store: NativeStore, items: Array<{ variantId: string; quantity: number }>, extra: { shippingLine?: { title: string; price: number }; test?: boolean; quoteId?: string } = {}) =>
    store.createDraftOrder({ items, email: "buyer@example.com", shippingAddress: address, quoteId: extra.quoteId ?? "quote-1", shippingLine: extra.shippingLine, test: extra.test });
  const stockOf = (merchantId: string, sku: string) => db.listNativeVariants(merchantId).find((variant) => variant.sku === sku)!.stock;
  return { db, stores, a, b, load, draft, stockOf, close: () => { db.close(); restoreLogs(); rmSync(directory, { recursive: true, force: true }); } };
}

test("a native store is registered pending setup, with no payout address, under an id that cannot collide", () => {
  const run = fixture();
  try {
    const merchant = run.db.getMerchant("tienda-a")!;
    assert.deepEqual({ platform: merchant.platform, status: merchant.status, configuredBy: merchant.configuredBy, stellarRecipient: merchant.stellarRecipient, shopDomain: merchant.shopDomain, maxOrderUsdc: merchant.maxOrderUsdc },
      { platform: "native", status: "pending_setup", configuredBy: "owner", stellarRecipient: "", shopDomain: "tienda-a", maxOrderUsdc: null });
    assert.throws(() => run.db.createNativeMerchant({ id: "tienda-a", name: "Otra" }), /already registered/);
    run.db.registerInstalledMerchant("tienda-c.myshopify.com");
    assert.throws(() => run.db.createNativeMerchant({ id: "tienda-c", name: "Otra" }), /already registered/, "a Shopify store already has that id");
    for (const id of ["Tienda", "tienda_x", "tienda.myshopify.com", "-tienda", "tienda-", "", "tienda x"]) assert.throws(() => run.db.createNativeMerchant({ id, name: "Otra" }), /lowercase letters, digits and hyphens/, id);
    assert.equal(run.db.getMerchant("tienda-c")!.platform, "shopify", "the Shopify store was left as it was");
  } finally { run.close(); }
});

test("the directory serves native stores only, and composed with nothing else it refuses a Shopify store", () => {
  const run = fixture();
  try {
    const shopifyStore = run.db.registerInstalledMerchant("tienda-c.myshopify.com");
    assert.throws(() => run.stores.clientFor(shopifyStore), /not a native store/);
    const composed = composeDirectories({ native: run.stores });
    assert.equal(composed.clientFor(run.db.getMerchant("tienda-a")!).kind, "native");
    assert.equal(composed.clientFor(run.db.getMerchant("tienda-a")!), run.a, "one client per store");
    assert.throws(() => composed.clientFor(shopifyStore), /does not serve/);
  } finally { run.close(); }
});

test("search matches product title, variant title or SKU without regard to case, lists on an empty query, hides inactive rows and honours the limit", async () => {
  const run = fixture();
  try {
    run.load("tienda-a", [
      row({ sku: "GATO-AZUL", product: "Gato Mágico", variant: "Azul", imageUrl: "https://img.example/gato.png", stock: null }),
      row({ sku: "GATO-ROJO", product: "Gato Mágico", variant: "Rojo", priceClp: 6_000, stock: 0 }),
      row({ sku: "TAZA-01", product: "Taza de greda", policy: "CONTINUE", stock: 0 }),
      row({ sku: "VIEJO-01", product: "Gato descontinuado", status: "archived" }),
      row({ sku: "BORRADOR-01", product: "Gato en borrador", status: "draft" }),
    ]);
    const skus = async (query: string, limit = 10) => (await run.a.searchVariants(query, limit)).map((variant) => variant.sku);
    assert.deepEqual(await skus(""), ["GATO-AZUL", "GATO-ROJO", "TAZA-01"], "an empty query lists the active catalog");
    assert.deepEqual(await skus("gato"), ["GATO-AZUL", "GATO-ROJO"], "product title, any case; archived and draft rows are not offered");
    assert.deepEqual(await skus("MÁGICO"), ["GATO-AZUL", "GATO-ROJO"], "case-insensitive beyond ASCII");
    assert.deepEqual(await skus("rojo"), ["GATO-ROJO"], "variant title");
    assert.deepEqual(await skus("taza-01"), ["TAZA-01"], "SKU");
    assert.deepEqual(await skus("gato azul"), ["GATO-AZUL"], "every word must match");
    assert.deepEqual(await skus("perro"), []);
    assert.deepEqual(await skus("", 2), ["GATO-AZUL", "GATO-ROJO"], "limit");

    const [blue, red] = await run.a.searchVariants("gato", 10);
    assert.ok(blue.id.startsWith(NATIVE_VARIANT_PREFIX) && isVariantId(blue.id));
    assert.deepEqual({ price: blue.price, inventoryQuantity: blue.inventoryQuantity, availableForSale: blue.availableForSale, title: blue.title }, { price: "5000", inventoryQuantity: null, availableForSale: true, title: "Azul" }, "untracked stock is always for sale");
    assert.deepEqual(blue.product, { id: blue.product.id, title: "Gato Mágico", handle: "gato-magico", status: "ACTIVE", featuredMedia: { preview: { image: { url: "https://img.example/gato.png" } } } });
    assert.equal(red.product.id, blue.product.id, "rows sharing a product title are variants of one product");
    assert.equal(red.availableForSale, false, "DENY with no stock");
    assert.equal((await run.a.searchVariants("taza", 1))[0].availableForSale, true, "CONTINUE sells without stock");
  } finally { run.close(); }
});

test("getVariant answers an active variant of this store and nothing else", async () => {
  const run = fixture();
  try {
    const ids = run.load("tienda-a", [row({ sku: "A-1" }), row({ sku: "A-2", product: "Oculto", status: "draft", policy: "CONTINUE" })]);
    assert.equal((await run.a.getVariant(ids["A-1"]))?.sku, "A-1");
    assert.equal(await run.a.getVariant(ids["A-2"]), null, "an inactive variant is not sellable, whatever its policy");
    assert.equal(await run.a.getVariant(`${NATIVE_VARIANT_PREFIX}00000000-0000-4000-8000-000000000000`), null);
    assert.equal(await run.b.getVariant(ids["A-1"]), null, "another store's variant does not exist here");
  } finally { run.close(); }
});

test("a draft totals price × quantity plus shipping in CLP, is numbered per store and does not touch stock", async () => {
  const run = fixture();
  try {
    const ids = run.load("tienda-a", [row({ sku: "A-1", priceClp: 5_000, stock: 5 }), row({ sku: "A-2", product: "Taza", priceClp: 1_990, stock: 3 })]);
    const idsB = run.load("tienda-b", [row({ sku: "B-1" })]);
    const first = await run.draft(run.a, [{ variantId: ids["A-1"], quantity: 2 }, { variantId: ids["A-2"], quantity: 1 }], { shippingLine: { title: "Despacho", price: 3_500 } });
    assert.ok(first.id.startsWith(NATIVE_DRAFT_PREFIX));
    assert.deepEqual({ name: first.name, status: first.status, totalPrice: first.totalPrice, currencyCode: first.currencyCode, invoiceUrl: first.invoiceUrl }, { name: "#B1", status: "OPEN", totalPrice: "15490", currencyCode: "CLP", invoiceUrl: null });
    const second = await run.draft(run.a, [{ variantId: ids["A-1"], quantity: 1 }]);
    assert.deepEqual([second.name, second.totalPrice], ["#B2", "5000"], "no shipping line, no shipping");
    assert.equal((await run.draft(run.b, [{ variantId: idsB["B-1"], quantity: 1 }])).name, "#B1", "each store has its own series");
    assert.equal(run.stockOf("tienda-a", "A-1"), 5, "a draft reserves nothing");
    assert.equal(run.stockOf("tienda-a", "A-2"), 3);
    assert.deepEqual(await run.a.getDraftOrder(first.id), { ...first, order: null });
    assert.equal(await run.a.getDraftOrder(`${NATIVE_DRAFT_PREFIX}missing`), null);
  } finally { run.close(); }
});

test("a draft is refused for a variant that is unknown, inactive or another store's, and leaves nothing behind", async () => {
  const run = fixture();
  try {
    const ids = run.load("tienda-a", [row({ sku: "A-1" }), row({ sku: "A-2", product: "Archivado", status: "archived" })]);
    const idsB = run.load("tienda-b", [row({ sku: "B-1" })]);
    await assert.rejects(run.draft(run.a, [{ variantId: ids["A-1"], quantity: 1 }, { variantId: ids["A-2"], quantity: 1 }]), /not in this store's catalog/);
    await assert.rejects(run.draft(run.a, [{ variantId: idsB["B-1"], quantity: 1 }]), /not in this store's catalog/);
    await assert.rejects(run.draft(run.a, [{ variantId: `${NATIVE_VARIANT_PREFIX}nope`, quantity: 1 }]), /not in this store's catalog/);
    await assert.rejects(run.draft(run.a, [{ variantId: ids["A-1"], quantity: 0 }]), /Invalid quantity/);
    await assert.rejects(run.draft(run.a, [{ variantId: ids["A-1"], quantity: 1 }], { shippingLine: { title: "Despacho", price: 2_990.5 } }), /whole amount/);
    await assert.rejects(run.draft(run.a, []), /at least one item/);
    assert.equal((await run.draft(run.a, [{ variantId: ids["A-1"], quantity: 1 }])).name, "#B1", "the refused attempts used no draft number");
  } finally { run.close(); }
});

test("a draft keeps the price it was created with when the catalog price changes afterwards", async () => {
  const run = fixture();
  try {
    const ids = run.load("tienda-a", [row({ sku: "A-1", priceClp: 5_000 })]);
    const draft = await run.draft(run.a, [{ variantId: ids["A-1"], quantity: 2 }]);
    const again = run.load("tienda-a", [row({ sku: "A-1", priceClp: 9_000, product: "Gato mago (edición nueva)" })]);
    assert.equal(again["A-1"], ids["A-1"]);
    assert.equal((await run.a.getVariant(ids["A-1"]))?.price, "9000");
    assert.equal((await run.a.getDraftOrder(draft.id))?.totalPrice, "10000");
    const order = await run.a.completeDraftOrder(draft.id);
    const stored = run.a.getOrder(order.id)!;
    assert.equal(stored.totalPrice, "10000");
    assert.deepEqual(stored.items, [{ variantId: ids["A-1"], sku: "A-1", title: "Gato mago", quantity: 2, unitPriceClp: 5_000 }], "the item is the one that was quoted");
  } finally { run.close(); }
});

test("completing a draft takes every item out of stock once and names the order #S1001, #S1002… per store", async () => {
  const run = fixture();
  try {
    const ids = run.load("tienda-a", [row({ sku: "A-1", stock: 5 }), row({ sku: "A-2", product: "Sin control", stock: null }), row({ sku: "A-3", product: "Por encargo", stock: 1, policy: "CONTINUE" })]);
    const idsB = run.load("tienda-b", [row({ sku: "B-1", stock: 5 })]);
    const draft = await run.draft(run.a, [{ variantId: ids["A-1"], quantity: 2 }, { variantId: ids["A-2"], quantity: 4 }, { variantId: ids["A-3"], quantity: 3 }]);
    const order = await run.a.completeDraftOrder(draft.id);
    assert.ok(order.id.startsWith(NATIVE_ORDER_PREFIX));
    assert.equal(order.name, "#S1001");
    assert.equal(run.stockOf("tienda-a", "A-1"), 3);
    assert.equal(run.stockOf("tienda-a", "A-2"), null, "an untracked variant stays untracked");
    assert.equal(run.stockOf("tienda-a", "A-3"), -2, "CONTINUE sells past zero and the count shows what is owed");
    assert.deepEqual(await run.a.getDraftOrder(draft.id), { ...draft, status: "COMPLETED", order });

    // A retry after a lost response: the same order, no second decrement, no second order number.
    assert.deepEqual(await run.a.completeDraftOrder(draft.id), order);
    assert.deepEqual(await run.a.completeDraftOrder(draft.id), order);
    assert.equal(run.stockOf("tienda-a", "A-1"), 3);
    assert.equal(run.stockOf("tienda-a", "A-3"), -2);

    const next = await run.a.completeDraftOrder((await run.draft(run.a, [{ variantId: ids["A-1"], quantity: 1 }])).id);
    assert.equal(next.name, "#S1002");
    const other = await run.b.completeDraftOrder((await run.draft(run.b, [{ variantId: idsB["B-1"], quantity: 1 }])).id);
    assert.equal(other.name, "#S1001", "each store has its own order series");
    await assert.rejects(run.a.completeDraftOrder(`${NATIVE_DRAFT_PREFIX}missing`), /Draft not found/);
  } finally { run.close(); }
});

test("a DENY variant without enough stock refuses the completion and changes nothing, not even the order series", async () => {
  const run = fixture();
  try {
    const ids = run.load("tienda-a", [row({ sku: "A-1", stock: 5 }), row({ sku: "A-2", product: "Escaso", stock: 1 })]);
    const short = await run.draft(run.a, [{ variantId: ids["A-1"], quantity: 2 }, { variantId: ids["A-2"], quantity: 2 }]);
    await assert.rejects(run.a.completeDraftOrder(short.id), (error: unknown) => error instanceof NativeStockError && error.sku === "A-2" && error.requested === 2 && error.available === 1);
    assert.equal(run.stockOf("tienda-a", "A-1"), 5, "the first line was rolled back with the rest");
    assert.equal(run.stockOf("tienda-a", "A-2"), 1);
    assert.deepEqual(await run.a.getDraftOrder(short.id), { ...short, order: null }, "the draft is still open");

    // Two lines of one variant that only fit together if counted once.
    const doubled = await run.draft(run.a, [{ variantId: ids["A-1"], quantity: 3 }, { variantId: ids["A-1"], quantity: 3 }]);
    await assert.rejects(run.a.completeDraftOrder(doubled.id), NativeStockError);
    assert.equal(run.stockOf("tienda-a", "A-1"), 5);

    const fits = await run.draft(run.a, [{ variantId: ids["A-1"], quantity: 5 }]);
    assert.equal((await run.a.completeDraftOrder(fits.id)).name, "#S1001", "the failed attempts left no gap");
    assert.equal(run.stockOf("tienda-a", "A-1"), 0);

    // Stock arrives: the draft that was refused completes, with the next number.
    run.db.setNativeStock("tienda-a", "A-1", 2);
    run.db.setNativeStock("tienda-a", "A-2", 2);
    assert.equal((await run.a.completeDraftOrder(short.id)).name, "#S1002");
    assert.equal(run.stockOf("tienda-a", "A-2"), 0);
  } finally { run.close(); }
});

test("only an open draft can be deleted", async () => {
  const run = fixture();
  try {
    const ids = run.load("tienda-a", [row({ sku: "A-1" })]);
    const open = await run.draft(run.a, [{ variantId: ids["A-1"], quantity: 1 }]);
    await run.a.deleteDraftOrder(open.id);
    assert.equal(await run.a.getDraftOrder(open.id), null);
    await assert.rejects(run.a.deleteDraftOrder(open.id), /Draft not found/);

    const paid = await run.draft(run.a, [{ variantId: ids["A-1"], quantity: 1 }]);
    assert.equal(paid.name, "#B2", "a deleted draft's number is not handed out again");
    const order = await run.a.completeDraftOrder(paid.id);
    await assert.rejects(run.a.deleteDraftOrder(paid.id), /completed into an order/);
    assert.deepEqual((await run.a.getDraftOrder(paid.id))?.order, order);
  } finally { run.close(); }
});

test("payment evidence is stored on the order and repeating it is harmless", async () => {
  const run = fixture();
  try {
    const ids = run.load("tienda-a", [row({ sku: "A-1" })]);
    const order = await run.a.completeDraftOrder((await run.draft(run.a, [{ variantId: ids["A-1"], quantity: 1 }], { quoteId: "quote-9" })).id);
    assert.equal(run.a.getOrder(order.id)?.paymentEvidence, null);
    const evidence = { quoteId: "quote-9", network: "stellar:testnet", asset: "USDC", transactionHash: "ab".repeat(32) };
    await run.a.attachPaymentEvidence(order.id, evidence);
    await run.a.attachPaymentEvidence(order.id, evidence);
    assert.deepEqual(run.a.getOrder(order.id)?.paymentEvidence, evidence);
    await run.a.attachPaymentEvidence(order.id, { quoteId: "quote-9", network: "stellar:testnet", asset: "USDC" });
    assert.equal(run.a.getOrder(order.id)?.paymentEvidence?.transactionHash, null, "a missing hash is stored as none, as on Shopify");
    await assert.rejects(run.a.attachPaymentEvidence(`${NATIVE_ORDER_PREFIX}missing`, evidence), /Order not found/);
  } finally { run.close(); }
});

test("a test purchase is recognisable on the order, and a real one is not marked", async () => {
  const run = fixture();
  try {
    const ids = run.load("tienda-a", [row({ sku: "A-1" })]);
    const testOrder = run.a.getOrder((await run.a.completeDraftOrder((await run.draft(run.a, [{ variantId: ids["A-1"], quantity: 1 }], { test: true, quoteId: "quote-test" })).id)).id)!;
    assert.equal(testOrder.test, true);
    assert.match(testOrder.note, /^PRUEBA · NO DESPACHAR/);
    assert.ok(testOrder.tags.includes(TEST_ORDER_TAG));
    assert.ok(testOrder.tags.includes("q:quote-test"));
    assert.deepEqual({ email: testOrder.email, shippingAddress: testOrder.shippingAddress, shippingLine: testOrder.shippingLine }, { email: "buyer@example.com", shippingAddress: address, shippingLine: null });

    const realOrder = run.a.getOrder((await run.a.completeDraftOrder((await run.draft(run.a, [{ variantId: ids["A-1"], quantity: 1 }], { quoteId: "quote-real" })).id)).id)!;
    assert.equal(realOrder.test, false);
    assert.doesNotMatch(realOrder.note, /PRUEBA/);
    assert.ok(!realOrder.tags.includes(TEST_ORDER_TAG));
  } finally { run.close(); }
});

test("one store cannot read, complete, delete or annotate another store's drafts and orders", async () => {
  const run = fixture();
  try {
    const ids = run.load("tienda-a", [row({ sku: "SAME-SKU", stock: 5 })]);
    const idsB = run.load("tienda-b", [row({ sku: "SAME-SKU", stock: 9, priceClp: 7_000 })]);
    assert.notEqual(ids["SAME-SKU"], idsB["SAME-SKU"], "the same SKU in two stores is two variants");
    assert.deepEqual((await run.b.searchVariants("", 10)).map((variant) => variant.id), [idsB["SAME-SKU"]]);

    const draft = await run.draft(run.a, [{ variantId: ids["SAME-SKU"], quantity: 2 }]);
    assert.equal(await run.b.getDraftOrder(draft.id), null);
    await assert.rejects(run.b.completeDraftOrder(draft.id), /Draft not found/);
    await assert.rejects(run.b.deleteDraftOrder(draft.id), /Draft not found/);
    assert.equal((await run.a.getDraftOrder(draft.id))?.status, "OPEN", "store B's attempts changed nothing");

    const order = await run.a.completeDraftOrder(draft.id);
    await assert.rejects(run.b.attachPaymentEvidence(order.id, { quoteId: "quote-1", network: "stellar:testnet", asset: "USDC", transactionHash: "cd".repeat(32) }), /Order not found/);
    assert.equal(run.b.getOrder(order.id), null);
    assert.equal(run.a.getOrder(order.id)?.paymentEvidence, null);
    assert.equal(run.stockOf("tienda-a", "SAME-SKU"), 3);
    assert.equal(run.stockOf("tienda-b", "SAME-SKU"), 9, "store A's sale did not touch store B's stock");

    assert.equal(run.db.setNativeStock("tienda-b", "SAME-SKU", 1), true);
    assert.equal(run.stockOf("tienda-a", "SAME-SKU"), 3);
    assert.equal(run.db.setNativeStock("tienda-b", "ONLY-IN-A", 1), false);
  } finally { run.close(); }
});

test("no log line of a native purchase carries the buyer's email or address", async () => {
  const lines: string[] = [];
  const run = fixture();
  const restore = captureLogs((line) => lines.push(line));
  try {
    const ids = run.load("tienda-a", [row({ sku: "A-1" })]);
    const draft = await run.draft(run.a, [{ variantId: ids["A-1"], quantity: 1 }]);
    const order = await run.a.completeDraftOrder(draft.id);
    await run.a.attachPaymentEvidence(order.id, { quoteId: "quote-1", network: "stellar:testnet", asset: "USDC" });
    assert.ok(lines.some((line) => line.includes("native.order_created")), "the order is logged");
    for (const line of lines) assert.doesNotMatch(line, /buyer@example\.com|Calle 1|Temuco|Díaz/);
  } finally { restore(); run.close(); }
});
