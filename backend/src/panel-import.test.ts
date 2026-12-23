import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { importCatalog, parseCatalogCsv } from "./catalog-import.js";
import { SetarehDatabase } from "./db.js";
import { captureLogs } from "./log.js";
import { IMPORT_LIMITS, TEMPLATE_EXAMPLE, buildPreview, catalogFingerprint, catalogToCsv, parseImportFile, type ParsedImport } from "./panel-import.js";

/**
 * The file a store owner uploads in the panel: the three layouts it may come in, what each row becomes,
 * which rows are left out and why, and the comparison with the catalog that the owner confirms.
 */

/** Builds a CSV from a header and rows given as objects, so a sample reads like the export it imitates. */
function csv(header: string[], rows: Array<Record<string, string>>, delimiter = ",") {
  const field = (value: string) => (/[",;\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value);
  return [header, ...rows.map((row) => header.map((name) => row[name] ?? ""))].map((record) => record.map(field).join(delimiter)).join("\r\n");
}

const ok = (parsed: ParsedImport) => { assert.ok(parsed.ok, parsed.ok ? "" : parsed.message); return parsed; };
const bySku = (parsed: Extract<ParsedImport, { ok: true }>) => Object.fromEntries(parsed.rows.map((row) => [row.sku, row]));

// The header row of a product export from a Shopify admin, with the column names exports have carried for years.
const SHOPIFY_LEGACY = ["Handle", "Title", "Body (HTML)", "Vendor", "Product Category", "Type", "Tags", "Published", "Option1 Name", "Option1 Value", "Option2 Name", "Option2 Value", "Option3 Name", "Option3 Value", "Variant SKU", "Variant Grams", "Variant Inventory Tracker", "Variant Inventory Qty", "Variant Inventory Policy", "Variant Fulfillment Service", "Variant Price", "Variant Compare At Price", "Variant Requires Shipping", "Variant Taxable", "Variant Barcode", "Image Src", "Image Position", "Image Alt Text", "Gift Card", "SEO Title", "SEO Description", "Variant Image", "Variant Weight Unit", "Variant Tax Code", "Cost per item", "Status"];

const SHOPIFY_EXPORT = csv(SHOPIFY_LEGACY, [
  // A product with two options and three variants; the product's own data is only on its first row.
  { Handle: "polera-algodon", Title: "Polera de algodón", "Body (HTML)": '<p>Suave, "premium",\ncon dos líneas</p>', Vendor: "Feria", Published: "true", "Option1 Name": "Color", "Option1 Value": "Azul", "Option2 Name": "Talla", "Option2 Value": "M", "Variant SKU": "POL-AZ-M", "Variant Inventory Tracker": "shopify", "Variant Inventory Qty": "8", "Variant Inventory Policy": "deny", "Variant Price": "12990.00", "Image Src": "https://cdn.shopify.com/s/files/polera.jpg", "Image Position": "1", "Gift Card": "false", Status: "active" },
  { Handle: "polera-algodon", "Option1 Value": "Azul", "Option2 Value": "L", "Variant SKU": "POL-AZ-L", "Variant Inventory Tracker": "shopify", "Variant Inventory Qty": "-2", "Variant Inventory Policy": "continue", "Variant Price": "12990.00", "Variant Image": "https://cdn.shopify.com/s/files/polera-l.jpg" },
  { Handle: "polera-algodon", "Option1 Value": "Rojo", "Option2 Value": "M", "Variant SKU": "", "Variant Inventory Tracker": "shopify", "Variant Inventory Qty": "3", "Variant Inventory Policy": "deny", "Variant Price": "13990.00" },
  // One more picture of the same product: a row with nothing to sell.
  { Handle: "polera-algodon", "Image Src": "https://cdn.shopify.com/s/files/polera-2.jpg", "Image Position": "2" },
  // A single-variant product whose stock Shopify does not track.
  { Handle: "taza-greda", Title: "Taza de greda", Published: "true", "Option1 Name": "Title", "Option1 Value": "Default Title", "Variant SKU": "TAZA-01", "Variant Inventory Tracker": "", "Variant Inventory Qty": "0", "Variant Inventory Policy": "deny", "Variant Price": "7500.00", "Gift Card": "false", Status: "active" },
  // A draft, an archived one and one that is active but not published on the online store.
  { Handle: "borrador", Title: "Producto en borrador", Published: "false", "Option1 Name": "Title", "Option1 Value": "Default Title", "Variant SKU": "BORR-1", "Variant Inventory Tracker": "shopify", "Variant Inventory Qty": "1", "Variant Price": "1000.00", Status: "draft" },
  { Handle: "antiguo", Title: "Producto archivado", Published: "false", "Option1 Name": "Title", "Option1 Value": "Default Title", "Variant SKU": "ANT-1", "Variant Inventory Tracker": "shopify", "Variant Inventory Qty": "0", "Variant Price": "2000.00", Status: "archived" },
  { Handle: "solo-pos", Title: "Sólo en la feria", Published: "false", "Option1 Name": "Title", "Option1 Value": "Default Title", "Variant SKU": "POS-1", "Variant Inventory Tracker": "shopify", "Variant Inventory Qty": "4", "Variant Price": "3000.00", "Image Src": "no es una dirección", Status: "active" },
  // Rows that cannot be sold here: a gift card, a free product, one with no price, a repeated SKU.
  { Handle: "tarjeta", Title: "Tarjeta de regalo", Published: "true", "Option1 Name": "Denominación", "Option1 Value": "$10.000", "Variant SKU": "GIFT-10", "Variant Price": "10000.00", "Gift Card": "true", Status: "active" },
  { Handle: "tarjeta", "Option1 Value": "$20.000", "Variant SKU": "GIFT-20", "Variant Price": "20000.00" },
  { Handle: "muestra", Title: "Muestra gratis", Published: "true", "Option1 Name": "Title", "Option1 Value": "Default Title", "Variant SKU": "MUESTRA", "Variant Price": "0.00", Status: "active" },
  { Handle: "sin-precio", Title: "Sin precio", Published: "true", "Option1 Name": "Title", "Option1 Value": "Default Title", "Variant SKU": "SP-1", "Variant Price": "", Status: "active" },
  { Handle: "repetido", Title: "SKU repetido", Published: "true", "Option1 Name": "Title", "Option1 Value": "Default Title", "Variant SKU": "TAZA-01", "Variant Price": "100.00", Status: "active" },
]);

test("a Shopify export: variants by handle, prices like 12990.00, inventory, status, images and the rows that are not sellable", () => {
  const parsed = ok(parseImportFile(SHOPIFY_EXPORT));
  assert.equal(parsed.format, "shopify");
  const rows = bySku(parsed);
  assert.deepEqual(Object.keys(rows), ["POL-AZ-M", "POL-AZ-L", "polera-algodon-rojo-m", "TAZA-01", "BORR-1", "ANT-1", "POS-1"]);
  const { line: _line, notes: _notes, ...first } = rows["POL-AZ-M"];
  assert.deepEqual(first, { sku: "POL-AZ-M", product: "Polera de algodón", variant: "Azul / M", priceClp: 12990, stock: 8, policy: "DENY", imageUrl: "https://cdn.shopify.com/s/files/polera.jpg", status: "active" });
  assert.equal(rows["POL-AZ-M"].line, 2, "the row number a spreadsheet shows; the quoted description spans two lines and does not shift the count of rows");
  // A later row inherits the product's name, status and picture; its own variant image wins.
  assert.deepEqual([rows["POL-AZ-L"].product, rows["POL-AZ-L"].variant, rows["POL-AZ-L"].imageUrl, rows["POL-AZ-L"].policy], ["Polera de algodón", "Azul / L", "https://cdn.shopify.com/s/files/polera-l.jpg", "CONTINUE"]);
  assert.equal(rows["POL-AZ-L"].stock, 0, "Shopify's negative stock is not carried over");
  assert.match(rows["POL-AZ-L"].notes.join(" "), /stock negativo \(-2\)/);
  // A missing SKU is derived from the handle and the option values, and the preview says so.
  assert.deepEqual([rows["polera-algodon-rojo-m"].variant, rows["polera-algodon-rojo-m"].priceClp, rows["polera-algodon-rojo-m"].imageUrl], ["Rojo / M", 13990, "https://cdn.shopify.com/s/files/polera.jpg"]);
  assert.match(rows["polera-algodon-rojo-m"].notes.join(" "), /No tenía SKU: se le asignó polera-algodon-rojo-m/);
  assert.deepEqual([rows["TAZA-01"].variant, rows["TAZA-01"].stock], ["Default Title", null], "no inventory tracker means stock is not tracked");
  assert.deepEqual([rows["BORR-1"].status, rows["ANT-1"].status, rows["POS-1"].status], ["draft", "archived", "draft"]);
  assert.match(rows["POS-1"].notes.join(" "), /No está publicado/);
  assert.equal(rows["POS-1"].imageUrl, null);
  assert.match(rows["POS-1"].notes.join(" "), /imagen no es válida/);

  assert.deepEqual(parsed.skipped.map((issue) => [issue.line, issue.label]), [[10, "Tarjeta de regalo"]], "a gift card is reported once, not per denomination; the picture row is not reported at all");
  assert.deepEqual(parsed.errors.map((issue) => [issue.line, issue.label, issue.reason.split(/[.:]/)[0]]), [
    [12, "Muestra gratis", "El precio es 0"], [13, "Sin precio", "No tiene precio"], [14, "SKU repetido", "El SKU TAZA-01 está repetido"],
  ]);
  // Every SKU the file mentions, importable or not, counts as present: none of them is "missing from the file".
  for (const sku of ["GIFT-10", "MUESTRA", "SP-1", "TAZA-01"]) assert.ok(parsed.presentSkus.includes(sku), sku);

  // The same derivation on a second export of the same store gives the same SKU.
  assert.equal(bySku(ok(parseImportFile(SHOPIFY_EXPORT)))["polera-algodon-rojo-m"].sku, "polera-algodon-rojo-m");
});

test("a Shopify export with the column names the help centre documents today is read the same way", () => {
  const header = ["Title", "URL handle", "Description", "Vendor", "Published on online store", "Status", "SKU", "Option1 name", "Option1 value", "Option2 name", "Option2 value", "Price", "Compare-at price", "Inventory tracker", "Inventory quantity", "Continue selling when out of stock", "Product image URL", "Image position", "Variant image URL", "Gift card"];
  const parsed = ok(parseImportFile(csv(header, [
    { Title: "Polera de algodón", "URL handle": "polera-algodon", "Published on online store": "true", Status: "active", SKU: "POL-AZ-M", "Option1 name": "Color", "Option1 value": "Azul", Price: "12990.00", "Inventory tracker": "shopify", "Inventory quantity": "8", "Continue selling when out of stock": "deny", "Product image URL": "https://cdn.shopify.com/polera.jpg", "Gift card": "false" },
    { "URL handle": "polera-algodon", SKU: "POL-RO-M", "Option1 value": "Rojo", Price: "12990", "Inventory tracker": "shopify", "Inventory quantity": "", "Continue selling when out of stock": "continue", "Variant image URL": "https://cdn.shopify.com/roja.jpg" },
    { Title: "Taza", "URL handle": "taza", "Published on online store": "false", Status: "active", SKU: "", "Option1 name": "Title", "Option1 value": "Default Title", Price: "7500.00", "Inventory tracker": "" },
  ])));
  assert.equal(parsed.format, "shopify");
  assert.deepEqual(parsed.rows.map((row) => [row.sku, row.product, row.variant, row.priceClp, row.stock, row.policy, row.status, row.imageUrl]), [
    ["POL-AZ-M", "Polera de algodón", "Azul", 12990, 8, "DENY", "active", "https://cdn.shopify.com/polera.jpg"],
    ["POL-RO-M", "Polera de algodón", "Rojo", 12990, 0, "CONTINUE", "active", "https://cdn.shopify.com/roja.jpg"],
    ["taza", "Taza", "Default Title", 7500, null, "DENY", "draft", null],
  ]);
  assert.match(parsed.rows[1].notes.join(" "), /no trae la cantidad en stock/, "tracked with no quantity in the file: zero, and said");
  assert.deepEqual([parsed.errors, parsed.skipped], [[], []]);
});

const WOO_HEADER = ["ID", "Type", "SKU", "Name", "Published", "Is featured?", "Visibility in catalog", "Short description", "Description", "Date sale price starts", "Date sale price ends", "Tax status", "Tax class", "In stock?", "Stock", "Low stock amount", "Backorders allowed?", "Sold individually?", "Weight (kg)", "Allow customer reviews?", "Purchase note", "Sale price", "Regular price", "Categories", "Tags", "Shipping class", "Images", "Download limit", "Download expiry days", "Parent", "Grouped products", "Upsells", "Cross-sells", "External URL", "Button text", "Position", "Attribute 1 name", "Attribute 1 value(s)", "Attribute 1 visible", "Attribute 1 global", "Attribute 2 name", "Attribute 2 value(s)", "Attribute 2 visible", "Attribute 2 global"];

const WOO_ROWS: Array<Record<string, string>> = [
  // A variable product with a SKU; its variations name it by that SKU.
  { ID: "101", Type: "variable", SKU: "POLERA", Name: "Polera de algodón", Published: "1", "In stock?": "1", Stock: "", "Backorders allowed?": "0", "Regular price": "", Images: "https://tienda.cl/wp-content/polera.jpg, https://tienda.cl/wp-content/polera-2.jpg", "Attribute 1 name": "Color", "Attribute 1 value(s)": "Azul, Rojo", "Attribute 2 name": "Talla", "Attribute 2 value(s)": "M, L" },
  { ID: "102", Type: "variation", SKU: "POLERA-AZ-M", Name: "Polera de algodón - Azul, M", Published: "1", "In stock?": "1", Stock: "8", "Backorders allowed?": "0", "Regular price": "12990", Parent: "POLERA", "Attribute 1 name": "Color", "Attribute 1 value(s)": "Azul", "Attribute 2 name": "Talla", "Attribute 2 value(s)": "M" },
  { ID: "103", Type: "variation", SKU: "", Name: "Polera de algodón - Rojo, L", Published: "1", "In stock?": "1", Stock: "2", "Backorders allowed?": "notify", "Sale price": "9990", "Regular price": "12990", Images: "https://tienda.cl/wp-content/roja.jpg", Parent: "POLERA", "Attribute 1 name": "Color", "Attribute 1 value(s)": "Rojo", "Attribute 2 name": "Talla", "Attribute 2 value(s)": "L" },
  { ID: "104", Type: "variation", SKU: "POLERA-AZ-L", Name: "Polera de algodón - Azul, L", Published: "0", "In stock?": "0", Stock: "", "Regular price": "12990.00", Parent: "POLERA", "Attribute 1 value(s)": "Azul", "Attribute 2 value(s)": "L" },
  // A variable product without a SKU; its variation names it as id:<ID> and shares its stock.
  { ID: "200", Type: "variable", SKU: "", Name: "Gorro de lana", Published: "-1", "In stock?": "1", Stock: "5", "Regular price": "", "Attribute 1 name": "Color", "Attribute 1 value(s)": "Gris" },
  { ID: "201", Type: "variation", SKU: "GORRO-GRIS", Name: "Gorro de lana - Gris", Published: "1", "In stock?": "1", Stock: "parent", "Regular price": "8990", Parent: "id:200", "Attribute 1 value(s)": "Gris" },
  // Simple products: one plain, one on a dated sale, one without stock management.
  { ID: "300", Type: "simple", SKU: "TAZA-01", Name: "Taza de greda", Published: "1", "In stock?": "1", Stock: "", "Backorders allowed?": "0", "Regular price": "7500", Images: "https://tienda.cl/wp-content/taza.jpg" },
  { ID: "301", Type: "simple", SKU: "", Name: "Mate de calabaza", Published: "1", "In stock?": "1", Stock: "4", "Date sale price starts": "2026-12-24", "Date sale price ends": "2026-12-26", "Sale price": "5000", "Regular price": "6000" },
  // Not sellable here, or broken.
  { ID: "400", Type: "simple, virtual", SKU: "EBOOK", Name: "Libro digital", Published: "1", "Regular price": "3000" },
  { ID: "401", Type: "grouped", SKU: "PACK", Name: "Pack de tazas", Published: "1" },
  { ID: "402", Type: "external", SKU: "AFIL", Name: "Producto afiliado", Published: "1", "Regular price": "1000" },
  { ID: "403", Type: "variation", SKU: "HUERFANA", Name: "Variación huérfana", Published: "1", Stock: "1", "Regular price": "1000", Parent: "id:999" },
  { ID: "404", Type: "simple", SKU: "SIN-PRECIO", Name: "Sin precio", Published: "1", Stock: "1", "Regular price": "" },
  { ID: "405", Type: "variable", SKU: "VACIO", Name: "Variable sin variaciones", Published: "1" },
];

test("a WooCommerce export: variable parents with their variations, simple products, sale prices, stock and the rows that are not sellable", () => {
  const parsed = ok(parseImportFile(csv(WOO_HEADER, WOO_ROWS)));
  assert.equal(parsed.format, "woocommerce");
  assert.deepEqual(parsed.rows.map((row) => [row.sku, row.product, row.variant, row.priceClp, row.stock, row.policy, row.status]), [
    ["POLERA-AZ-M", "Polera de algodón", "Azul / M", 12990, 8, "DENY", "active"],
    ["WC-103", "Polera de algodón", "Rojo / L", 9990, 2, "CONTINUE", "active"],
    ["POLERA-AZ-L", "Polera de algodón", "Azul / L", 12990, 0, "DENY", "draft"],
    ["GORRO-GRIS", "Gorro de lana", "Gris", 8990, 5, "DENY", "draft"],
    ["TAZA-01", "Taza de greda", "Default Title", 7500, null, "DENY", "active"],
    ["WC-301", "Mate de calabaza", "Default Title", 6000, 4, "DENY", "active"],
  ]);
  const rows = bySku(parsed);
  // A variation without its own picture shows its parent's first one.
  assert.deepEqual([rows["POLERA-AZ-M"].imageUrl, rows["WC-103"].imageUrl, rows["TAZA-01"].imageUrl], ["https://tienda.cl/wp-content/polera.jpg", "https://tienda.cl/wp-content/roja.jpg", "https://tienda.cl/wp-content/taza.jpg"]);
  assert.match(rows["WC-103"].notes.join(" "), /No tenía SKU: se le asignó WC-103/);
  assert.match(rows["WC-103"].notes.join(" "), /se usó el precio rebajado \(el normal es 12990\)/);
  assert.match(rows["WC-301"].notes.join(" "), /oferta con fechas: se usó el precio normal/);
  assert.match(rows["POLERA-AZ-L"].notes.join(" "), /desactivada en WooCommerce/);
  assert.match(rows["POLERA-AZ-L"].notes.join(" "), /agotado/);
  assert.match(rows["GORRO-GRIS"].notes.join(" "), /producto principal no está publicado/);
  assert.match(rows["GORRO-GRIS"].notes.join(" "), /comparte el inventario/);

  assert.deepEqual(parsed.skipped.map((issue) => [issue.line, issue.label, issue.reason.split(":")[0]]), [
    [10, "Libro digital", "Es un producto virtual o descargable"], [11, "Pack de tazas", "Es un producto agrupado"], [12, "Producto afiliado", "Es un producto externo o afiliado"], [15, "Variable sin variaciones", "Es un producto con variaciones, pero sus variaciones no vienen en el archivo. Exporta de nuevo incluyendo las variaciones."],
  ]);
  assert.deepEqual(parsed.errors.map((issue) => [issue.line, issue.label]), [[13, "Variación huérfana"], [14, "Sin precio"]]);
  assert.match(parsed.errors[0].reason, /No encontramos en el archivo el producto al que pertenece esta variación \(id:999\)/);
});

test("a WooCommerce export from an admin in Spanish, separated by semicolons, is recognized too", () => {
  const header = ["ID", "Tipo", "SKU", "Nombre", "Publicado", "¿Existencias?", "Inventario", "¿Permitir reservas de productos sin existencias?", "Precio rebajado", "Precio normal", "Imágenes", "Superior", "Nombre del atributo 1", "Valor(es) del atributo 1"];
  const parsed = ok(parseImportFile(`\uFEFF${csv(header, [
    { ID: "10", Tipo: "variable", SKU: "MATE", Nombre: "Mate; de madera", Publicado: "1", "Nombre del atributo 1": "Tamaño", "Valor(es) del atributo 1": "Chico, Grande" },
    { ID: "11", Tipo: "variation", SKU: "MATE-CH", Nombre: "Mate; de madera - Chico", Publicado: "1", "¿Existencias?": "1", Inventario: "3", "Precio normal": "4990", Superior: "MATE", "Valor(es) del atributo 1": "Chico" },
    { ID: "12", Tipo: "simple", SKU: "BOMB-1", Nombre: "Bombilla", Publicado: "1", "¿Existencias?": "1", Inventario: "", "¿Permitir reservas de productos sin existencias?": "1", "Precio normal": "1990" },
  ], ";")}`));
  assert.equal(parsed.format, "woocommerce");
  assert.deepEqual(parsed.rows.map((row) => [row.sku, row.product, row.variant, row.priceClp, row.stock, row.policy]), [["MATE-CH", "Mate; de madera", "Chico", 4990, 3, "DENY"], ["BOMB-1", "Bombilla", "Default Title", 1990, null, "CONTINUE"]]);
});

test("Setareh's own template, the one the panel offers for download, and the export of a catalog read back", () => {
  const template = ok(parseImportFile(TEMPLATE_EXAMPLE));
  assert.equal(template.format, "setareh");
  assert.deepEqual(template.rows.map((row) => [row.sku, row.product, row.variant, row.priceClp, row.stock, row.policy, row.status]), [
    ["POLERA-AZUL-M", "Polera de algodón", "Azul / M", 12990, 8, "DENY", "active"], ["POLERA-AZUL-L", "Polera de algodón", "Azul / L", 12990, 3, "DENY", "active"], ["TAZA-GREDA", "Taza de greda", "Default Title", 7500, null, "CONTINUE", "active"],
  ]);

  const bad = ok(parseImportFile(["sku,product,variant,price_clp,stock,policy,image_url,status", "OK-1,Bueno,,1000,1,,,", ",Sin sku,,1000,1,,,", "S-1,Stock raro,,1000,uno,,,", "P-1,Política rara,,1000,1,MAYBE,,", "E-1,Estado raro,,1000,1,,,publicado", "OK-1,Repetido,,1000,1,,,", "G-1,Signo,,$5000,1,,,", "N-1,,,1000,1,,,"].join("\n")));
  assert.deepEqual(bad.rows.map((row) => row.sku), ["OK-1"]);
  assert.deepEqual(bad.errors.map((issue) => [issue.line, issue.reason.split(/[.:(]/)[0].trim()]), [
    [3, "Falta el SKU"], [4, "El stock debe ser un número entero, cero o más"], [5, "La columna policy acepta DENY"], [6, "La columna status acepta active, draft o archived"], [7, "El SKU OK-1 está repetido"], [8, "El precio no se entiende"], [9, "Falta el nombre del producto"],
  ]);

  // What the panel exports is what it imports: a round trip changes nothing.
  const directory = mkdtempSync(join(tmpdir(), "setareh-panel-import-"));
  const restoreLogs = captureLogs(() => undefined);
  const db = new SetarehDatabase(join(directory, "setareh.db"));
  try {
    db.createNativeMerchant({ id: "feria", name: "Feria" });
    assert.ok(importCatalog(db, "feria", ["sku,product,variant,price_clp,stock,policy,image_url,status", 'T-1,"Taza ""grande"", de greda",,12990,0,CONTINUE,https://img.example/t.png,draft', "G-1,Gato mago,Azul,5000,5,DENY,,active", "G-2,Gato mago,Rojo,5500,,DENY,,archived"].join("\n")).ok);
    const current = db.listNativeVariants("feria");
    const preview = buildPreview(ok(parseImportFile(catalogToCsv(current))), current);
    assert.deepEqual(preview.counts, { create: 0, change: 0, same: 3, stockDiffers: 0, errors: 0, skipped: 0, absent: 0 });
  } finally { db.close(); restoreLogs(); rmSync(directory, { recursive: true, force: true }); }
});

test("a file whose prices have decimals, thousands separators or another currency is refused whole, in words", () => {
  const template = (price: string) => `sku,product,variant,price_clp,stock\nA-1,Bueno,,1000,1\nB-1,Dudoso,,${price},1\n`;
  for (const price of ["9.99", "12.990", "1.299.000", "129,5"]) {
    const refused = parseImportFile(price.includes(",") ? template(`"${price}"`) : template(price));
    assert.equal(refused.ok, false, price);
    if (refused.ok) continue;
    assert.match(refused.message, /decimales o puntos de miles/);
    assert.match(refused.message, /No se importó nada/);
    assert.deepEqual(refused.details, [`Fila 3: Dudoso (${price})`]);
  }
  const dollars = parseImportFile(csv(SHOPIFY_LEGACY, [{ Handle: "mug", Title: "Mug", "Option1 Value": "Default Title", "Variant SKU": "MUG", "Variant Price": "24.95", Status: "active" }, { Handle: "cap", Title: "Cap", "Option1 Value": "Default Title", "Variant SKU": "CAP", "Variant Price": "19.00", Status: "active" }]));
  assert.equal(dollars.ok, false, "a store that sells in dollars is stopped by its first price with cents");
  const named = parseImportFile(template("USD 25"));
  assert.ok(!named.ok && /otra moneda/.test(named.message));
  // Whole numbers too small to be pesos are imported only past a warning.
  const cheap = ok(parseImportFile("sku,product,variant,price_clp,stock\nA-1,Mug,,25,1\nB-1,Cap,,19,1\nC-1,Bag,,40,1\n"));
  assert.match(cheap.warnings.join(" "), /muy bajos para ser pesos chilenos/);
  assert.deepEqual(ok(parseImportFile(template("12990.00"))).warnings, []);
});

test("a file that is not one of the three layouts, is empty, too large, broken or in the wrong encoding is refused with its reason", () => {
  const message = (text: string) => { const parsed = parseImportFile(text); assert.equal(parsed.ok, false); return parsed.ok ? "" : parsed.message; };
  assert.match(message("nombre,precio\nGato,5000\n"), /No reconocimos este archivo/);
  assert.match(message(""), /vacío/);
  assert.match(message("   \n"), /vacío/);
  assert.match(message("sku,product,variant,price_clp,stock\n"), /ningún producto/);
  assert.match(message('sku,product,variant,price_clp,stock\n"A-1,Gato,,5000,1\n'), /comillas sin cerrar o mal puestas cerca de la línea 2/);
  assert.match(message("sku,product,variant,price_clp,stock\nA-1,Cami\uFFFDn,,5000,1\n"), /UTF-8/);
  assert.match(message(`sku,product,variant,price_clp,stock\n${"A-1,Gato,,5000,1\n".repeat(IMPORT_LIMITS.maxRows + 1)}`), new RegExp(`el máximo es ${IMPORT_LIMITS.maxRows}`));
  assert.match(message(`sku,product,variant,price_clp,stock\nA-1,${"x".repeat(IMPORT_LIMITS.maxBytes)},,5000,1\n`), /demasiado grande/);
});

test("the preview says what is created, what changes from what to what, what stays, and what the file does not mention", () => {
  const directory = mkdtempSync(join(tmpdir(), "setareh-panel-preview-"));
  const restoreLogs = captureLogs(() => undefined);
  const db = new SetarehDatabase(join(directory, "setareh.db"));
  try {
    db.createNativeMerchant({ id: "feria", name: "Feria" });
    const header = "sku,product,variant,price_clp,stock,policy,image_url,status";
    assert.ok(importCatalog(db, "feria", [header, "G-1,Gato mago,Azul,5000,5,DENY,,active", "G-2,Gato mago,Rojo,5500,2,DENY,,active", "T-1,Taza,,7500,,DENY,,active", "V-1,Viejo,,900,1,DENY,,active", "P-1,Pausado,,900,1,DENY,,draft"].join("\n")).ok);
    const current = db.listNativeVariants("feria");
    const parsed = ok(parseImportFile([header, "G-1,Gato mago,Azul,6000,9,CONTINUE,https://img.example/g.png,active", "G-2,Gato mago,Rojo,5500,7,DENY,,active", "T-1,Taza,,7500,,DENY,,active", "N-1,Nuevo,,1200,4,DENY,,active", "X-1,Roto,,gratis,1,,,"].join("\n")));
    const preview = buildPreview(parsed, current, "catalogo.csv");
    assert.deepEqual(preview.counts, { create: 1, change: 1, same: 2, stockDiffers: 2, errors: 1, skipped: 0, absent: 1 });
    const item = (sku: string) => preview.items.find((candidate) => candidate.sku === sku)!;
    assert.deepEqual(item("G-1").changes, [{ what: "Precio", from: "$5.000", to: "$6.000" }, { what: "Sin stock", from: "No vender sin stock", to: "Vender aunque no haya stock" }, { what: "Imagen", from: "Sin imagen", to: "Con imagen" }]);
    assert.deepEqual(item("G-1").stock, { file: 9, current: 5, differs: true });
    assert.deepEqual([item("G-2").kind, item("G-2").stock], ["same", { file: 7, current: 2, differs: true }], "a different stock alone is not a change: the owner decides it at confirmation");
    assert.deepEqual([item("T-1").kind, item("T-1").stock.differs], ["same", false]);
    assert.deepEqual([item("N-1").kind, item("N-1").stock], ["create", { file: 4, differs: false }]);
    assert.deepEqual(preview.absent, [{ sku: "V-1", product: "Viejo", variant: "Default Title" }], "only active variants are listed as absent: a paused one has nothing left to pause, and a row with an error is still in the file");
    assert.deepEqual(preview.rows.map((row) => row.sku), ["G-1", "G-2", "T-1", "N-1"], "what will be written is the valid rows, and nothing else");
    assert.deepEqual(Object.keys(preview.rows[0]).sort(), ["imageUrl", "policy", "priceClp", "product", "sku", "status", "stock", "variant"]);

    // The fingerprint ignores stock (a sale must not void a preview) and notices everything else.
    const before = catalogFingerprint(current);
    db.setNativeStock("feria", "G-1", 1);
    assert.equal(catalogFingerprint(db.listNativeVariants("feria")), before);
    db.updatePanelVariant("feria", current.find((variant) => variant.sku === "G-1")!.id, { priceClp: 5001, stock: 1, status: "active" });
    assert.notEqual(catalogFingerprint(db.listNativeVariants("feria")), before);
  } finally { db.close(); restoreLogs(); rmSync(directory, { recursive: true, force: true }); }
});

test("a product that arrives as a draft or archived says in the preview that it will not be on sale", () => {
  const shopify = ["Handle,Title,Published,Option1 Name,Option1 Value,Variant SKU,Variant Inventory Tracker,Variant Inventory Qty,Variant Inventory Policy,Variant Price,Status",
    "poncho,Poncho,FALSE,Title,Default Title,PON-1,shopify,2,deny,59990.00,draft", "gorro,Gorro,TRUE,Title,Default Title,GOR-1,shopify,2,deny,9990.00,active", "viejo,Viejo,TRUE,Title,Default Title,VIE-1,shopify,2,deny,9990.00,archived"].join("\n");
  const notes = Object.fromEntries(buildPreview(ok(parseImportFile(shopify)), []).items.map((item) => [item.sku, item.notes.join(" ")]));
  assert.match(notes["PON-1"], /queda pausado/);
  assert.match(notes["VIE-1"], /queda archivado/);
  assert.equal(notes["GOR-1"], "");
});

test("the catalog download neutralizes names a spreadsheet would run as a formula, and both readers restore them", () => {
  const names = ["=HYPERLINK(1)", "+56 taza", "-20% gorro", "@casa", "'=ya citado", "L'Oca"];
  const variants = names.map((name, index) => ({ sku: `=S${index}`, productTitle: name, title: name, priceClp: 1000, stock: 1, policy: "DENY", imageUrl: null, status: "active" })) as unknown as Parameters<typeof catalogToCsv>[0];
  const csv = catalogToCsv(variants);
  for (const line of csv.replace("\uFEFF", "").trim().split("\r\n").slice(1)) for (const cell of line.split(",").slice(0, 3)) assert.doesNotMatch(cell, /^[=+\-@]/);
  const expected = names.map((name, index) => [`=S${index}`, name, name]);
  assert.deepEqual(ok(parseImportFile(csv)).rows.map((row) => [row.sku, row.product, row.variant]), expected);
  const cli = parseCatalogCsv(csv);
  assert.deepEqual(cli.errors, []);
  assert.deepEqual(cli.rows.map((row) => [row.sku, row.product, row.variant]), expected);
});

test("Shopify's inventory export is recognized as the wrong file, and the message names the right one", () => {
  const result = parseImportFile(["Handle,Title,Option1 Name,Option1 Value,SKU,Location,Committed (not editable),Available (not editable),On hand (current),On hand (new)", 'mate,Mate,Title,Default Title,"",Bodega,0,3,3,'].join("\n"));
  assert.ok(!result.ok);
  assert.match(result.message, /inventario/);
  assert.match(result.details.join(" "), /Productos.*Exportar/);
});
