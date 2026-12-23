import type { CatalogStockMode, CatalogWriteResult, NativeCatalogRow, NativeCatalogStatus, SetarehDatabase } from "./db.js";
import { DEFAULT_VARIANT_TITLE } from "./native-store.js";

/**
 * A native store's catalog arrives as a CSV file the owner exports from a spreadsheet:
 *   sku,product,variant,price_clp,stock,policy,image_url,status
 * The file is validated whole before anything is written: a catalog imported by halves would sell some
 * products at new prices and others at old ones, and nobody would know which.
 */

/**
 * RFC 4180: fields separated by commas, records by CRLF or LF; a field in double quotes may hold commas,
 * line breaks and quotes (written twice). A leading byte-order mark, which Excel adds, is dropped.
 * Returns every record, blank lines included as a single empty field, so callers can report line numbers.
 * `delimiter` is a comma unless the caller found the file uses another (a spreadsheet set to Spanish writes ";").
 */
export function parseCsv(text: string, delimiter = ","): string[][] {
  const input = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const records: string[][] = [];
  let record: string[] = [];
  let field = "";
  let index = 0;
  let line = 1;
  const endRecord = () => { record.push(field); records.push(record); record = []; field = ""; };
  while (index < input.length) {
    const char = input[index];
    if (char === '"' && field === "") {
      const openedAt = line;
      index += 1;
      for (;;) {
        if (index >= input.length) throw new Error(`Line ${openedAt}: a quoted field is never closed.`);
        if (input[index] === '"') {
          if (input[index + 1] === '"') { field += '"'; index += 2; continue; }
          index += 1;
          break;
        }
        if (input[index] === "\n") line += 1;
        field += input[index];
        index += 1;
      }
      const next = input[index];
      if (next !== undefined && next !== delimiter && next !== "\n" && next !== "\r") throw new Error(`Line ${line}: unexpected text after a closing quote.`);
      // An empty quoted field would read as "no field started yet" above; nothing can follow it but a separator anyway.
      continue;
    }
    if (char === delimiter) { record.push(field); field = ""; index += 1; continue; }
    if (char === "\r" && input[index + 1] === "\n") { endRecord(); index += 2; line += 1; continue; }
    if (char === "\n" || char === "\r") { endRecord(); index += 1; line += 1; continue; }
    field += char;
    index += 1;
  }
  // No record is added for the line break that ends the file.
  if (field !== "" || record.length > 0) endRecord();
  return records;
}

/**
 * A spreadsheet runs a cell that starts like a formula. The catalog download puts an apostrophe before such
 * names, as spreadsheets themselves do, and both readers of the layout take it off, so nothing changes on the way back.
 */
