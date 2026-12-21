import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { importCatalog, parseCatalogCsv, parseCsv } from "./catalog-import.js";
import { SetarehDatabase } from "./db.js";
import { captureLogs } from "./log.js";

/** The catalog file of a native store: the CSV reader, the row rules and the all-or-nothing import. */

const backendDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HEADER = "sku,product,variant,price_clp,stock,policy,image_url,status";
const CATALOG = [
  HEADER,
  "GATO-AZUL,Gato mago,Azul,5000,5,DENY,https://img.example/gato.png,active",
  "GATO-ROJO,Gato mago,Rojo,5500,,deny,,",
  'TAZA-01,"Taza de greda, grande",,12990,0,CONTINUE,,draft',
].join("\n");

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "setareh-catalog-"));
  const databasePath = join(directory, "setareh.db");
  const restoreLogs = captureLogs(() => undefined);
  const db = new SetarehDatabase(databasePath);
  db.createNativeMerchant({ id: "tienda-nativa", name: "Tienda nativa" });
  db.registerInstalledMerchant("tienda-shopify.myshopify.com");
  const file = (name: string, content: string) => { const path = join(directory, name); writeFileSync(path, content); return path; };
  return { directory, databasePath, db, file, close: () => { try { db.close(); } catch { /* already closed by the test */ } restoreLogs(); rmSync(directory, { recursive: true, force: true }); } };
}

test("the CSV reader handles quoted fields, escaped quotes, line breaks inside quotes, CRLF and a byte-order mark", () => {
  assert.deepEqual(parseCsv("a,b,c\n1,2,3\n"), [["a", "b", "c"], ["1", "2", "3"]]);
  assert.deepEqual(parseCsv("a,b\r\n1,2\r\n"), [["a", "b"], ["1", "2"]], "CRLF");
  assert.deepEqual(parseCsv("a,b\r\n1,2"), [["a", "b"], ["1", "2"]], "no line break at the end of the file");
  assert.deepEqual(parseCsv("\uFEFFsku,product\nA,B\n"), [["sku", "product"], ["A", "B"]], "the mark Excel writes is not part of the first column's name");
  assert.deepEqual(parseCsv('"a,1","say ""hi""",c\n'), [["a,1", 'say "hi"', "c"]], "commas and doubled quotes inside quotes");
  assert.deepEqual(parseCsv('"line 1\nline 2",x\r\n"with\r\nCRLF",y\n'), [["line 1\nline 2", "x"], ["with\r\nCRLF", "y"]], "a quoted field may span lines");
  assert.deepEqual(parseCsv('a,"",c\n,,\n'), [["a", "", "c"], ["", "", ""]], "empty fields, quoted or not");
  assert.deepEqual(parseCsv("a,\n"), [["a", ""]], "a trailing comma is an empty last field");
  assert.deepEqual(parseCsv("a\n\nb\n"), [["a"], [""], ["b"]], "a blank line is kept so rows keep their numbers");
  assert.deepEqual(parseCsv('5" tall,x\n'), [['5" tall', "x"]], "a quote inside an unquoted field is just a character");
  assert.deepEqual(parseCsv(""), []);
  assert.deepEqual(parseCsv("\uFEFF"), []);
  assert.throws(() => parseCsv('a,"never closed\nb,c\n'), /Line 1: a quoted field is never closed/);
  assert.throws(() => parseCsv('a,b\n"closed"x,c\n'), /Line 2: unexpected text after a closing quote/);
});

test("a valid file is read with its defaults: variant title, DENY, active, untracked stock", () => {
  const parsed = parseCatalogCsv(CATALOG);
  assert.deepEqual(parsed.errors, []);
  assert.deepEqual(parsed.rows, [
    { sku: "GATO-AZUL", product: "Gato mago", variant: "Azul", priceClp: 5000, stock: 5, policy: "DENY", imageUrl: "https://img.example/gato.png", status: "active" },
    { sku: "GATO-ROJO", product: "Gato mago", variant: "Rojo", priceClp: 5500, stock: null, policy: "DENY", imageUrl: null, status: "active" },
    { sku: "TAZA-01", product: "Taza de greda, grande", variant: "Default Title", priceClp: 12990, stock: 0, policy: "CONTINUE", imageUrl: null, status: "draft" },
  ]);
  // Only the required columns, in another order, with Excel's mark, CRLF and a blank line.
  const minimal = parseCatalogCsv("\uFEFFProduct,SKU,stock,price_clp\r\nGato mago,G-1,3,5000\r\n\r\n");
  assert.deepEqual(minimal, { rows: [{ sku: "G-1", product: "Gato mago", variant: "Default Title", priceClp: 5000, stock: 3, policy: "DENY", imageUrl: null, status: "active" }], errors: [] });
});

