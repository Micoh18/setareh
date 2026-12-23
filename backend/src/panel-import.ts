import { createHash } from "node:crypto";
import { guardFormula, parseCsv, unguardFormula } from "./catalog-import.js";
import type { NativeCatalogRow, NativeCatalogStatus, NativeInventoryPolicy, NativeVariantRecord } from "./db.js";
import { DEFAULT_VARIANT_TITLE } from "./native-store.js";
import type { StoredImportPayload } from "./panel-types.js";

/**
 * The file a store owner uploads in the panel. It is whatever their current store already exports, so three
 * layouts are read, told apart by the header row alone:
 *
 *   shopify       Shopify's product export. Both sets of column names: the ones the help centre documents
 *                 today ("URL handle", "Price", "Inventory quantity", ...) and the older ones Shopify still
 *                 accepts and many exports still carry ("Handle", "Variant Price", "Variant Inventory Qty").
 *   woocommerce   WooCommerce's product export ("Type", "Name", "Regular price", "Parent", ...), also with
 *                 the headers a store whose admin is in Spanish writes.
 *   setareh       Setareh's own template: sku,product,variant,price_clp,stock,policy,image_url,status.
 *
 * Unlike the operator's command, a row that cannot be imported does not refuse the file: a real export always
 * has a gift card, a draft without a price or a product nobody finished. Those rows are listed with their
 * reason and left out; the owner sees exactly what will and will not be written before confirming. What does
 * refuse the whole file is anything that makes every price doubtful: decimals, or another currency.
 *
 * Nothing here writes. `parseImportFile` turns text into rows, `buildPreview` compares them with the catalog.
 */

export type ImportFormat = "shopify" | "woocommerce" | "setareh";

export const IMPORT_FORMAT_NAMES: Record<ImportFormat, string> = { shopify: "Shopify", woocommerce: "WooCommerce", setareh: "Plantilla de Setareh" };

/** A catalog of a small store is far below both; they only bound what one request can make the service hold. */
export const IMPORT_LIMITS = { maxBytes: 2_000_000, maxRows: 5_000 };

export const TEMPLATE_HEADER = "sku,product,variant,price_clp,stock,policy,image_url,status";

/** A row of the file, by the number a spreadsheet shows for it (the header is row 1). */
export type ImportIssue = { line: number; label: string; reason: string };
export type ImportRow = NativeCatalogRow & { line: number; notes: string[] };

export type ParsedImport =
  | { ok: false; message: string; details: string[] }
  | { ok: true; format: ImportFormat; rows: ImportRow[]; errors: ImportIssue[]; skipped: ImportIssue[]; presentSkus: string[]; warnings: string[] };

/** Far above any real price or stock; it only stops a pasted phone number or barcode from becoming one. */
const MAX_AMOUNT = 1_000_000_000;

const clean = (value: string | undefined) => (value ?? "").trim().replace(/\s+/g, " ");

