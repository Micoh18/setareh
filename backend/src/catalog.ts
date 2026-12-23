import dotenv from "dotenv";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { importCatalog } from "./catalog-import.js";
import { loadConfig } from "./config.js";
import { SetarehDatabase } from "./db.js";
import { log } from "./log.js";

dotenv.config({ path: resolve(dirname(fileURLToPath(import.meta.url)), "../.env"), quiet: true });

/**
 * Operator command for the catalog of a native store (one whose products, stock and orders Setareh holds).
 *   npm run catalog -- import <merchantId> --file <path.csv> [--stock keep|replace]
 *       columns: sku,product,variant,price_clp,stock,policy,image_url,status (header required)
 *       A SKU the store already has is updated and keeps its variant id; one invalid row imports nothing.
 *       The stock of a SKU the store already has is kept (--stock keep, the default): the store may have sold
 *       since the file was written. --stock replace writes the file's stock over it. A new SKU always takes
 *       the file's stock.
 *   npm run catalog -- list <merchantId>
 *   npm run catalog -- stock <merchantId> <sku> <quantity>     a whole number, or "untracked"
 * A store on Shopify is refused: its catalog is Shopify's.
 */
const USAGE = "Usage: npm run catalog -- import <merchantId> --file <path.csv> [--stock keep|replace] | list <merchantId> | stock <merchantId> <sku> <quantity|untracked>";

const [command, ...rest] = process.argv.slice(2);
const positional = rest.filter((value, index) => !value.startsWith("--") && !rest[index - 1]?.startsWith("--"));
const target = positional[0];
const option = (name: string) => { const index = rest.indexOf(`--${name}`); return index >= 0 ? rest[index + 1] : undefined; };
const print = (value: unknown) => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);

const config = loadConfig();
const database = new SetarehDatabase(config.databasePath);
try {
  const nativeStore = (id: string | undefined) => {
    if (!id) throw new Error(USAGE);
    const merchant = database.getMerchant(id);
    if (!merchant) throw new Error(`Merchant ${id} is not registered. Run: npm run merchant -- list`);
    if (merchant.platform !== "native") throw new Error(`Store ${id} keeps its catalog on ${merchant.platform}; this command only serves native stores.`);
    return merchant;
  };
  const listing = (merchantId: string) => database.listNativeVariants(merchantId).map((variant) => ({ sku: variant.sku, product: variant.productTitle, variant: variant.title, priceClp: variant.priceClp, stock: variant.stock, policy: variant.policy, status: variant.status, imageUrl: variant.imageUrl, variantId: variant.id }));
  if (command === "import") {
    const merchant = nativeStore(target);
    const file = option("file");
    if (!file || file.startsWith("--")) throw new Error(USAGE);
    const stock = option("stock") ?? "keep";
    if (stock !== "keep" && stock !== "replace") throw new Error(`--stock must be keep or replace. ${USAGE}`);
    const result = importCatalog(database, merchant.id, readFileSync(resolve(process.cwd(), file), "utf8"), { stock });
    if (!result.ok) {
      print({ imported: false, merchant: merchant.id, message: "Nothing was imported: fix these rows and run the import again.", errors: result.errors });
      process.exitCode = 1;
    } else {
      log("info", "catalog.imported", { merchantId: merchant.id, amount: result.variants.length });
      print({
        imported: true, merchant: merchant.id, created: result.created, updated: result.updated, unchanged: result.unchanged, stock: result.stock,
        note: result.stock === "keep" ? "The stock of SKUs the store already had was kept. To write the file's stock over it, run the import again with --stock replace." : "The file's stock replaced the stock on record.",
        variants: result.variants,
      });
    }
  } else if (command === "list") {
    const merchant = nativeStore(target);
    print({ merchant: merchant.id, name: merchant.name, status: merchant.status, variants: listing(merchant.id) });
  } else if (command === "stock") {
    const merchant = nativeStore(target);
    const [, sku, quantityText] = positional;
    if (!sku || quantityText === undefined) throw new Error(USAGE);
    const quantity = quantityText === "untracked" ? null : /^\d+$/.test(quantityText) ? Number(quantityText) : Number.NaN;
    if (quantity !== null && !Number.isSafeInteger(quantity)) throw new Error('The quantity must be a whole number, zero or more, or "untracked".');
    if (!database.setNativeStock(merchant.id, sku, quantity)) throw new Error(`Store ${merchant.id} has no SKU ${sku}. Run: npm run catalog -- list ${merchant.id}`);
    log("info", "catalog.stock_set", { merchantId: merchant.id, amount: quantity ?? undefined });
    print({ updated: true, merchant: merchant.id, variant: listing(merchant.id).find((variant) => variant.sku === sku) });
  } else {
    throw new Error(USAGE);
  }
} finally {
  database.close();
}