test("every invalid row is reported with its row number and reason", () => {
  const parsed = parseCatalogCsv([
    HEADER,
    "OK-1,Bueno,,1000,1,,,",
    ",Sin sku,,1000,1,,,",
    "P-1,Precio con punto,,12.990,1,,,",
    "P-2,Precio cero,,0,1,,,",
    "P-3,Precio con signo,,$5000,1,,,",
    "S-1,Stock negativo,,1000,-1,,,",
    "S-2,Stock decimal,,1000,1.5,,,",
    "O-1,Política rara,,1000,1,MAYBE,,",
    "O-2,Estado raro,,1000,1,,,published",
    "O-3,Imagen rara,,1000,1,,javascript:alert(1),",
    "OK-1,Repetido,,1000,1,,,",
    "C-1,Faltan columnas,,1000",
    "N-1,,,1000,1,,,",
    "X-1,Dos fallas,,abc,x,,,",
  ].join("\n"));
  assert.deepEqual(parsed.errors.map((error) => [error.row, error.reason.split(/[ .:]/)[0]]), [
    [3, "sku"], [4, "price_clp"], [5, "price_clp"], [6, "price_clp"], [7, "stock"], [8, "stock"], [9, "policy"], [10, "status"], [11, "image_url"], [12, "sku"], [13, "Expected"], [14, "product"], [15, "price_clp"], [15, "stock"],
  ]);
  assert.match(parsed.errors.find((error) => error.row === 12)!.reason, /sku OK-1 is already on row 2/);
  assert.match(parsed.errors.find((error) => error.row === 13)!.reason, /Expected 8 fields, found 4/);
});

test("a file without its header, with an unknown column or with nothing in it is refused whole", () => {
  assert.match(parseCatalogCsv("").errors[0].reason, /The file is empty/);
  const headless = parseCatalogCsv("G-1,Gato mago,,5000,3,,,\n");
  assert.deepEqual(headless.rows, [], "a first row of data is not a header: nothing is guessed");
  assert.deepEqual(headless.errors.slice(0, 4), ["sku", "product", "price_clp", "stock"].map((name) => ({ row: 1, reason: `The header has no "${name}" column.` })));
  assert.deepEqual(parseCatalogCsv("sku,product,price_clp\nG-1,Gato,5000\n").errors, [{ row: 1, reason: 'The header has no "stock" column.' }]);
  assert.deepEqual(parseCatalogCsv("sku,product,price_clp,stock,precio\nG-1,Gato,5000,1,4000\n").errors, [{ row: 1, reason: 'Unknown column "precio".' }]);
  assert.deepEqual(parseCatalogCsv("sku,product,price_clp,stock,sku\nG-1,Gato,5000,1,G-2\n").errors, [{ row: 1, reason: 'Column "sku" appears more than once.' }]);
  assert.deepEqual(parseCatalogCsv(`${HEADER}\n\n`).errors, [{ row: 2, reason: "The file has a header but no products." }]);
  assert.match(parseCatalogCsv(`${HEADER}\n"G-1,Gato,,5000,1,,,\n`).errors[0].reason, /quoted field is never closed/);
});