function slug(text: string) {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

/** A SKU for a row that has none, built only from what identifies the row in its own platform, so the next export gives the same one. */
function derivedSku(...parts: string[]) {
  const text = parts.map(slug).filter(Boolean).join("-") || "producto";
  return text.length <= 64 ? text : `${text.slice(0, 55)}-${createHash("sha256").update(text).digest("hex").slice(0, 8)}`;
}

export function formatClp(amount: number) {
  return `$${String(Math.round(amount)).replace(/\B(?=(\d{3})+(?!\d))/g, ".")}`;
}

/** Which character separates the fields: a spreadsheet set to Spanish writes ";" where others write ",". */
function delimiterOf(text: string) {
  const firstLine = text.slice(text.charCodeAt(0) === 0xfeff ? 1 : 0).split(/\r?\n/, 1)[0] ?? "";
  const count = (char: string) => firstLine.split(char).length - 1;
  const [commas, semicolons, tabs] = [count(","), count(";"), count("\t")];
  return semicolons > commas && semicolons >= tabs ? ";" : tabs > commas ? "\t" : ",";
}

type Price = { kind: "ok"; value: number } | { kind: "empty" } | { kind: "decimals" } | { kind: "currency" } | { kind: "invalid" };

/**
 * A price as an export writes it. "12990" and "12990.00" are 12 990 pesos. Anything with real decimals is not
 * read at all: "12.990" means twelve thousand in Chile and twelve point nine elsewhere, and "9.99" is not pesos.
 */
function readPrice(text: string): Price {
  const value = text.trim();
  if (!value) return { kind: "empty" };
  if (/usd|us\$|eur|€|£|gbp|mxn|ars|pen|brl/i.test(value)) return { kind: "currency" };
  if (/^\d+$/.test(value)) return { kind: "ok", value: Number(value) };
  if (/^\d+[.,]0+$/.test(value)) return { kind: "ok", value: Number(value.split(/[.,]/)[0]) };
  if (/^\d+([.,]\d+)+$/.test(value)) return { kind: "decimals" };
  return { kind: "invalid" };
}

/** What each layout hands over for one sellable row, before the checks every layout shares. */
type Candidate = {
  line: number; label: string; sku: string; product: string; variant: string; priceText: string;
  stock: number | null; policy: NativeInventoryPolicy; status: NativeCatalogStatus; imageText: string; notes: string[];
  /** Set by the layout when the row is already known not to be importable. */
  error?: string;
};

type Layout = { candidates: Candidate[]; errors: ImportIssue[]; skipped: ImportIssue[]; presentSkus: string[] };

/** Reads a header and gives access to cells by any of a column's names, whatever their case. */
function columnsOf(headerRecord: string[]) {
  const header = headerRecord.map((name) => clean(name).toLowerCase());
  const position = (...names: string[]) => { for (const name of names) { const index = header.indexOf(name); if (index >= 0) return index; } return -1; };
  return { header, position, has: (...names: string[]) => position(...names) >= 0 };
}

const cellAt = (record: string[], index: number) => (index >= 0 ? clean(record[index]) : "");
const truthy = (value: string) => /^(1|true|yes|sí|si|verdadero)$/i.test(value);

// ------------------------------------------------------------------------------------------- Setareh

const TEMPLATE_STATUSES: Record<string, NativeCatalogStatus> = { active: "active", activo: "active", "": "active", draft: "draft", pausado: "draft", archived: "archived", archivado: "archived" };

function readTemplate(records: string[][]): Layout {
  const columns = columnsOf(records[0]);
  const at = (name: string) => columns.position(name);
  const layout: Layout = { candidates: [], errors: [], skipped: [], presentSkus: [] };
  records.slice(1).forEach((record, offset) => {
    const line = offset + 2;
    if (record.every((value) => value.trim() === "")) return;
    const sku = unguardFormula(cellAt(record, at("sku")));
    const product = unguardFormula(cellAt(record, at("product")));
    if (sku) layout.presentSkus.push(sku);
    const candidate: Candidate = { line, label: product || sku || `Fila ${line}`, sku, product, variant: unguardFormula(cellAt(record, at("variant"))) || DEFAULT_VARIANT_TITLE, priceText: cellAt(record, at("price_clp")), stock: null, policy: "DENY", status: "active", imageText: cellAt(record, at("image_url")), notes: [] };
    if (!sku) candidate.error = "Falta el SKU (el código del producto).";
    const stockText = cellAt(record, at("stock"));
    if (stockText === "") candidate.stock = null;
    else if (/^\d+$/.test(stockText)) candidate.stock = Number(stockText);
    else candidate.error ??= "El stock debe ser un número entero, cero o más. Déjalo vacío si no controlas el stock de este producto.";
    const policy = cellAt(record, at("policy")).toUpperCase() || "DENY";
    if (policy === "DENY" || policy === "CONTINUE") candidate.policy = policy;
    else candidate.error ??= "La columna policy acepta DENY (no vender sin stock) o CONTINUE (vender por encargo).";
    const status = TEMPLATE_STATUSES[cellAt(record, at("status")).toLowerCase()];
    if (status) candidate.status = status;
    else candidate.error ??= "La columna status acepta active, draft o archived.";
    layout.candidates.push(candidate);
  });
  return layout;
}

// ------------------------------------------------------------------------------------------- Shopify

function readShopify(records: string[][]): Layout {
  const columns = columnsOf(records[0]);
  const at = {
    handle: columns.position("handle", "url handle"), title: columns.position("title"), sku: columns.position("variant sku", "sku"), price: columns.position("variant price", "price"),
    quantity: columns.position("variant inventory qty", "inventory quantity"), tracker: columns.position("variant inventory tracker", "inventory tracker"),
    policy: columns.position("variant inventory policy", "continue selling when out of stock"), image: columns.position("image src", "product image url"),
    variantImage: columns.position("variant image", "variant image url"), status: columns.position("status"), published: columns.position("published", "published on online store"), giftCard: columns.position("gift card"),
    options: [1, 2, 3].map((n) => columns.position(`option${n} value`)),
  };
  const layout: Layout = { candidates: [], errors: [], skipped: [], presentSkus: [] };
  const isVariantRow = (record: string[]) => cellAt(record, at.price) !== "" || cellAt(record, at.sku) !== "" || cellAt(record, at.options[0]) !== "";

  // A product's own data is written once, on its first row; the rows that follow only repeat the handle.
  type Product = { title: string; image: string; status: string; published: string; giftCard: boolean; variants: number };
  const products = new Map<string, Product>();
  records.slice(1).forEach((record) => {
    const handle = cellAt(record, at.handle);
    if (!handle) return;
    let product = products.get(handle);
    if (!product) { product = { title: cellAt(record, at.title), image: "", status: cellAt(record, at.status).toLowerCase(), published: cellAt(record, at.published).toLowerCase(), giftCard: truthy(cellAt(record, at.giftCard)), variants: 0 }; products.set(handle, product); }
    if (!product.title) product.title = cellAt(record, at.title);
    if (!product.image) product.image = cellAt(record, at.image);
    if (isVariantRow(record)) product.variants += 1;
  });

  const giftCardsReported = new Set<string>();
  records.slice(1).forEach((record, offset) => {
    const line = offset + 2;
    if (record.every((value) => value.trim() === "")) return;
    const handle = cellAt(record, at.handle);
    if (!handle) { layout.errors.push({ line, label: `Fila ${line}`, reason: "La fila no dice a qué producto pertenece (la columna Handle está vacía)." }); return; }
    // A row with only a handle and an image is one more picture of the product, not something to sell.
    if (!isVariantRow(record)) return;
    const product = products.get(handle)!;
    const options = at.options.map((index) => cellAt(record, index)).filter(Boolean);
    const variant = options.length === 0 || (options.length === 1 && options[0] === DEFAULT_VARIANT_TITLE) ? DEFAULT_VARIANT_TITLE : options.join(" / ");
    const ownSku = cellAt(record, at.sku);
    const sku = ownSku || derivedSku(handle, product.variants > 1 && variant !== DEFAULT_VARIANT_TITLE ? variant : "");
    layout.presentSkus.push(sku);
    const label = variant === DEFAULT_VARIANT_TITLE ? product.title || handle : `${product.title || handle} · ${variant}`;
    if (product.giftCard) {
      if (!giftCardsReported.has(handle)) layout.skipped.push({ line, label: product.title || handle, reason: "Es una tarjeta de regalo: no se vende por este canal." });
      giftCardsReported.add(handle);
      return;
    }
    const notes: string[] = [];
    if (!ownSku) notes.push(`No tenía SKU: se le asignó ${sku}.`);

    let stock: number | null = null;
    const tracker = cellAt(record, at.tracker);
    if (tracker) {
      const quantity = cellAt(record, at.quantity);
      if (/^-?\d+$/.test(quantity)) {
        stock = Math.max(0, Number(quantity));
        if (Number(quantity) < 0) notes.push(`Shopify indicaba stock negativo (${quantity}): quedó en 0.`);
      } else {
        stock = 0;
        notes.push("El archivo no trae la cantidad en stock de este producto: quedó en 0. Corrígela después de importar.");
      }
    }
    const policyText = cellAt(record, at.policy).toLowerCase();
    const policy: NativeInventoryPolicy = policyText === "continue" || policyText === "true" ? "CONTINUE" : "DENY";

    let status: NativeCatalogStatus = product.status === "archived" ? "archived" : product.status === "draft" ? "draft" : "active";
    if (product.status && !["active", "draft", "archived"].includes(product.status)) { status = "draft"; notes.push(`Su estado en Shopify es "${product.status}": queda pausado.`); }
    if (status === "active" && product.published === "false") { status = "draft"; notes.push("No está publicado en tu tienda online: queda pausado. Puedes activarlo después."); }

    layout.candidates.push({
      line, label, sku, product: product.title, variant, priceText: cellAt(record, at.price), stock, policy, status, imageText: cellAt(record, at.variantImage) || product.image, notes,
      ...(product.title ? {} : { error: "El producto no tiene nombre (la columna Title está vacía en su primera fila)." }),
    });
  });
  return layout;
}

// --------------------------------------------------------------------------------------- WooCommerce

function readWooCommerce(records: string[][]): Layout {
  const columns = columnsOf(records[0]);
  const at = {
    id: columns.position("id"), type: columns.position("type", "tipo"), sku: columns.position("sku"), name: columns.position("name", "nombre"), published: columns.position("published", "publicado"),
    inStock: columns.position("in stock?", "¿existencias?", "¿hay existencias?"), stock: columns.position("stock", "inventario", "existencias"),
    backorders: columns.position("backorders allowed?", "¿permitir reservas de productos sin existencias?", "¿permitir reservas?"),
    salePrice: columns.position("sale price", "precio rebajado"), regularPrice: columns.position("regular price", "precio normal"),
    saleStarts: columns.position("date sale price starts", "día en que empieza el precio rebajado"), saleEnds: columns.position("date sale price ends", "día en que termina el precio rebajado"),
    images: columns.position("images", "imágenes"), parent: columns.position("parent", "superior"),
  };
  // "Attribute 1 value(s)", "Attribute 2 value(s)", ... in their own order.
  const attributeValues = columns.header.map((name, index) => ({ match: /^attribute (\d+) value\(s\)$/.exec(name) ?? /^valor\(es\) del atributo (\d+)$/.exec(name), index }))
    .filter((column) => column.match).sort((a, b) => Number(a.match![1]) - Number(b.match![1])).map((column) => column.index);
  const layout: Layout = { candidates: [], errors: [], skipped: [], presentSkus: [] };
  const typesOf = (record: string[]) => cellAt(record, at.type).toLowerCase().split(",").map((type) => type.trim()).filter(Boolean);
  const firstImage = (record: string[]) => cellAt(record, at.images).split(",")[0]?.trim() ?? "";
  const published = (record: string[]) => { const value = cellAt(record, at.published).toLowerCase(); return at.published < 0 || value === "1" || value === "true"; };

  // A variation names its parent by SKU or as "id:123"; both are indexed before any variation is read.
  type Parent = { line: number; name: string; sku: string; image: string; published: boolean; stock: string; variations: number };
  const parents = new Map<string, Parent>();
  records.slice(1).forEach((record, offset) => {
    if (!typesOf(record).includes("variable")) return;
    const parent: Parent = { line: offset + 2, name: cellAt(record, at.name), sku: cellAt(record, at.sku), image: firstImage(record), published: published(record), stock: cellAt(record, at.stock), variations: 0 };
    const id = cellAt(record, at.id);
    if (id) parents.set(`id:${id}`, parent);
    if (parent.sku) parents.set(parent.sku, parent);
  });

  records.slice(1).forEach((record, offset) => {
    const line = offset + 2;
    if (record.every((value) => value.trim() === "")) return;
    const types = typesOf(record);
    const name = cellAt(record, at.name);
    const id = cellAt(record, at.id);
    const ownSku = cellAt(record, at.sku);
    if (types.includes("variable")) return;
    if (types.includes("grouped") || types.includes("external")) { layout.skipped.push({ line, label: name || `Fila ${line}`, reason: types.includes("grouped") ? "Es un producto agrupado: se importan los productos que lo componen, no el grupo." : "Es un producto externo o afiliado: se vende en otro sitio." }); return; }
    if (types.includes("virtual") || types.includes("downloadable")) { layout.skipped.push({ line, label: name || `Fila ${line}`, reason: "Es un producto virtual o descargable: por este canal sólo se venden productos que se despachan." }); return; }
    const variation = types.includes("variation");
    if (!variation && !types.includes("simple")) { layout.skipped.push({ line, label: name || `Fila ${line}`, reason: types.length ? `Es de un tipo que no se puede importar (${types.join(", ")}).` : "No indica qué tipo de producto es (columna Type)." }); return; }

    const notes: string[] = [];
    let product = name;
    let variant = DEFAULT_VARIANT_TITLE;
    let parent: Parent | undefined;
    let error: string | undefined;
    if (variation) {
      const reference = cellAt(record, at.parent);
      parent = parents.get(reference);
      if (!parent) error = reference ? `No encontramos en el archivo el producto al que pertenece esta variación (${reference}). Exporta también el producto principal.` : "Es una variación, pero no dice de qué producto (columna Parent vacía).";
      else {
        parent.variations += 1;
        product = parent.name;
        // "One value per variation"; an empty one means "any" and adds nothing to the name.
        const values = attributeValues.map((index) => cellAt(record, index).split(",")[0]?.trim() ?? "").filter(Boolean);
        const fromName = name.startsWith(`${parent.name} - `) ? name.slice(parent.name.length + 3) : "";
        variant = values.join(" / ") || fromName || DEFAULT_VARIANT_TITLE;
      }
    }
    const sku = ownSku || (id ? `WC-${id}` : derivedSku(product, variant === DEFAULT_VARIANT_TITLE ? "" : variant));
    layout.presentSkus.push(sku);
    if (!ownSku) notes.push(`No tenía SKU: se le asignó ${sku}.`);
    if (!product) error ??= "El producto no tiene nombre (columna Name vacía).";

    const sale = cellAt(record, at.salePrice);
    const regular = cellAt(record, at.regularPrice);
    let priceText = regular;
    if (sale && sale !== regular) {
      if (cellAt(record, at.saleStarts) || cellAt(record, at.saleEnds)) notes.push("Tiene una oferta con fechas: se usó el precio normal. Cambia el precio a mano mientras dure la oferta.");
      else { priceText = sale; notes.push(`Está en oferta: se usó el precio rebajado${regular ? ` (el normal es ${regular})` : ""}.`); }
    }

    let stock: number | null = null;
    // "parent": the variation has no stock of its own and draws on its parent's.
    const shared = cellAt(record, at.stock).toLowerCase() === "parent";
    const stockCell = shared ? parent?.stock ?? "" : cellAt(record, at.stock);
    if (shared) notes.push("En WooCommerce comparte el inventario con su producto principal: aquí cada variación lleva su propio stock, y todas quedaron con el total. Revísalo después de importar.");
    if (/^-?\d+([.,]0+)?$/.test(stockCell)) {
      stock = Math.max(0, parseInt(stockCell, 10));
      if (parseInt(stockCell, 10) < 0) notes.push(`WooCommerce indicaba stock negativo (${stockCell}): quedó en 0.`);
    } else if (stockCell !== "") error ??= `El stock no es un número entero (${stockCell}).`;
    else if (cellAt(record, at.inStock) === "0") { stock = 0; notes.push("Figura como agotado en WooCommerce: quedó con stock 0."); }
    const backorders = cellAt(record, at.backorders).toLowerCase();
    const policy: NativeInventoryPolicy = backorders === "1" || backorders === "notify" || backorders === "true" ? "CONTINUE" : "DENY";

    let status: NativeCatalogStatus = "active";
    if (!published(record)) { status = "draft"; notes.push(variation ? "Esta variación está desactivada en WooCommerce: queda pausada." : "No está publicado en WooCommerce: queda pausado."); }
    else if (parent && !parent.published) { status = "draft"; notes.push("Su producto principal no está publicado en WooCommerce: queda pausado."); }

    layout.candidates.push({ line, label: variant === DEFAULT_VARIANT_TITLE ? product || `Fila ${line}` : `${product} · ${variant}`, sku, product, variant, priceText, stock, policy, status, imageText: firstImage(record) || parent?.image || "", notes, ...(error ? { error } : {}) });
  });
  for (const parent of new Set(parents.values())) if (parent.variations === 0) layout.skipped.push({ line: parent.line, label: parent.name || `Fila ${parent.line}`, reason: "Es un producto con variaciones, pero sus variaciones no vienen en el archivo. Exporta de nuevo incluyendo las variaciones." });
  layout.skipped.sort((a, b) => a.line - b.line);
  return layout;
}

// ---------------------------------------------------------------------------------------------- shared

const UNRECOGNIZED = "No reconocimos este archivo. Sirve la exportación de productos de Shopify, la de WooCommerce o la plantilla de Setareh, siempre en formato CSV.";

function detectFormat(headerRecord: string[]): ImportFormat | undefined {
  const columns = columnsOf(headerRecord);
  if (columns.has("sku") && columns.has("product") && columns.has("price_clp")) return "setareh";
  if (columns.has("handle", "url handle") && columns.has("title") && columns.has("variant price", "price")) return "shopify";
  if (columns.has("type", "tipo") && columns.has("name", "nombre") && columns.has("regular price", "precio normal")) return "woocommerce";
  return undefined;
}

/** Reads an uploaded file into the rows that can be imported and the ones that cannot, each with its reason. */
export function parseImportFile(text: string): ParsedImport {
  const stop = (message: string, details: string[] = []): ParsedImport => ({ ok: false, message, details });
  if (Buffer.byteLength(text, "utf8") > IMPORT_LIMITS.maxBytes) return stop(`El archivo es demasiado grande (el máximo es ${Math.round(IMPORT_LIMITS.maxBytes / 1_000_000)} MB). Si exportaste las descripciones completas, exporta sólo una parte de los productos a la vez.`);
  if (!text.trim()) return stop("El archivo está vacío.");
  // The mark a wrong text encoding leaves behind: names with accents would be stored broken.
  if (text.includes("\uFFFD")) return stop("El archivo no está guardado como texto UTF-8 y las letras con acento se leerían mal. Vuelve a exportarlo, o en tu planilla elige «Guardar como → CSV UTF-8».");
  let records: string[][];
  try {
    records = parseCsv(text, delimiterOf(text));
  } catch (error) {
    const line = /Line (\d+)/.exec(error instanceof Error ? error.message : "")?.[1];
    return stop(`El archivo no se pudo leer como CSV${line ? `: hay unas comillas sin cerrar o mal puestas cerca de la línea ${line}` : ""}. Vuelve a exportarlo sin modificarlo.`);
  }
  if (records.length === 0) return stop("El archivo está vacío.");
  if (records.length - 1 > IMPORT_LIMITS.maxRows) return stop(`El archivo tiene ${records.length - 1} filas y el máximo es ${IMPORT_LIMITS.maxRows}. Impórtalo en partes.`);
  const format = detectFormat(records[0]);
  // Shopify's other export, one menu away from the right one: it has the stock but no prices.
  const header = records[0].map((name) => name.trim().toLowerCase());
  if (!format && header.includes("handle") && header.some((name) => name.startsWith("on hand") || name.startsWith("available"))) {
    return stop("Este es el archivo de inventario de Shopify: trae el stock, pero no los precios. Necesitamos el de productos.", ["En el administrador de Shopify entra a Productos, presiona Exportar y sube ese archivo: trae los precios y también el stock."]);
  }
  if (!format) return stop(UNRECOGNIZED, [`La primera fila del archivo debe ser la de los nombres de columna. La plantilla de Setareh usa: ${TEMPLATE_HEADER}.`]);
  const layout = format === "shopify" ? readShopify(records) : format === "woocommerce" ? readWooCommerce(records) : readTemplate(records);

  const rows: ImportRow[] = [];
  const errors: ImportIssue[] = [...layout.errors];
  const decimals: ImportIssue[] = [];
  const foreign: ImportIssue[] = [];
  const lineOfSku = new Map<string, number>();
  for (const candidate of layout.candidates) {
    const fail = (reason: string) => { errors.push({ line: candidate.line, label: candidate.label, reason }); };
    const price = readPrice(candidate.priceText);
    // Collected before anything else: one such price refuses the file, whatever else is wrong with the row.
    if (price.kind === "decimals") decimals.push({ line: candidate.line, label: candidate.label, reason: candidate.priceText });
    if (price.kind === "currency") foreign.push({ line: candidate.line, label: candidate.label, reason: candidate.priceText });
    if (candidate.error) { fail(candidate.error); continue; }
    if (candidate.sku.length > 64) { fail("El SKU tiene más de 64 caracteres."); continue; }
    if (lineOfSku.has(candidate.sku)) { fail(`El SKU ${candidate.sku} está repetido: ya aparece en la fila ${lineOfSku.get(candidate.sku)}. Cada producto o variante necesita el suyo.`); continue; }
    if (!candidate.product) { fail("Falta el nombre del producto."); continue; }
    if (candidate.product.length > 200 || candidate.variant.length > 200) { fail("El nombre del producto o de la variante tiene más de 200 caracteres."); continue; }
    if (price.kind === "empty") { fail("No tiene precio."); continue; }
    if (price.kind !== "ok") { if (price.kind === "invalid") fail(`El precio no se entiende (${candidate.priceText}). Escribe sólo números, por ejemplo 12990.`); continue; }
    if (!(price.value > 0 && price.value <= MAX_AMOUNT)) { fail(price.value === 0 ? "El precio es 0: por este canal no se pueden vender productos gratis." : "El precio es demasiado alto para ser real."); continue; }
    if (candidate.stock !== null && !(candidate.stock >= 0 && candidate.stock <= MAX_AMOUNT)) { fail("El stock es demasiado alto para ser real."); continue; }
    let imageUrl: string | null = null;
    const notes = [...candidate.notes];
    // A product that will not be on sale says so in the preview, whatever the file it came from.
    if (candidate.status === "draft" && !notes.some((note) => /pausad[oa]/.test(note))) notes.push("Está como borrador o pausado en el archivo: queda pausado. Puedes activarlo después.");
    if (candidate.status === "archived") notes.push("Está archivado en el archivo: queda archivado y no se vende.");
    if (candidate.imageText) {
      // Agents are handed this address as it is, so only a plain web address is kept; a bad one costs the picture, not the product.
      const parsed = URL.canParse(candidate.imageText) ? new URL(candidate.imageText) : undefined;
      if (parsed && (parsed.protocol === "https:" || parsed.protocol === "http:")) imageUrl = parsed.toString();
      else notes.push("La dirección de su imagen no es válida: se importa sin imagen.");
    }
    lineOfSku.set(candidate.sku, candidate.line);
    rows.push({ line: candidate.line, sku: candidate.sku, product: candidate.product, variant: candidate.variant, priceClp: price.value, stock: candidate.stock, policy: candidate.policy, imageUrl, status: candidate.status, notes });
  }
  const examples = (issues: ImportIssue[]) => issues.slice(0, 5).map((issue) => `Fila ${issue.line}: ${issue.label} (${issue.reason})`);
  if (foreign.length > 0) return stop("Los precios de este archivo están en otra moneda. Setareh trabaja con precios en pesos chilenos: no se importó nada.", examples(foreign));
  if (decimals.length > 0) {
    return stop(`Los precios de este archivo traen decimales o puntos de miles (${decimals.length === 1 ? "en 1 fila" : `en ${decimals.length} filas`}). Los precios deben ser pesos chilenos enteros, sin puntos ni comas: 12990, no 12.990 ni 129.90. No se importó nada: si tu tienda vende en otra moneda, convierte los precios a pesos antes de subir el archivo.`, examples(decimals));
  }
  if (rows.length === 0 && errors.length === 0 && layout.skipped.length === 0) return stop("El archivo tiene los nombres de columna pero ningún producto.");
  const warnings: string[] = [];
  const sorted = rows.map((row) => row.priceClp).sort((a, b) => a - b);
  // Whole numbers too small for pesos are the one sign of another currency a file with no decimals still gives.
  if (sorted.length > 0 && sorted[Math.floor(sorted.length / 2)] < 500) warnings.push("Los precios de este archivo son muy bajos para ser pesos chilenos (la mayoría bajo $500). Si tu tienda vende en dólares u otra moneda, no confirmes: convierte primero los precios a pesos.");
  return { ok: true, format, rows, errors: errors.sort((a, b) => a.line - b.line), skipped: layout.skipped, presentSkus: [...new Set(layout.presentSkus)], warnings };
}

// --------------------------------------------------------------------------------------------- preview

/**
 * A digest of everything in a catalog that an import can change, except stock: stock moves with every sale,
 * and a sale between the preview and its confirmation must not void it. Any other change to the catalog does.
 */
export function catalogFingerprint(variants: NativeVariantRecord[]) {
  const rows = variants.map((variant) => [variant.sku, variant.productTitle, variant.title, variant.priceClp, variant.policy, variant.status, variant.imageUrl]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  return createHash("sha256").update(JSON.stringify(rows)).digest("hex");
}

export const STATUS_NAMES: Record<NativeCatalogStatus, string> = { active: "Activo", draft: "Pausado", archived: "Archivado" };
export const POLICY_NAMES: Record<NativeInventoryPolicy, string> = { DENY: "No vender sin stock", CONTINUE: "Vender aunque no haya stock" };
export const variantName = (title: string) => (title === DEFAULT_VARIANT_TITLE ? "Única" : title);
export const stockText = (stock: number | null) => (stock === null ? "Sin control" : String(stock));

export type PreviewItem = {
  line: number; sku: string; product: string; variant: string; priceClp: number;
  /** Compared with the catalog leaving stock aside: stock is decided by the mode chosen at confirmation. */
  kind: "create" | "change" | "same";
  changes: Array<{ what: string; from: string; to: string }>;
  /** `current` is absent for a new product, which takes the file's stock in either mode. */
  stock: { file: number | null; current?: number | null; differs: boolean };
  notes: string[];
};

/** Everything the confirmation page shows, and (in `rows` and `presentSkus`) everything a confirmation writes. */
export type ImportPreview = StoredImportPayload & {
  format: ImportFormat; fileName: string; items: PreviewItem[]; errors: ImportIssue[]; skipped: ImportIssue[]; warnings: string[];
  /** Active variants the file does not mention: left alone unless the owner asks to pause them. */
  absent: Array<{ sku: string; product: string; variant: string }>;
  counts: { create: number; change: number; same: number; stockDiffers: number; errors: number; skipped: number; absent: number };
};

/** Compares a parsed file with the store's current catalog. Pure: the same inputs always give the same preview. */
export function buildPreview(parsed: Extract<ParsedImport, { ok: true }>, current: NativeVariantRecord[], fileName = ""): ImportPreview {
  const bySku = new Map(current.map((variant) => [variant.sku, variant]));
  const items = parsed.rows.map((row): PreviewItem => {
    const existing = bySku.get(row.sku);
    const base = { line: row.line, sku: row.sku, product: row.product, variant: row.variant, priceClp: row.priceClp, notes: row.notes };
    if (!existing) return { ...base, kind: "create", changes: [], stock: { file: row.stock, differs: false } };
    const changes: PreviewItem["changes"] = [];
    if (existing.priceClp !== row.priceClp) changes.push({ what: "Precio", from: formatClp(existing.priceClp), to: formatClp(row.priceClp) });
    if (existing.productTitle !== row.product) changes.push({ what: "Producto", from: existing.productTitle, to: row.product });
    if (existing.title !== row.variant) changes.push({ what: "Variante", from: variantName(existing.title), to: variantName(row.variant) });
    if (existing.status !== row.status) changes.push({ what: "Estado", from: STATUS_NAMES[existing.status], to: STATUS_NAMES[row.status] });
    if (existing.policy !== row.policy) changes.push({ what: "Sin stock", from: POLICY_NAMES[existing.policy], to: POLICY_NAMES[row.policy] });
    if ((existing.imageUrl ?? null) !== row.imageUrl) changes.push({ what: "Imagen", from: existing.imageUrl ? "Con imagen" : "Sin imagen", to: row.imageUrl ? (existing.imageUrl ? "Otra imagen" : "Con imagen") : "Sin imagen" });
    return { ...base, kind: changes.length > 0 ? "change" : "same", changes, stock: { file: row.stock, current: existing.stock, differs: existing.stock !== row.stock } };
  });
  const present = new Set(parsed.presentSkus);
  const absent = current.filter((variant) => variant.status === "active" && !present.has(variant.sku)).map((variant) => ({ sku: variant.sku, product: variant.productTitle, variant: variant.title }));
  const count = (kind: PreviewItem["kind"]) => items.filter((item) => item.kind === kind).length;
  return {
    rows: parsed.rows.map(({ line: _line, notes: _notes, ...row }) => row), presentSkus: parsed.presentSkus,
    format: parsed.format, fileName, items, errors: parsed.errors, skipped: parsed.skipped, warnings: parsed.warnings, absent,
    counts: { create: count("create"), change: count("change"), same: count("same"), stockDiffers: items.filter((item) => item.stock.differs).length, errors: parsed.errors.length, skipped: parsed.skipped.length, absent: absent.length },
  };
}

/** The store's catalog in Setareh's own layout: what the template download holds for a store that already has products. */
export function catalogToCsv(variants: NativeVariantRecord[]) {
  const field = (value: string) => (/[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value);
  const lines = variants.map((variant) => [guardFormula(variant.sku), guardFormula(variant.productTitle), variant.title === DEFAULT_VARIANT_TITLE ? "" : guardFormula(variant.title), String(variant.priceClp), variant.stock === null ? "" : String(variant.stock), variant.policy, variant.imageUrl ?? "", variant.status].map(field).join(","));
  // The mark makes a spreadsheet read the accents right; the importer drops it.
  return `\uFEFF${[TEMPLATE_HEADER, ...lines].join("\r\n")}\r\n`;
}

export const TEMPLATE_EXAMPLE = `\uFEFF${[TEMPLATE_HEADER, "POLERA-AZUL-M,Polera de algodón,Azul / M,12990,8,DENY,,active", "POLERA-AZUL-L,Polera de algodón,Azul / L,12990,3,DENY,,active", "TAZA-GREDA,Taza de greda,,7500,,CONTINUE,,active"].join("\r\n")}\r\n`;