export const guardFormula = (value: string) => (/^'*[=+\-@\t\r]/.test(value) ? `'${value}` : value);
export const unguardFormula = (value: string) => (/^'+[=+\-@\t\r]/.test(value) ? value.slice(1) : value);

const REQUIRED_COLUMNS = ["sku", "product", "price_clp", "stock"] as const;
const OPTIONAL_COLUMNS = ["variant", "policy", "image_url", "status"] as const;
const STATUSES: NativeCatalogStatus[] = ["active", "draft", "archived"];
/** Far above any real price or stock; it only stops a pasted phone number or barcode from becoming one. */
const MAX_AMOUNT = 1_000_000_000;

export type CatalogRowError = { row: number; reason: string };
export type ParsedCatalog = { rows: NativeCatalogRow[]; errors: CatalogRowError[] };

/**
 * Reads and checks a catalog file. `row` in an error is the record's position in the file, the header
 * being row 1, which is the row number a spreadsheet shows. `rows` is only meaningful when `errors` is empty.
 */
export function parseCatalogCsv(text: string): ParsedCatalog {
  let records: string[][];
  try {
    records = parseCsv(text);
  } catch (error) {
    return { rows: [], errors: [{ row: 0, reason: error instanceof Error ? error.message : "The file is not valid CSV." }] };
  }
  if (records.length === 0) return { rows: [], errors: [{ row: 1, reason: `The file is empty; its first row must be the header: ${[...REQUIRED_COLUMNS, ...OPTIONAL_COLUMNS].join(",")}.` }] };
  const header = records[0].map((name) => name.trim().toLowerCase());
  const known: readonly string[] = [...REQUIRED_COLUMNS, ...OPTIONAL_COLUMNS];
  const headerErrors: CatalogRowError[] = [];
  for (const name of REQUIRED_COLUMNS) if (!header.includes(name)) headerErrors.push({ row: 1, reason: `The header has no "${name}" column.` });
  // An unknown column is refused, not ignored: "precio" next to an empty price_clp would otherwise pass for a typo-free file.
  for (const name of new Set(header)) {
    if (!known.includes(name)) headerErrors.push({ row: 1, reason: `Unknown column "${name}".` });
    else if (header.filter((other) => other === name).length > 1) headerErrors.push({ row: 1, reason: `Column "${name}" appears more than once.` });
  }
  if (headerErrors.length > 0) return { rows: [], errors: headerErrors };

  const rows: NativeCatalogRow[] = [];
  const errors: CatalogRowError[] = [];
  const firstRowOfSku = new Map<string, number>();
  records.slice(1).forEach((record, offset) => {
    const row = offset + 2;
    if (record.every((value) => value.trim() === "")) return;
    const fail = (reason: string) => { errors.push({ row, reason }); };
    if (record.length !== header.length) return fail(`Expected ${header.length} fields, found ${record.length}.`);
    const value = (name: string) => { const position = header.indexOf(name); return position >= 0 ? record[position].trim().replace(/\s+/g, " ") : ""; };
    const before = errors.length;

    const sku = unguardFormula(value("sku"));
    if (!sku) fail("sku is empty.");
    else if (sku.length > 64) fail("sku is longer than 64 characters.");
    else if (firstRowOfSku.has(sku)) fail(`sku ${sku} is already on row ${firstRowOfSku.get(sku)}.`);
    else firstRowOfSku.set(sku, row);

    const product = unguardFormula(value("product"));
    if (!product) fail("product is empty.");
    else if (product.length > 200) fail("product is longer than 200 characters.");

    const variant = unguardFormula(value("variant")) || DEFAULT_VARIANT_TITLE;
    if (variant.length > 200) fail("variant is longer than 200 characters.");

    // Digits only: "12.990" and "12,990" are read differently in Chile and elsewhere, so neither is guessed.
    const priceText = value("price_clp");
    const priceClp = /^\d+$/.test(priceText) ? Number(priceText) : Number.NaN;
    if (!(priceClp > 0 && priceClp <= MAX_AMOUNT)) fail("price_clp must be a whole number of pesos greater than zero, digits only (12990, not 12.990 or $12990).");

    const stockText = value("stock");
    const stock = stockText === "" ? null : /^\d+$/.test(stockText) ? Number(stockText) : Number.NaN;
    if (stock !== null && !(stock >= 0 && stock <= MAX_AMOUNT)) fail("stock must be a whole number, zero or more, or empty for a product whose stock is not tracked.");

    const policy = (value("policy") || "DENY").toUpperCase();
    if (policy !== "DENY" && policy !== "CONTINUE") fail("policy must be DENY (never sell without stock) or CONTINUE (sell on order).");

    const status = (value("status") || "active").toLowerCase() as NativeCatalogStatus;
    if (!STATUSES.includes(status)) fail(`status must be one of: ${STATUSES.join(", ")}.`);

    const imageText = value("image_url");
    let imageUrl: string | null = null;
    if (imageText) {
      // Agents are handed this URL as it is, so only a plain web address is stored.
      const parsed = URL.canParse(imageText) ? new URL(imageText) : undefined;
      if (!parsed || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) fail("image_url must be an http(s) address.");
      else imageUrl = parsed.toString();
    }

    if (errors.length === before) rows.push({ sku, product, variant, priceClp, stock, policy: policy as "DENY" | "CONTINUE", imageUrl, status });
  });
  if (rows.length === 0 && errors.length === 0) errors.push({ row: 2, reason: "The file has a header but no products." });
  return { rows, errors };
}

export type CatalogImportResult =
  | { ok: true; created: number; updated: number; unchanged: number; stock: CatalogStockMode; variants: CatalogWriteResult[] }
  | { ok: false; errors: CatalogRowError[] };

/**
 * Imports a catalog file into a native store: all of it, or, with any invalid row, none of it.
 *
 * `stock` says what happens to the stock of a SKU the store already has. The default keeps it: a file is a
 * picture of some earlier moment, and writing its stock over a store that has sold since puts units back on
 * the shelf that are no longer there. "replace" takes the file's stock, and has to be asked for.
 */
export function importCatalog(db: SetarehDatabase, merchantId: string, csvText: string, options: { stock?: CatalogStockMode } = {}): CatalogImportResult {
  const merchant = db.getMerchant(merchantId);
  if (!merchant) throw new Error(`Merchant ${merchantId} is not registered. Run: npm run merchant -- list`);
  // Refused before the file is even read: on Shopify the catalog is Shopify's, and a copy here would never be sold from.
  if (merchant.platform !== "native") throw new Error(`Store ${merchantId} keeps its catalog on ${merchant.platform}; a catalog can only be imported into a native store.`);
  const parsed = parseCatalogCsv(csvText);
  if (parsed.errors.length > 0) return { ok: false, errors: parsed.errors };
  const stock = options.stock ?? "keep";
  const variants = db.importNativeCatalog(merchantId, parsed.rows, { stock });
  const count = (action: CatalogWriteResult["action"]) => variants.filter((variant) => variant.action === action).length;
  return { ok: true, created: count("created"), updated: count("updated"), unchanged: count("unchanged"), stock, variants };
}