test("importing a valid file creates the catalog; importing it again updates it and keeps every variant id", () => {
  const run = fixture();
  try {
    const first = importCatalog(run.db, "tienda-nativa", CATALOG);
    assert.ok(first.ok);
    assert.deepEqual({ created: first.created, updated: first.updated }, { created: 3, updated: 0 });
    const before = run.db.listNativeVariants("tienda-nativa");
    assert.deepEqual(before.map((variant) => [variant.sku, variant.productTitle, variant.title, variant.priceClp, variant.stock, variant.policy, variant.status]), [
      ["GATO-AZUL", "Gato mago", "Azul", 5000, 5, "DENY", "active"],
      ["GATO-ROJO", "Gato mago", "Rojo", 5500, null, "DENY", "active"],
      ["TAZA-01", "Taza de greda, grande", "Default Title", 12990, 0, "CONTINUE", "draft"],
    ]);
    assert.equal(before[0].productId, before[1].productId, "rows sharing a product are variants of one product");
    assert.notEqual(before[0].productId, before[2].productId);

    // New price and stock, a variant moved to a renamed product, one new SKU; TAZA-01 is not in the file.
    // The stock is asked to be replaced: without that, a re-import keeps the stock on record (next test).
    const second = importCatalog(run.db, "tienda-nativa", [HEADER, "GATO-AZUL,Gato mago,Azul,6000,9,DENY,,active", "GATO-ROJO,Gato hechicero,Rojo,5500,2,CONTINUE,,active", "GATO-VERDE,Gato mago,Verde,5000,1,,,"].join("\r\n"), { stock: "replace" });
    assert.ok(second.ok);
    assert.deepEqual({ created: second.created, updated: second.updated, unchanged: second.unchanged, stock: second.stock }, { created: 1, updated: 2, unchanged: 0, stock: "replace" });
    const after = run.db.listNativeVariants("tienda-nativa");
    const id = (list: typeof after, sku: string) => list.find((variant) => variant.sku === sku)?.id;
    for (const sku of ["GATO-AZUL", "GATO-ROJO", "TAZA-01"]) assert.equal(id(after, sku), id(before, sku), `${sku} keeps its id`);
    assert.deepEqual(after.map((variant) => [variant.sku, variant.productTitle, variant.priceClp, variant.stock, variant.policy, variant.imageUrl]), [
      ["GATO-ROJO", "Gato hechicero", 5500, 2, "CONTINUE", null],
      ["GATO-AZUL", "Gato mago", 6000, 9, "DENY", null],
      ["GATO-VERDE", "Gato mago", 5000, 1, "DENY", null],
      ["TAZA-01", "Taza de greda, grande", 12990, 0, "CONTINUE", null],
    ], "a SKU the file does not mention is left as it was");
  } finally { run.close(); }
});

test("importing again keeps the stock on record unless the import is told to replace it", () => {
  const run = fixture();
  try {
    assert.ok(importCatalog(run.db, "tienda-nativa", CATALOG).ok);
    // The store sold two units and stopped tracking another product since the file was written.
    run.db.setNativeStock("tienda-nativa", "GATO-AZUL", 3);
    run.db.setNativeStock("tienda-nativa", "TAZA-01", null);
    const file = [HEADER, "GATO-AZUL,Gato mago,Azul,6000,5,DENY,,active", "GATO-ROJO,Gato mago,Rojo,5500,,DENY,,active", "TAZA-01,\"Taza de greda, grande\",,12990,0,CONTINUE,,draft", "NUEVO-1,Nuevo,,1000,7,,,"].join("\n");
    const stockOf = () => Object.fromEntries(run.db.listNativeVariants("tienda-nativa").map((variant) => [variant.sku, variant.stock]));

    const kept = importCatalog(run.db, "tienda-nativa", file);
    assert.ok(kept.ok);
    assert.deepEqual({ created: kept.created, updated: kept.updated, unchanged: kept.unchanged, stock: kept.stock }, { created: 1, updated: 1, unchanged: 2, stock: "keep" }, "keeping is the default; only the new price counts as a change");
    assert.deepEqual(stockOf(), { "GATO-AZUL": 3, "GATO-ROJO": null, "TAZA-01": null, "NUEVO-1": 7 }, "stock on record is kept; a new SKU takes the file's");
    assert.equal(run.db.listNativeVariants("tienda-nativa").find((variant) => variant.sku === "GATO-AZUL")?.priceClp, 6000, "prices and data are still updated");

    const replaced = importCatalog(run.db, "tienda-nativa", file, { stock: "replace" });
    assert.ok(replaced.ok);
    assert.deepEqual({ created: replaced.created, updated: replaced.updated, unchanged: replaced.unchanged }, { created: 0, updated: 2, unchanged: 2 });
    assert.deepEqual(stockOf(), { "GATO-AZUL": 5, "GATO-ROJO": null, "TAZA-01": 0, "NUEVO-1": 7 });
  } finally { run.close(); }
});

test("one invalid row imports nothing, on a first import and over an existing catalog", () => {
  const run = fixture();
  try {
    const broken = [HEADER, "N-1,Nuevo,,1000,1,,,", "GATO-AZUL,Gato mago,Azul,9999,1,,,", "N-2,Roto,,gratis,1,,,"].join("\n");
    const first = importCatalog(run.db, "tienda-nativa", broken);
    assert.deepEqual(first, { ok: false, errors: [{ row: 4, reason: "price_clp must be a whole number of pesos greater than zero, digits only (12990, not 12.990 or $12990)." }] });
    assert.deepEqual(run.db.listNativeVariants("tienda-nativa"), []);

    assert.ok(importCatalog(run.db, "tienda-nativa", CATALOG).ok);
    const before = run.db.listNativeVariants("tienda-nativa");
    assert.equal(importCatalog(run.db, "tienda-nativa", broken).ok, false);
    assert.deepEqual(run.db.listNativeVariants("tienda-nativa"), before, "the valid rows of a refused file changed nothing");
  } finally { run.close(); }
});

test("a catalog cannot be imported into a Shopify store, an unknown store, or from one native store into another", () => {
  const run = fixture();
  try {
    assert.throws(() => importCatalog(run.db, "tienda-shopify", CATALOG), /keeps its catalog on shopify/);
    assert.throws(() => run.db.importNativeCatalog("tienda-shopify", parseCatalogCsv(CATALOG).rows), /keeps its catalog on shopify/, "the database refuses it too, whoever calls");
    assert.deepEqual(run.db.listNativeVariants("tienda-shopify"), []);
    assert.throws(() => importCatalog(run.db, "no-existe", CATALOG), /not registered/);

    run.db.createNativeMerchant({ id: "otra-nativa", name: "Otra nativa" });
    assert.ok(importCatalog(run.db, "tienda-nativa", CATALOG).ok);
    const other = importCatalog(run.db, "otra-nativa", `${HEADER}\nGATO-AZUL,Otro gato,,100,1,,,\n`);
    assert.ok(other.ok);
    assert.equal(other.created, 1, "the same SKU in another store is a new variant, not an update");
    assert.equal(run.db.listNativeVariants("tienda-nativa").find((variant) => variant.sku === "GATO-AZUL")?.priceClp, 5000);
  } finally { run.close(); }
});

test("the commands: create-native, catalog import, list and stock, and the refusals an operator would hit", () => {
  const run = fixture();
  try {
    run.db.close();
    const env = { ...process.env, SETAREH_DATABASE_PATH: run.databasePath, STELLAR_MERCHANT_ADDRESS: Keypair.random().publicKey(), SETAREH_USDC_PER_CLP: "0.001" };
    const cli = (script: string, ...args: string[]) => spawnSync(process.execPath, ["./node_modules/tsx/dist/cli.mjs", `src/${script}.ts`, ...args], { cwd: backendDirectory, encoding: "utf8", timeout: 120_000, env });
    const json = (result: ReturnType<typeof cli>) => JSON.parse(String(result.stdout)) as Record<string, any>;

    const created = cli("merchant", "create-native", "feria-temuco", "--name", "Feria de Temuco");
    assert.equal(created.status, 0, created.stderr);
    assert.deepEqual({ id: json(created).id, name: json(created).name, platform: json(created).platform, status: json(created).status, payoutAddress: json(created).payoutAddress, maxOrderUsdc: json(created).maxOrderUsdc }, { id: "feria-temuco", name: "Feria de Temuco", platform: "native", status: "pending_setup", payoutAddress: null, maxOrderUsdc: null });
    assert.notEqual(cli("merchant", "create-native", "feria-temuco", "--name", "Otra vez").status, 0, "the id is taken");
    assert.notEqual(cli("merchant", "create-native", "Feria_Temuco", "--name", "Mal id").status, 0);
    assert.notEqual(cli("merchant", "create-native", "sin-nombre").status, 0);
    const enable = cli("merchant", "enable", "feria-temuco");
    assert.notEqual(enable.status, 0, "an operator cannot activate it without the store's own address and caps");
    assert.match(enable.stderr, /has not finished its setup/);

    const file = run.file("catalogo.csv", CATALOG);
    const imported = cli("catalog", "import", "feria-temuco", "--file", file);
    assert.equal(imported.status, 0, imported.stderr);
    assert.deepEqual({ imported: json(imported).imported, created: json(imported).created, updated: json(imported).updated }, { imported: true, created: 3, updated: 0 });

    // The same file with other stock: kept by default, replaced only with the flag, and an unknown value is refused.
    const restock = run.file("stock.csv", CATALOG.replace("Azul,5000,5,", "Azul,5000,40,"));
    const keptStock = cli("catalog", "import", "feria-temuco", "--file", restock);
    assert.equal(keptStock.status, 0, keptStock.stderr);
    assert.deepEqual({ stock: json(keptStock).stock, updated: json(keptStock).updated, unchanged: json(keptStock).unchanged }, { stock: "keep", updated: 0, unchanged: 3 });
    assert.match(json(keptStock).note, /--stock replace/);
    assert.equal(json(cli("catalog", "list", "feria-temuco")).variants.find((variant: { sku: string }) => variant.sku === "GATO-AZUL").stock, 5);
    assert.notEqual(cli("catalog", "import", "feria-temuco", "--file", restock, "--stock", "maybe").status, 0);
    const replacedStock = cli("catalog", "import", "feria-temuco", "--file", restock, "--stock", "replace");
    assert.deepEqual({ stock: json(replacedStock).stock, updated: json(replacedStock).updated }, { stock: "replace", updated: 1 });
    assert.equal(json(cli("catalog", "list", "feria-temuco")).variants.find((variant: { sku: string }) => variant.sku === "GATO-AZUL").stock, 40);
    assert.equal(cli("catalog", "import", "feria-temuco", "--file", file, "--stock", "replace").status, 0, "back to the file the rest of this test expects");

    const listed = cli("catalog", "list", "feria-temuco");
    assert.equal(listed.status, 0, listed.stderr);
    const variants = json(listed).variants as Array<{ sku: string; stock: number | null; variantId: string }>;
    assert.deepEqual(variants.map((variant) => [variant.sku, variant.stock]), [["GATO-AZUL", 5], ["GATO-ROJO", null], ["TAZA-01", 0]]);
    assert.deepEqual(json(imported).variants.map((variant: { variantId: string }) => variant.variantId).sort(), variants.map((variant) => variant.variantId).sort());

    const broken = cli("catalog", "import", "feria-temuco", "--file", run.file("roto.csv", `${HEADER}\nGATO-AZUL,Gato mago,Azul,1,1,,,\nX-1,Roto,,gratis,1,,,\n`));
    assert.equal(broken.status, 1);
    assert.deepEqual({ imported: json(broken).imported, rows: json(broken).errors.map((error: { row: number }) => error.row) }, { imported: false, rows: [3] });

    const stock = cli("catalog", "stock", "feria-temuco", "GATO-AZUL", "12");
    assert.equal(stock.status, 0, stock.stderr);
    assert.deepEqual({ stock: json(stock).variant.stock, priceClp: json(stock).variant.priceClp }, { stock: 12, priceClp: 5000 }, "the refused import did not change the price either");
    assert.equal(json(cli("catalog", "stock", "feria-temuco", "GATO-AZUL", "untracked")).variant.stock, null);
    assert.notEqual(cli("catalog", "stock", "feria-temuco", "GATO-AZUL", "-3").status, 0);
    assert.notEqual(cli("catalog", "stock", "feria-temuco", "NO-EXISTE", "3").status, 0);

    for (const args of [["import", "tienda-shopify", "--file", file], ["list", "tienda-shopify"], ["stock", "tienda-shopify", "GATO-AZUL", "1"]]) {
      const refused = cli("catalog", ...args);
      assert.notEqual(refused.status, 0, args.join(" "));
      assert.match(refused.stderr, /keeps its catalog on shopify/);
    }
  } finally { run.close(); }
});
