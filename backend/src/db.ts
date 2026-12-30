import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { currentCorrelationId, log } from "./log.js";
import { NATIVE_VARIANT_PREFIX } from "./store-platform.js";
import type { FulfilmentStatus, ImportApplyResult, ImportPreviewRecord, OrderFulfilment, PanelCatalogState, PanelSessionRecord, PanelVariantInput, PanelVariantRecord, StoredImportPayload } from "./panel-types.js";

export type QuoteStatus = "quoted" | "payment_required" | "payment_submitted" | "payment_settled" | "creating_shopify_order" | "created" | "expired" | "out_of_stock" | "payment_failed" | "payment_unknown" | "shopify_failed" | "manual_review";

export type QuoteRecord = {
  id: string;
  merchantId: string;
  /** The agent key that created the quote; null for quotes older than agent keys or created by the operator. */
  agentKeyId?: string | null;
  /** The store's network when the quote was priced. Everything after the quote (402, verification, worker) uses this one. */
  network: string;
  status: QuoteStatus;
  currencyShopify: string;
  totalShopify: string;
  currencyPayment: string;
  totalUsdc: string;
  fxRate: string;
  fxSource: string;
  /** When the rate was observed at its source; null for a configured (fixed) rate and for quotes older than the column. */
  fxObservedAt?: string | null;
  expiresAt: string;
  shippingAddressJson: string;
  lineItemsJson: string;
  email: string;
  shopifyDraftOrderId: string;
  idempotencyKey: string;
  createdAt: string;
  /**
   * The store's payout address when the quote was priced (review, P3 and P13). The 402 challenge, the
   * verification and the worker use this one; null for quotes older than the column.
   */
  payTo?: string | null;
};

export type OrderRecord = {
  id: string;
  quoteId: string;
  shopifyOrderId: string;
  shopifyOrderName: string;
  status: string;
  createdAt: string;
};

/** A settlement that did not succeed. Holds only values derived from the signed payload, never the payload. */
export type PaymentAttemptRecord = {
  id: string;
  quoteId: string;
  outcome: "submitted" | "failed" | "unknown";
  errorReason: string;
  facilitatorTransaction: string | null;
  payer: string | null;
  amount: string | null;
  payTo: string | null;
  signatureExpirationLedger: number | null;
  createdAt: string;
};

export type ShopifyInstallationRecord = {
  shop: string;
  scope: string;
  status: "active" | "uninstalled";
  accessTokenEnc: string | null;
  accessTokenExpiresAt: string | null;
  refreshTokenEnc: string | null;
  refreshTokenExpiresAt: string | null;
  installedAt: string;
  updatedAt: string;
};

export type MerchantStatus = "pending_setup" | "active" | "disabled";

/** A store Setareh sells for. Its id is the handle of its Shopify domain; the payout address and caps are its own. */
export type MerchantRecord = {
  id: string;
  name: string;
  /** Where the store keeps its catalog and orders: "shopify", "woocommerce", or "native" when Setareh itself holds them. */
  platform: "shopify" | "native" | "woocommerce";
  /** The store's Shopify domain; for a native store, its own id (there is no outside domain). */
  shopDomain: string;
  shopifyCredentialsRef: string;
  /** Empty until the store finishes its setup page. */
  stellarRecipient: string;
  network: string;
  /** USDC caps chosen by the store; null means not set yet (the store cannot sell). */
  maxOrderUsdc: number | null;
  maxDayUsdc: number | null;
  status: MerchantStatus;
  /** "env": defined by this instance's environment. "owner": set by the store on its setup page; the environment never overwrites it. */
  configuredBy: "env" | "owner";
  /** The operator renamed the store by command; for an environment store, SETAREH_MERCHANT_NAME no longer applies. */
  nameSetByOperator: boolean;
  activatedAt: string | null;
  /** When the store was registered; null for those registered before this was recorded. */
  createdAt: string | null;
};

/** Ids a native store may take: they double as its `shop_domain`, so they can never look like a domain. */
const NATIVE_MERCHANT_ID = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export type NativeCatalogStatus = "active" | "draft" | "archived";
export type NativeInventoryPolicy = "DENY" | "CONTINUE";

/** One sellable row of a native store's catalog. Prices are whole Chilean pesos, tax included. */
export type NativeVariantRecord = {
  id: string; merchantId: string; productId: string; productTitle: string; productHandle: string; sku: string; title: string; priceClp: number;
  /** Units on hand; null means the store does not track stock for this variant. */
  stock: number | null;
  policy: NativeInventoryPolicy; status: NativeCatalogStatus; imageUrl: string | null;
};

/** What an import writes for one SKU; the variant is found by (store, sku), so its id survives re-imports. */
export type NativeCatalogRow = { sku: string; product: string; variant: string; priceClp: number; stock: number | null; policy: NativeInventoryPolicy; imageUrl: string | null; status: NativeCatalogStatus };

/** What an import does with the stock of a SKU the store already has: keep what is on record, or take the file's. */
export type CatalogStockMode = "keep" | "replace";
/** What an import did with one row. "unchanged": the store already had exactly this. */
export type CatalogWriteResult = { sku: string; variantId: string; action: "created" | "updated" | "unchanged" };

/** An item as it was when the draft was created: a later change of price or title never reaches it. */
export type NativeDraftItem = { variantId: string; sku: string; title: string; quantity: number; unitPriceClp: number };

/** A native store's draft and, once paid, the order it became (same row: a draft becomes at most one order). */
export type NativeDraftRecord = {
  id: string; merchantId: string; number: number; quoteId: string; status: "open" | "completed"; test: boolean; note: string;
  email: string; shippingAddressJson: string; shippingTitle: string | null; shippingClp: number; totalClp: number; createdAt: string;
  items: NativeDraftItem[];
  order: { id: string; number: number; completedAt: string; paymentEvidenceJson: string | null } | null;
  /** Set once the retention policy blanked `email` and `shippingAddressJson` (purgePersonalData). */
  personalDataPurgedAt?: string | null;
};

/**
 * `expiresAt` null means the key does not expire. No key is issued without an expiry, and the keys that
 * existed before expiry did were given one when the database was migrated (review, P12).
 */
export type AgentKeyRecord = { id: string; merchantId: string; label: string; prefix: string; createdAt: string; revokedAt: string | null; lastUsedAt: string | null; expiresAt: string | null };

/** How long a key issued before expiry existed keeps working, counted from its creation (review, P12). */
export const LEGACY_AGENT_KEY_DAYS = 90;
/** A key already older than that is not cut off by the migration itself: it gets this long to be rotated. */
export const LEGACY_AGENT_KEY_MIN_DAYS = 14;

/** A second quote tried to record a Stellar transaction that already settles another one. */
export class TransactionAlreadyRecordedError extends Error {
  constructor(readonly transactionHash: string) { super("Transaction already settles another quote."); this.name = "TransactionAlreadyRecordedError"; }
}

/**
 * A Shopify store asked to register under an id another store already holds: a native store can be created
 * with any id, including the handle of a Shopify domain that installs later. Nothing is written.
 */
export class MerchantIdTakenError extends Error {
  constructor(readonly merchantId: string) { super(`The id ${merchantId} already belongs to another store.`); this.name = "MerchantIdTakenError"; }
}

/** How long a native draft with no quote at all is kept before it is removed (a quote is written right after its draft). */
const ORPHAN_DRAFT_GRACE_MS = 24 * 60 * 60_000;

/** Statuses in which a quote's amount counts against the store's daily cap: paid, in flight, or held for a person. */
const DAILY_CAP_COMMITTED: QuoteStatus[] = ["payment_submitted", "payment_settled", "creating_shopify_order", "created", "payment_unknown", "manual_review", "out_of_stock", "shopify_failed"];

export type SetupTokenLookup = { shop: string; expiresAt: string; state: "live" | "expired" | "used" };

/** How long a spent or expired setup link keeps naming its store before it is forgotten. */
const SETUP_TOKEN_RETENTION_MS = 7 * 24 * 60 * 60_000;

/** The merchant id of a store: the part of its Shopify domain before ".myshopify.com". */
export function merchantIdFromShop(shopDomain: string) {
  return shopDomain.trim().toLowerCase().replace(/\.myshopify\.com$/, "");
}

function now() { return new Date().toISOString(); }

const NATIVE_PRODUCT_PREFIX = "gid://setareh/Product/";

const NATIVE_VARIANT_SELECT = "SELECT v.*, p.title AS product_title, p.handle AS product_handle FROM native_variant v JOIN native_product p ON p.id = v.product_id";

/** A URL-safe handle from a product title, as Shopify derives one: "Gato Mágico (azul)" becomes "gato-magico-azul". */
function handleFrom(title: string) {
  return title.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "producto";
}

function nativeVariantFromRow(row: Record<string, unknown>): NativeVariantRecord {
  return {
    id: String(row.id), merchantId: String(row.merchant_id), productId: String(row.product_id), productTitle: String(row.product_title), productHandle: String(row.product_handle), sku: String(row.sku), title: String(row.title), priceClp: Number(row.price_clp),
    stock: row.stock === null || row.stock === undefined ? null : Number(row.stock), policy: row.policy === "CONTINUE" ? "CONTINUE" : "DENY", status: row.status === "active" ? "active" : row.status === "archived" ? "archived" : "draft", imageUrl: row.image_url === null || row.image_url === undefined ? null : String(row.image_url),
  };
}

export class SetarehDatabase {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    this.migrate();
  }

  private migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS merchant (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, shop_domain TEXT NOT NULL,
        shopify_credentials_ref TEXT NOT NULL DEFAULT 'env:SHOPIFY_CLIENT_ID',
        stellar_recipient TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1
      ) STRICT;
      CREATE TABLE IF NOT EXISTS quote (
        id TEXT PRIMARY KEY, merchant_id TEXT NOT NULL, status TEXT NOT NULL,
        currency_shopify TEXT NOT NULL, total_shopify TEXT NOT NULL,
        currency_payment TEXT NOT NULL, total_usdc TEXT NOT NULL, fx_rate TEXT NOT NULL, fx_source TEXT NOT NULL DEFAULT 'configured_demo_rate',
        expires_at TEXT NOT NULL, shipping_address_json TEXT NOT NULL,
        line_items_json TEXT NOT NULL, email TEXT NOT NULL, shopify_draft_order_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL,
        FOREIGN KEY (merchant_id) REFERENCES merchant(id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS payment (
        id TEXT PRIMARY KEY, quote_id TEXT NOT NULL UNIQUE, network TEXT NOT NULL,
        asset TEXT NOT NULL, amount TEXT NOT NULL, pay_to TEXT NOT NULL,
        payment_payload_hash TEXT, stellar_transaction_hash TEXT,
        facilitator_receipt_json TEXT, status TEXT NOT NULL, settled_at TEXT,
        FOREIGN KEY (quote_id) REFERENCES quote(id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS orders (
        id TEXT PRIMARY KEY, quote_id TEXT NOT NULL UNIQUE, shopify_order_id TEXT NOT NULL,
        shopify_order_name TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL,
        FOREIGN KEY (quote_id) REFERENCES quote(id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS payment_attempt (
        id TEXT PRIMARY KEY, quote_id TEXT NOT NULL, outcome TEXT NOT NULL, error_reason TEXT NOT NULL,
        facilitator_transaction TEXT, payer TEXT, amount TEXT, pay_to TEXT, signature_expiration_ledger INTEGER,
        created_at TEXT NOT NULL,
        FOREIGN KEY (quote_id) REFERENCES quote(id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS quote_event (
        id INTEGER PRIMARY KEY AUTOINCREMENT, quote_id TEXT NOT NULL, from_status TEXT, to_status TEXT NOT NULL,
        at TEXT NOT NULL, correlation_id TEXT,
        FOREIGN KEY (quote_id) REFERENCES quote(id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS quote_event_quote ON quote_event (quote_id, id);
      CREATE TABLE IF NOT EXISTS shopify_oauth_state (
        state TEXT PRIMARY KEY, shop TEXT NOT NULL, expires_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS shopify_installation (
        shop TEXT PRIMARY KEY, scope TEXT NOT NULL, status TEXT NOT NULL,
        access_token_enc TEXT, access_token_expires_at TEXT,
        refresh_token_enc TEXT, refresh_token_expires_at TEXT,
        installed_at TEXT NOT NULL, updated_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS agent_key (
        id TEXT PRIMARY KEY, merchant_id TEXT NOT NULL, label TEXT NOT NULL, prefix TEXT NOT NULL,
        key_hash TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, revoked_at TEXT, last_used_at TEXT,
        FOREIGN KEY (merchant_id) REFERENCES merchant(id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS merchant_setup_token (
        token_hash TEXT PRIMARY KEY, shop TEXT NOT NULL, expires_at TEXT NOT NULL, used_at TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS rate_hit (
        bucket TEXT NOT NULL, at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS rate_hit_bucket ON rate_hit (bucket, at);
      CREATE TABLE IF NOT EXISTS native_product (
        id TEXT PRIMARY KEY, merchant_id TEXT NOT NULL, title TEXT NOT NULL, handle TEXT NOT NULL, created_at TEXT NOT NULL,
        UNIQUE (merchant_id, title),
        FOREIGN KEY (merchant_id) REFERENCES merchant(id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS native_variant (
        id TEXT PRIMARY KEY, merchant_id TEXT NOT NULL, product_id TEXT NOT NULL, sku TEXT NOT NULL, title TEXT NOT NULL,
        price_clp INTEGER NOT NULL CHECK (price_clp > 0), stock INTEGER,
        policy TEXT NOT NULL DEFAULT 'DENY' CHECK (policy IN ('DENY', 'CONTINUE')),
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'draft', 'archived')),
        image_url TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        UNIQUE (merchant_id, sku),
        FOREIGN KEY (merchant_id) REFERENCES merchant(id),
        FOREIGN KEY (product_id) REFERENCES native_product(id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS native_draft (
        id TEXT PRIMARY KEY, merchant_id TEXT NOT NULL, number INTEGER NOT NULL, quote_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'completed')),
        test INTEGER NOT NULL DEFAULT 0, note TEXT NOT NULL, email TEXT NOT NULL, shipping_address_json TEXT NOT NULL,
        shipping_title TEXT, shipping_clp INTEGER NOT NULL DEFAULT 0 CHECK (shipping_clp >= 0), total_clp INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        order_id TEXT UNIQUE, order_number INTEGER, completed_at TEXT, payment_evidence_json TEXT,
        UNIQUE (merchant_id, number), UNIQUE (merchant_id, order_number),
        FOREIGN KEY (merchant_id) REFERENCES merchant(id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS native_draft_item (
        draft_id TEXT NOT NULL, position INTEGER NOT NULL, variant_id TEXT NOT NULL, sku TEXT NOT NULL, title TEXT NOT NULL,
        quantity INTEGER NOT NULL CHECK (quantity > 0), unit_price_clp INTEGER NOT NULL,
        PRIMARY KEY (draft_id, position),
        FOREIGN KEY (draft_id) REFERENCES native_draft(id) ON DELETE CASCADE,
        FOREIGN KEY (variant_id) REFERENCES native_variant(id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS native_sequence (
        merchant_id TEXT NOT NULL, name TEXT NOT NULL, value INTEGER NOT NULL,
        PRIMARY KEY (merchant_id, name),
        FOREIGN KEY (merchant_id) REFERENCES merchant(id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS woocommerce_store (
        merchant_id TEXT PRIMARY KEY, store_url TEXT NOT NULL,
        consumer_key_enc TEXT NOT NULL, consumer_secret_enc TEXT NOT NULL,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        FOREIGN KEY (merchant_id) REFERENCES merchant(id)
      ) STRICT;
    `);
    const merchantColumns = this.db.prepare("PRAGMA table_info(merchant)").all() as Array<{ name: string }>;
    if (!merchantColumns.some((column) => column.name === "shopify_credentials_ref")) {
      this.db.exec("ALTER TABLE merchant ADD COLUMN shopify_credentials_ref TEXT NOT NULL DEFAULT 'env:SHOPIFY_CLIENT_ID'");
    }
    if (!merchantColumns.some((column) => column.name === "status")) {
      // D2: every store carries its own network, caps and lifecycle. Existing rows were selling already, so they stay active.
      this.db.exec(`
        ALTER TABLE merchant ADD COLUMN network TEXT NOT NULL DEFAULT 'stellar:testnet';
        ALTER TABLE merchant ADD COLUMN max_order_usdc REAL;
        ALTER TABLE merchant ADD COLUMN max_day_usdc REAL;
        ALTER TABLE merchant ADD COLUMN status TEXT NOT NULL DEFAULT 'active';
        ALTER TABLE merchant ADD COLUMN configured_by TEXT NOT NULL DEFAULT 'env';
        ALTER TABLE merchant ADD COLUMN activated_at TEXT;
      `);
    }
    if (!merchantColumns.some((column) => column.name === "name_set_by_operator")) {
      // Set by `npm run merchant -- rename`; from then on the environment's SETAREH_MERCHANT_NAME no longer overwrites the name.
      this.db.exec("ALTER TABLE merchant ADD COLUMN name_set_by_operator INTEGER NOT NULL DEFAULT 0");
    }
    if (!merchantColumns.some((column) => column.name === "platform")) {
      // Every store before this column was a Shopify store.
      this.db.exec("ALTER TABLE merchant ADD COLUMN platform TEXT NOT NULL DEFAULT 'shopify'");
    }
    if (!merchantColumns.some((column) => column.name === "created_at")) {
      this.db.exec("ALTER TABLE merchant ADD COLUMN created_at TEXT");
    }
    const setupTokenColumns = this.db.prepare("PRAGMA table_info(merchant_setup_token)").all() as Array<{ name: string }>;
    if (!setupTokenColumns.some((column) => column.name === "used_at")) {
      this.db.exec("ALTER TABLE merchant_setup_token ADD COLUMN used_at TEXT");
    }
    const quoteColumns = this.db.prepare("PRAGMA table_info(quote)").all() as Array<{ name: string }>;
    if (!quoteColumns.some((column) => column.name === "network")) {
      // D4: a quote keeps the network it was priced on. Every quote before this column was a testnet quote.
      this.db.exec("ALTER TABLE quote ADD COLUMN network TEXT NOT NULL DEFAULT 'stellar:testnet'");
    }
    if (!quoteColumns.some((column) => column.name === "pay_to")) {
      // A quote keeps the payout address it was priced with. Older quotes have none and use their store's current one.
      this.db.exec("ALTER TABLE quote ADD COLUMN pay_to TEXT");
    }
    if (!quoteColumns.some((column) => column.name === "agent_key_id")) {
      this.db.exec("ALTER TABLE quote ADD COLUMN agent_key_id TEXT");
    }
    this.renameLegacyMerchantIds();
    if (!quoteColumns.some((column) => column.name === "fx_source")) {
      this.db.exec("ALTER TABLE quote ADD COLUMN fx_source TEXT NOT NULL DEFAULT 'configured_demo_rate'");
    }
    if (!quoteColumns.some((column) => column.name === "personal_data_purged_at")) {
      this.db.exec("ALTER TABLE quote ADD COLUMN personal_data_purged_at TEXT");
    }
    if (!quoteColumns.some((column) => column.name === "fx_observed_at")) {
      // A quote keeps when its rate was observed at the source. Older quotes used a configured rate and have none.
      this.db.exec("ALTER TABLE quote ADD COLUMN fx_observed_at TEXT");
    }
    const nativeDraftColumns = this.db.prepare("PRAGMA table_info(native_draft)").all() as Array<{ name: string }>;
    if (!nativeDraftColumns.some((column) => column.name === "personal_data_purged_at")) {
      // The retention policy reaches the buyer data a native store's order keeps, as it does a quote's.
      this.db.exec("ALTER TABLE native_draft ADD COLUMN personal_data_purged_at TEXT");
    }
    const agentKeyColumns = this.db.prepare("PRAGMA table_info(agent_key)").all() as Array<{ name: string }>;
    if (!agentKeyColumns.some((column) => column.name === "expires_at")) {
      // Keys issued before this column keep working without an expiry; new ones get one.
      this.db.exec("ALTER TABLE agent_key ADD COLUMN expires_at TEXT");
    }
    this.expireLegacyAgentKeys();
    const paymentColumns = this.db.prepare("PRAGMA table_info(payment)").all() as Array<{ name: string }>;
    if (!paymentColumns.some((column) => column.name === "verified_at")) {
      // Set only once Stellar RPC and Horizon both confirmed the transfer; an order needs it.
      this.db.exec("ALTER TABLE payment ADD COLUMN verified_at TEXT");
      this.db.exec("ALTER TABLE payment ADD COLUMN verification_json TEXT");
    }
    this.ensureUniqueTransactionIndex();
    this.migrateStorePanel();
  }

  /**
   * Second barrier of the review's P2: the database itself refuses a Stellar transaction on two payments,
   * whatever the code above it does. Hashes are compared as lowercase hex. If rows that share a hash already
   * exist the index cannot be built; the service still starts (the check in the code still applies) and says
   * so loudly, and `transactionIndexStatus` lets doctor report it until an operator resolves those rows.
   */
  private ensureUniqueTransactionIndex() {
    const duplicates = this.duplicateTransactionHashes();
    if (duplicates.length > 0) {
      log("error", "payment.transaction_index_missing", { reason: "duplicate_transaction_hashes", amount: duplicates.length });
      return;
    }
    this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS payment_transaction_hash ON payment (lower(stellar_transaction_hash)) WHERE stellar_transaction_hash IS NOT NULL AND stellar_transaction_hash <> ''");
  }

  private duplicateTransactionHashes(): string[] {
    const rows = this.db.prepare("SELECT lower(stellar_transaction_hash) AS hash FROM payment WHERE stellar_transaction_hash IS NOT NULL AND stellar_transaction_hash <> '' GROUP BY lower(stellar_transaction_hash) HAVING COUNT(*) > 1").all() as Array<{ hash: string }>;
    return rows.map((row) => String(row.hash));
  }

  /** Whether the unique index over the transaction hash exists, and the hashes that prevent it if not. */
  transactionIndexStatus(): { unique: boolean; duplicates: string[] } {
    const index = this.db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'index' AND name = 'payment_transaction_hash'").get() as { present: number } | undefined;
    return { unique: Boolean(index), duplicates: index ? [] : this.duplicateTransactionHashes() };
  }

  /**
   * Keys issued before expiry existed had none, so they never stopped working (review, P12). Each one now
   * expires LEGACY_AGENT_KEY_DAYS after it was created, and never sooner than LEGACY_AGENT_KEY_MIN_DAYS from
   * this migration, so no buyer is cut off without time to receive a rotated key. Runs once per key:
   * afterwards no row has a null expiry. Revoked keys get a date too; they stay revoked.
   */
  private expireLegacyAgentKeys(at = new Date()) {
    const rows = this.db.prepare("SELECT id, created_at FROM agent_key WHERE expires_at IS NULL").all() as Array<{ id: string; created_at: string }>;
    if (rows.length === 0) return;
    const day = 24 * 60 * 60_000;
    const floor = at.getTime() + LEGACY_AGENT_KEY_MIN_DAYS * day;
    const update = this.db.prepare("UPDATE agent_key SET expires_at = ? WHERE id = ? AND expires_at IS NULL");
    for (const row of rows) {
      const created = new Date(String(row.created_at)).getTime();
      const natural = Number.isNaN(created) ? floor : created + LEGACY_AGENT_KEY_DAYS * day;
      update.run(new Date(Math.max(natural, floor)).toISOString(), row.id);
    }
    log("warn", "agent_key.legacy_expiry_set", { amount: rows.length, reason: `keys without expiry now expire ${LEGACY_AGENT_KEY_DAYS} days after creation, at least ${LEGACY_AGENT_KEY_MIN_DAYS} days from now` });
  }

  /**
   * Until D2 the pilot store's id was whatever SETAREH_MERCHANT_ID said (its default, "micohstore", even
   * for another store). Ids now derive from the Shopify domain, so a legacy row is renamed together with
   * every quote that points at it, in one transaction. Idempotent: rows that already match are untouched.
   */
  private renameLegacyMerchantIds() {
    const rows = this.db.prepare("SELECT id, shop_domain FROM merchant").all() as Array<{ id: string; shop_domain: string }>;
    for (const row of rows) {
      const target = merchantIdFromShop(row.shop_domain);
      if (!target || target === row.id) continue;
      if (rows.some((other) => other.id === target)) {
        log("warn", "merchant.rename_skipped", { reason: "target_id_exists", merchantId: row.id });
        continue;
      }
      this.db.exec("BEGIN");
      try {
        // Parent and children change inside the same transaction; the constraint is checked at COMMIT.
        this.db.exec("PRAGMA defer_foreign_keys = ON");
        this.db.prepare("UPDATE merchant SET id = ? WHERE id = ?").run(target, row.id);
        const quotes = this.db.prepare("UPDATE quote SET merchant_id = ? WHERE merchant_id = ?").run(target, row.id).changes;
        this.db.prepare("UPDATE agent_key SET merchant_id = ? WHERE merchant_id = ?").run(target, row.id);
        this.db.exec("COMMIT");
        log("info", "merchant.renamed", { merchantId: target, from: row.id, amount: Number(quotes) });
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    }
  }

  /**
   * Registers or refreshes a store from this instance's environment. Once the store itself has set its
   * payout address and caps (configured_by = 'owner'), the environment no longer overwrites them. A name
   * the operator set with `merchant rename` also wins over SETAREH_MERCHANT_NAME, and the start log says so.
   */
  upsertMerchant(merchant: { id: string; name: string; shopDomain: string; shopifyCredentialsRef?: string; stellarRecipient: string; maxOrderUsdc?: number | null; maxDayUsdc?: number | null }) {
    const at = now();
    const existing = this.getMerchant(merchant.id);
    if (existing?.configuredBy === "env" && existing.nameSetByOperator && existing.name !== merchant.name) {
      log("warn", "merchant.env_name_ignored", { merchantId: merchant.id, reason: "renamed_by_operator" });
    }
    this.db.prepare(`INSERT INTO merchant (id, name, shop_domain, shopify_credentials_ref, stellar_recipient, max_order_usdc, max_day_usdc, status, configured_by, activated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', 'env', ?)
      ON CONFLICT(id) DO UPDATE SET name = CASE WHEN merchant.name_set_by_operator = 1 THEN merchant.name ELSE excluded.name END, shop_domain = excluded.shop_domain, shopify_credentials_ref = excluded.shopify_credentials_ref,
        stellar_recipient = excluded.stellar_recipient, max_order_usdc = COALESCE(excluded.max_order_usdc, merchant.max_order_usdc), max_day_usdc = COALESCE(excluded.max_day_usdc, merchant.max_day_usdc),
        activated_at = COALESCE(merchant.activated_at, excluded.activated_at)
      WHERE merchant.configured_by = 'env'`).run(
      merchant.id, merchant.name, merchant.shopDomain, merchant.shopifyCredentialsRef ?? "env:SHOPIFY_CLIENT_ID", merchant.stellarRecipient, merchant.maxOrderUsdc ?? null, merchant.maxDayUsdc ?? null, at,
    );
  }

  getMerchant(id: string): MerchantRecord | undefined {
    const row = this.db.prepare("SELECT * FROM merchant WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? this.merchantFromRow(row) : undefined;
  }

  getMerchantByShop(shopDomain: string): MerchantRecord | undefined {
    const row = this.db.prepare("SELECT * FROM merchant WHERE shop_domain = ?").get(shopDomain.toLowerCase()) as Record<string, unknown> | undefined;
    return row ? this.merchantFromRow(row) : undefined;
  }

  listMerchants(): MerchantRecord[] {
    return (this.db.prepare("SELECT * FROM merchant ORDER BY id").all() as Array<Record<string, unknown>>).map((row) => this.merchantFromRow(row));
  }

  /**
   * A store approved the app through OAuth. A new store starts in pending_setup with no payout address;
   * a store coming back after an uninstall is active again only if its setup was already complete.
   * Throws MerchantIdTakenError when the handle of the domain is already the id of another store.
   */
  registerInstalledMerchant(shopDomain: string): MerchantRecord {
    const shop = shopDomain.toLowerCase();
    const existing = this.getMerchantByShop(shop);
    if (!existing) {
      const id = merchantIdFromShop(shop);
      // The id is the primary key of every kind of store: refused by name here, not by the constraint.
      if (this.getMerchant(id)) throw new MerchantIdTakenError(id);
      this.db.prepare("INSERT INTO merchant (id, name, shop_domain, stellar_recipient, status, configured_by) VALUES (?, ?, ?, '', 'pending_setup', 'owner')").run(id, id, shop);
      log("info", "merchant.registered", { merchantId: id, status: "pending_setup" });
    } else if (existing.status === "disabled") {
      const complete = Boolean(existing.stellarRecipient) && existing.maxOrderUsdc !== null && existing.maxDayUsdc !== null;
      this.db.prepare("UPDATE merchant SET status = ? WHERE id = ?").run(complete ? "active" : "pending_setup", existing.id);
      log("info", "merchant.reinstalled", { merchantId: existing.id, status: complete ? "active" : "pending_setup" });
    }
    return this.getMerchantByShop(shop)!;
  }

  /** The store's own setup: payout address and caps. Activates it and takes it out of the environment's hands. */
  completeMerchantSetup(input: { shopDomain: string; name: string; stellarRecipient: string; maxOrderUsdc: number; maxDayUsdc: number }): MerchantRecord {
    const existing = this.getMerchantByShop(input.shopDomain);
    if (!existing) throw new Error("Merchant not found.");
    this.db.prepare("UPDATE merchant SET name = ?, name_set_by_operator = 0, stellar_recipient = ?, max_order_usdc = ?, max_day_usdc = ?, status = 'active', configured_by = 'owner', activated_at = COALESCE(activated_at, ?) WHERE id = ?")
      .run(input.name, input.stellarRecipient, input.maxOrderUsdc, input.maxDayUsdc, now(), existing.id);
    const action = !existing.stellarRecipient ? "recipient_set" : existing.stellarRecipient !== input.stellarRecipient ? "recipient_changed" : "recipient_unchanged";
    log(action === "recipient_changed" ? "warn" : "info", "merchant.setup_completed", { merchantId: existing.id, action });
    return this.getMerchant(existing.id)!;
  }

  /** Operator-side caps (migration of the pilot store, mainnet canary). Does not touch the payout address. */
  setMerchantLimits(id: string, limits: { maxOrderUsdc: number; maxDayUsdc: number }) {
    return this.db.prepare("UPDATE merchant SET max_order_usdc = ?, max_day_usdc = ? WHERE id = ?").run(limits.maxOrderUsdc, limits.maxDayUsdc, id).changes === 1;
  }

  /** Operator-only (npm run merchant -- network). The setup page never calls this. Quotes keep the network they were priced on. */
  setMerchantNetwork(id: string, network: string) {
    return this.db.prepare("UPDATE merchant SET network = ? WHERE id = ?").run(network, id).changes === 1;
  }

  /**
   * Operator-only: moves a store to a network and to the payout account it uses there, in one write, so no
   * quote is ever priced on the new network with the old account.
   */
  setMerchantNetworkAndPayout(id: string, network: string, stellarRecipient: string) {
    return this.db.prepare("UPDATE merchant SET network = ?, stellar_recipient = ?, configured_by = 'owner' WHERE id = ?").run(network, stellarRecipient, id).changes === 1;
  }

  /** Operator-side display name, for a store left with its technical id as name. Pins it against the environment. */
  setMerchantName(id: string, name: string) {
    return this.db.prepare("UPDATE merchant SET name = ?, name_set_by_operator = 1 WHERE id = ?").run(name, id).changes === 1;
  }

  setMerchantStatus(id: string, status: MerchantStatus) {
    return this.db.prepare("UPDATE merchant SET status = ? WHERE id = ?").run(status, id).changes === 1;
  }

  /**
   * USDC a store already has committed in a period on one network: paid or in-flight quotes, plus unpaid
   * quotes that can still be paid. Testnet USDC has no value, so it never counts against a pubnet cap.
   */
  committedUsdc(merchantId: string, since: string, at = now(), network = "stellar:testnet", until?: string): number {
    // `until` closes the period (exclusive): the sum of one UTC day that is already over.
    const row = this.db.prepare(`SELECT COALESCE(SUM(CAST(total_usdc AS REAL)), 0) AS total FROM quote
      WHERE merchant_id = ? AND network = ? AND created_at >= ?${until ? " AND created_at < ?" : ""} AND (status IN (${DAILY_CAP_COMMITTED.map(() => "?").join(", ")}) OR (status IN ('quoted', 'payment_required') AND expires_at > ?))`)
      .get(...[merchantId, network, since, ...(until ? [until] : []), ...DAILY_CAP_COMMITTED, at]) as { total: number };
    return Number(row.total);
  }

  /** Status and expiry of a store's quotes on one network, for the operator's report after a change of network. */
  listQuotesOfMerchant(merchantId: string, network: string): Array<{ quoteId: string; status: QuoteStatus; expiresAt: string }> {
    const rows = this.db.prepare("SELECT id, status, expires_at FROM quote WHERE merchant_id = ? AND network = ?").all(merchantId, network) as Array<{ id: string; status: QuoteStatus; expires_at: string }>;
    return rows.map((row) => ({ quoteId: row.id, status: row.status, expiresAt: row.expires_at }));
  }

  /** Stores only the hash of an agent key; the key itself is shown once by whoever created it. */
  createAgentKey(input: { id: string; merchantId: string; label: string; prefix: string; keyHash: string; expiresAt?: string | null }): AgentKeyRecord {
    const createdAt = now();
    const expiresAt = input.expiresAt ?? null;
    this.db.prepare("INSERT INTO agent_key (id, merchant_id, label, prefix, key_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(input.id, input.merchantId, input.label, input.prefix, input.keyHash, createdAt, expiresAt);
    return { id: input.id, merchantId: input.merchantId, label: input.label, prefix: input.prefix, createdAt, revokedAt: null, lastUsedAt: null, expiresAt };
  }

  /** The active key with this hash, if any; revoked and expired keys never match. */
  findAgentKey(keyHash: string, at = now()): AgentKeyRecord | undefined {
    const row = this.db.prepare("SELECT * FROM agent_key WHERE key_hash = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)").get(keyHash, at) as Record<string, unknown> | undefined;
    return row ? this.agentKeyFromRow(row) : undefined;
  }

  touchAgentKey(id: string) { this.db.prepare("UPDATE agent_key SET last_used_at = ? WHERE id = ?").run(now(), id); }

  listAgentKeys(merchantId?: string): AgentKeyRecord[] {
    const rows = (merchantId ? this.db.prepare("SELECT * FROM agent_key WHERE merchant_id = ? ORDER BY created_at").all(merchantId) : this.db.prepare("SELECT * FROM agent_key ORDER BY merchant_id, created_at").all()) as Array<Record<string, unknown>>;
    return rows.map((row) => this.agentKeyFromRow(row));
  }

  /** Keys that are not revoked, by id or public prefix (a prefix is random and practically unique, but it is not a constraint). */
  findAgentKeysByIdOrPrefix(idOrPrefix: string): AgentKeyRecord[] {
    const rows = this.db.prepare("SELECT * FROM agent_key WHERE (id = ? OR prefix = ?) AND revoked_at IS NULL ORDER BY created_at").all(idOrPrefix, idOrPrefix) as Array<Record<string, unknown>>;
    return rows.map((row) => this.agentKeyFromRow(row));
  }

  /** Brings a key's expiry forward; it never extends it. Used by rotation to give the old key a short overlap. */
  shortenAgentKey(id: string, expiresAt: string) {
    return this.db.prepare("UPDATE agent_key SET expires_at = ? WHERE id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)").run(expiresAt, id, expiresAt).changes === 1;
  }

  /** Runs `work` in one transaction: all of its writes happen, or none. */
  transaction<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Accepts the key id or its public prefix. */
  revokeAgentKey(idOrPrefix: string) {
    return Number(this.db.prepare("UPDATE agent_key SET revoked_at = ? WHERE (id = ? OR prefix = ?) AND revoked_at IS NULL").run(now(), idOrPrefix, idOrPrefix).changes);
  }

  /**
   * A new link supersedes any earlier one of the same shop (it expires at once). Spent and expired rows
   * are kept for SETUP_TOKEN_RETENTION_MS so an old link can still say which store it was for; after that
   * they are deleted and the link is indistinguishable from one that never existed.
   */
  createSetupToken(tokenHash: string, shop: string, expiresAt: string, at = Date.now()) {
    this.db.prepare("DELETE FROM merchant_setup_token WHERE expires_at <= ?").run(new Date(at - SETUP_TOKEN_RETENTION_MS).toISOString());
    this.db.prepare("UPDATE merchant_setup_token SET expires_at = ? WHERE shop = ? AND used_at IS NULL AND expires_at > ?").run(new Date(at).toISOString(), shop, new Date(at).toISOString());
    this.db.prepare("INSERT INTO merchant_setup_token (token_hash, shop, expires_at) VALUES (?, ?, ?)").run(tokenHash, shop, expiresAt);
  }

  /** Reads a setup token without spending it (the form is shown first, saved later). */
  findSetupToken(tokenHash: string, at = Date.now()): SetupTokenLookup | undefined {
    const row = this.db.prepare("SELECT shop, expires_at, used_at FROM merchant_setup_token WHERE token_hash = ?").get(tokenHash) as { shop: string; expires_at: string; used_at: string | null } | undefined;
    if (!row) return undefined;
    const state = row.used_at !== null ? "used" : new Date(row.expires_at).getTime() <= at ? "expired" : "live";
    return { shop: row.shop, expiresAt: row.expires_at, state };
  }

  /** Spends the token in the statement that checks it, so one link saves a store's setup at most once. */
  consumeSetupToken(tokenHash: string, at = Date.now()): { shop: string } | undefined {
    const iso = new Date(at).toISOString();
    const row = this.db.prepare("UPDATE merchant_setup_token SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ? RETURNING shop").get(iso, tokenHash, iso) as { shop: string } | undefined;
    return row ? { shop: String(row.shop) } : undefined;
  }

  /** Sliding-window rate limit kept on disk, so a restart does not hand every client a fresh quota. */
  allowRateHit(bucket: string, limit: number, windowMs: number, at = Date.now()) {
    const since = at - windowMs;
    this.db.prepare("DELETE FROM rate_hit WHERE bucket = ? AND at <= ?").run(bucket, since);
    const { n } = this.db.prepare("SELECT COUNT(*) AS n FROM rate_hit WHERE bucket = ?").get(bucket) as { n: number };
    if (Number(n) >= limit) return false;
    this.db.prepare("INSERT INTO rate_hit (bucket, at) VALUES (?, ?)").run(bucket, at);
    return true;
  }

  /** Drops hits of buckets nobody asked about again; called by the settlement worker's daily pass. */
  pruneRateHits(olderThan: number) { return Number(this.db.prepare("DELETE FROM rate_hit WHERE at <= ?").run(olderThan).changes); }

  createQuote(input: Omit<QuoteRecord, "createdAt" | "fxSource" | "network"> & { fxSource?: string; network?: string }): QuoteRecord {
    const quote: QuoteRecord = { ...input, network: input.network ?? "stellar:testnet", fxSource: input.fxSource ?? "configured_demo_rate", createdAt: now() };
    this.db.prepare(`INSERT INTO quote (id, merchant_id, agent_key_id, network, status, currency_shopify, total_shopify, currency_payment, total_usdc, fx_rate, fx_source, expires_at, shipping_address_json, line_items_json, email, shopify_draft_order_id, idempotency_key, created_at, pay_to, fx_observed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(quote.id, quote.merchantId, quote.agentKeyId ?? null, quote.network, quote.status, quote.currencyShopify, quote.totalShopify, quote.currencyPayment, quote.totalUsdc, quote.fxRate, quote.fxSource, quote.expiresAt, quote.shippingAddressJson, quote.lineItemsJson, quote.email, quote.shopifyDraftOrderId, quote.idempotencyKey, quote.createdAt, quote.payTo ?? null, quote.fxObservedAt ?? null);
    this.recordTransition(quote.id, null, quote.status);
    return quote;
  }

  getQuote(id: string): QuoteRecord | undefined {
    const row = this.db.prepare("SELECT * FROM quote WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? this.quoteFromRow(row) : undefined;
  }

  getUsableQuote(id: string): QuoteRecord {
    const quote = this.getQuote(id);
    if (!quote) throw new Error("Quote not found.");
    // Expiry only gates new payments. Once a settlement is claimed, its outcome must be recorded.
    if (new Date(quote.expiresAt).getTime() <= Date.now() && ["quoted", "payment_required"].includes(quote.status)) {
      this.updateQuoteStatus(id, "expired");
      quote.status = "expired";
    }
    if (quote.status === "expired") throw new Error("Quote expired. Create a new quote before paying.");
    if (quote.status !== "quoted" && quote.status !== "payment_required" && quote.status !== "payment_submitted" && quote.status !== "payment_settled" && quote.status !== "creating_shopify_order") {
      throw new Error(`Quote is not payable in status ${quote.status}.`);
    }
    return quote;
  }

  updateQuoteStatus(id: string, status: QuoteStatus) {
    this.changeStatus(id, status);
  }

  /**
   * Every quote status change goes through here, so each one is audited in quote_event and logged with
   * the current correlation ID. `from`/`extraCondition` make the change conditional; the read and the
   * update run back to back on the synchronous SQLite handle, so `from_status` is exact.
   */
  private changeStatus(id: string, to: QuoteStatus, from?: QuoteStatus, extraCondition = "", ...extraParams: string[]) {
    const current = this.db.prepare("SELECT status FROM quote WHERE id = ?").get(id) as { status: QuoteStatus } | undefined;
    if (!current || (from !== undefined && current.status !== from)) return false;
    const changed = this.db.prepare(`UPDATE quote SET status = ? WHERE id = ? AND status = ?${extraCondition}`).run(to, id, current.status, ...extraParams).changes === 1;
    if (changed && current.status !== to) this.recordTransition(id, current.status, to);
    return changed;
  }

  private recordTransition(quoteId: string, from: QuoteStatus | null, to: QuoteStatus) {
    const correlationId = currentCorrelationId() ?? null;
    this.db.prepare("INSERT INTO quote_event (quote_id, from_status, to_status, at, correlation_id) VALUES (?, ?, ?, ?, ?)").run(quoteId, from, to, now(), correlationId);
    log(to === "manual_review" || to === "payment_unknown" ? "warn" : "info", "quote.status", { quoteId, from: from ?? "none", to });
  }

  getQuoteEvents(quoteId: string): Array<{ from: QuoteStatus | null; to: QuoteStatus; at: string; correlationId: string | null }> {
    const rows = this.db.prepare("SELECT from_status, to_status, at, correlation_id FROM quote_event WHERE quote_id = ? ORDER BY id").all(quoteId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({ from: (row.from_status ?? null) as QuoteStatus | null, to: row.to_status as QuoteStatus, at: String(row.at), correlationId: row.correlation_id === null ? null : String(row.correlation_id) }));
  }

  recordPaymentSettled(input: { quoteId: string; network: string; asset: string; amount: string; payTo: string; paymentPayloadHash: string; transactionHash?: string; receipt: unknown }) {
    // A facilitator that reports success with an empty hash reported no hash: stored as none, never as a value two payments could share.
    const transactionHash = input.transactionHash?.trim() || null;
    try {
      this.db.prepare(`INSERT INTO payment (id, quote_id, network, asset, amount, pay_to, payment_payload_hash, stellar_transaction_hash, facilitator_receipt_json, status, settled_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'settled', ?)
        ON CONFLICT(quote_id) DO UPDATE SET stellar_transaction_hash = excluded.stellar_transaction_hash, facilitator_receipt_json = excluded.facilitator_receipt_json, status = 'settled', settled_at = excluded.settled_at`)
        .run(randomUUID(), input.quoteId, input.network, input.asset, input.amount, input.payTo, input.paymentPayloadHash, transactionHash, JSON.stringify(input.receipt), now());
    } catch (error) {
      // The unique index over the hash refused it: this transaction is already another quote's payment.
      if (transactionHash && error instanceof Error && /UNIQUE constraint failed/i.test(error.message) && /payment_transaction_hash|stellar_transaction_hash/i.test(error.message)) throw new TransactionAlreadyRecordedError(transactionHash);
      throw error;
    }
    this.updateQuoteStatus(input.quoteId, "payment_settled");
  }

  createOrder(input: Omit<OrderRecord, "id" | "createdAt">): OrderRecord {
    const existing = this.getOrderByQuote(input.quoteId);
    if (existing) return existing;
    const order: OrderRecord = { ...input, id: randomUUID(), createdAt: now() };
    this.db.prepare("INSERT INTO orders (id, quote_id, shopify_order_id, shopify_order_name, status, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(order.id, order.quoteId, order.shopifyOrderId, order.shopifyOrderName, order.status, order.createdAt);
    if (order.status === "created") this.updateQuoteStatus(order.quoteId, "created");
    return order;
  }

  updateOrderStatus(id: string, status: string) {
    this.db.prepare("UPDATE orders SET status = ? WHERE id = ?").run(status, id);
  }

  /** Moves a live quote to payment_submitted in one statement, so only one settlement can start per quote. */
  claimPaymentSubmission(quoteId: string) {
    return this.changeStatus(quoteId, "payment_submitted", "payment_required", " AND expires_at > ?", now());
  }

  /** Conditional status change; returns false when the quote was not in the expected status. */
  transitionQuote(quoteId: string, from: QuoteStatus, to: QuoteStatus) {
    return this.changeStatus(quoteId, to, from);
  }

  recordPaymentAttempt(input: Omit<PaymentAttemptRecord, "id" | "createdAt">): PaymentAttemptRecord {
    const attempt: PaymentAttemptRecord = { ...input, id: randomUUID(), createdAt: now() };
    this.db.prepare("INSERT INTO payment_attempt (id, quote_id, outcome, error_reason, facilitator_transaction, payer, amount, pay_to, signature_expiration_ledger, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(attempt.id, attempt.quoteId, attempt.outcome, attempt.errorReason, attempt.facilitatorTransaction, attempt.payer, attempt.amount, attempt.payTo, attempt.signatureExpirationLedger, attempt.createdAt);
    return attempt;
  }

  /** Who signed the payment of a quote, as read from the signed authorization when it was submitted; undefined if it could not be read. */
  getSignedPayer(quoteId: string): string | undefined {
    const row = this.db.prepare("SELECT payer FROM payment_attempt WHERE quote_id = ? AND payer IS NOT NULL ORDER BY created_at ASC, rowid ASC LIMIT 1").get(quoteId) as { payer: string } | undefined;
    return row?.payer;
  }

  getLatestPaymentAttempt(quoteId: string): PaymentAttemptRecord | undefined {
    const row = this.db.prepare("SELECT * FROM payment_attempt WHERE quote_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(quoteId) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    const text = (value: unknown) => (value === null || value === undefined ? null : String(value));
    return { id: String(row.id), quoteId: String(row.quote_id), outcome: row.outcome as PaymentAttemptRecord["outcome"], errorReason: String(row.error_reason), facilitatorTransaction: text(row.facilitator_transaction), payer: text(row.payer), amount: text(row.amount), payTo: text(row.pay_to), signatureExpirationLedger: row.signature_expiration_ledger === null ? null : Number(row.signature_expiration_ledger), createdAt: String(row.created_at) };
  }

  /** Quotes sitting in an intermediate status since before `olderThan`; each should have moved on within seconds. */
  listStuckQuotes(olderThan: string): Array<{ quoteId: string; status: QuoteStatus; since: string }> {
    const rows = this.db.prepare(`
      SELECT q.id AS quote_id, q.status, COALESCE(MAX(e.at), q.created_at) AS since
      FROM quote q LEFT JOIN quote_event e ON e.quote_id = q.id
      WHERE q.status IN ('payment_submitted', 'payment_settled', 'creating_shopify_order')
      GROUP BY q.id HAVING since < ? ORDER BY since`).all(olderThan) as Array<Record<string, unknown>>;
    return rows.map((row) => ({ quoteId: String(row.quote_id), status: row.status as QuoteStatus, since: String(row.since) }));
  }

  /** Quotes that need a person: unknown payments, manual review and stock lost after payment. */
  listQuotesNeedingReview(): Array<{ quoteId: string; status: QuoteStatus; since: string }> {
    const rows = this.db.prepare(`
      SELECT q.id AS quote_id, q.status, COALESCE(MAX(e.at), q.created_at) AS since
      FROM quote q LEFT JOIN quote_event e ON e.quote_id = q.id
      WHERE q.status IN ('payment_unknown', 'manual_review', 'out_of_stock') GROUP BY q.id ORDER BY since`).all() as Array<Record<string, unknown>>;
    return rows.map((row) => ({ quoteId: String(row.quote_id), status: row.status as QuoteStatus, since: String(row.since) }));
  }

  countQuotesByStatus(since?: string): Record<string, number> {
    const rows = this.db.prepare(`SELECT status, COUNT(*) AS n FROM quote WHERE created_at >= ? GROUP BY status`).all(since ?? "") as Array<{ status: string; n: number }>;
    return Object.fromEntries(rows.map((row) => [row.status, Number(row.n)]));
  }

  /** All status transitions since a date, oldest first, for funnel and latency metrics. */
  listQuoteEvents(since?: string): Array<{ quoteId: string; from: QuoteStatus | null; to: QuoteStatus; at: string }> {
    const rows = this.db.prepare("SELECT quote_id, from_status, to_status, at FROM quote_event WHERE at >= ? ORDER BY id").all(since ?? "") as Array<Record<string, unknown>>;
    return rows.map((row) => ({ quoteId: String(row.quote_id), from: (row.from_status ?? null) as QuoteStatus | null, to: row.to_status as QuoteStatus, at: String(row.at) }));
  }

  /** Which quote, if any, already owns a Stellar transaction; one transaction can settle only one quote. */
  getQuoteIdByTransaction(transactionHash: string): string | undefined {
    // A hash is hex: the same transaction written in another case is still the same transaction.
    const row = this.db.prepare("SELECT quote_id FROM payment WHERE lower(stellar_transaction_hash) = lower(?)").get(transactionHash) as { quote_id: string } | undefined;
    return row?.quote_id;
  }

  claimShopifyOrderCreation(quoteId: string) {
    return this.changeStatus(quoteId, "creating_shopify_order", "payment_settled");
  }

  getOrderByQuote(quoteId: string): OrderRecord | undefined {
    const row = this.db.prepare("SELECT * FROM orders WHERE quote_id = ?").get(quoteId) as Record<string, unknown> | undefined;
    return row ? this.orderFromRow(row) : undefined;
  }

  getOrder(id: string): OrderRecord | undefined {
    const row = this.db.prepare("SELECT * FROM orders WHERE id = ? OR shopify_order_id = ?").get(id, id) as Record<string, unknown> | undefined;
    return row ? this.orderFromRow(row) : undefined;
  }

  getPayment(quoteId: string) {
    return this.db.prepare("SELECT network, asset, amount, pay_to, stellar_transaction_hash, facilitator_receipt_json, status, settled_at, verified_at, verification_json FROM payment WHERE quote_id = ?").get(quoteId) as Record<string, unknown> | undefined;
  }

  /** Stores the two-source check of a settlement; `verifiedAt` is set only on a verified verdict. */
  recordPaymentVerification(quoteId: string, verification: unknown, verifiedAt: string | null) {
    this.db.prepare("UPDATE payment SET verification_json = ?, verified_at = COALESCE(verified_at, ?) WHERE quote_id = ?").run(JSON.stringify(verification), verifiedAt, quoteId);
  }

  /** Quotes in the given statuses with the time they entered the current status, oldest first. */
  listQuotesInStatuses(statuses: QuoteStatus[]): Array<{ quoteId: string; status: QuoteStatus; since: string }> {
    if (statuses.length === 0) return [];
    const rows = this.db.prepare(`
      SELECT q.id AS quote_id, q.status, COALESCE(MAX(e.at), q.created_at) AS since
      FROM quote q LEFT JOIN quote_event e ON e.quote_id = q.id
      WHERE q.status IN (${statuses.map(() => "?").join(", ")}) GROUP BY q.id ORDER BY since`).all(...statuses) as Array<Record<string, unknown>>;
    return rows.map((row) => ({ quoteId: String(row.quote_id), status: row.status as QuoteStatus, since: String(row.since) }));
  }

  /** Settled payments by verification state, for metrics. */
  countPaymentsByVerification(): { verified: number; unverified: number } {
    const row = this.db.prepare("SELECT SUM(CASE WHEN verified_at IS NULL THEN 0 ELSE 1 END) AS verified, SUM(CASE WHEN verified_at IS NULL THEN 1 ELSE 0 END) AS unverified FROM payment WHERE status = 'settled'").get() as { verified: number | null; unverified: number | null };
    return { verified: Number(row.verified ?? 0), unverified: Number(row.unverified ?? 0) };
  }

  createOAuthState(state: string, shop: string, expiresAt: string) {
    this.db.prepare("DELETE FROM shopify_oauth_state WHERE expires_at <= ?").run(now());
    this.db.prepare("INSERT INTO shopify_oauth_state (state, shop, expires_at) VALUES (?, ?, ?)").run(state, shop, expiresAt);
  }

  /** Deletes the nonce in the same statement that reads it, so a callback can be accepted at most once. */
  consumeOAuthState(state: string): { shop: string } | undefined {
    const row = this.db.prepare("DELETE FROM shopify_oauth_state WHERE state = ? RETURNING shop, expires_at").get(state) as { shop: string; expires_at: string } | undefined;
    if (!row || new Date(row.expires_at).getTime() <= Date.now()) return undefined;
    return { shop: row.shop };
  }

  saveShopifyInstallation(input: { shop: string; scope: string; accessTokenEnc: string; accessTokenExpiresAt: string | null; refreshTokenEnc: string | null; refreshTokenExpiresAt: string | null }) {
    const at = now();
    this.db.prepare(`INSERT INTO shopify_installation (shop, scope, status, access_token_enc, access_token_expires_at, refresh_token_enc, refresh_token_expires_at, installed_at, updated_at)
      VALUES (?, ?, 'active', ?, ?, ?, ?, ?, ?)
      ON CONFLICT(shop) DO UPDATE SET scope = excluded.scope, status = 'active', access_token_enc = excluded.access_token_enc, access_token_expires_at = excluded.access_token_expires_at,
        refresh_token_enc = excluded.refresh_token_enc, refresh_token_expires_at = excluded.refresh_token_expires_at, updated_at = excluded.updated_at,
        installed_at = CASE WHEN shopify_installation.status = 'active' THEN shopify_installation.installed_at ELSE excluded.installed_at END`)
      .run(input.shop, input.scope, input.accessTokenEnc, input.accessTokenExpiresAt, input.refreshTokenEnc, input.refreshTokenExpiresAt, at, at);
  }

  getShopifyInstallation(shop: string): ShopifyInstallationRecord | undefined {
    const row = this.db.prepare("SELECT * FROM shopify_installation WHERE shop = ?").get(shop) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    const text = (value: unknown) => (value === null || value === undefined ? null : String(value));
    return { shop: String(row.shop), scope: String(row.scope), status: row.status as ShopifyInstallationRecord["status"], accessTokenEnc: text(row.access_token_enc), accessTokenExpiresAt: text(row.access_token_expires_at), refreshTokenEnc: text(row.refresh_token_enc), refreshTokenExpiresAt: text(row.refresh_token_expires_at), installedAt: String(row.installed_at), updatedAt: String(row.updated_at) };
  }

  /** Keeps the row for audit but erases every token. */
  revokeShopifyInstallation(shop: string) {
    const result = this.db.prepare("UPDATE shopify_installation SET status = 'uninstalled', access_token_enc = NULL, access_token_expires_at = NULL, refresh_token_enc = NULL, refresh_token_expires_at = NULL, updated_at = ? WHERE shop = ?").run(now(), shop);
    return result.changes === 1;
  }


  // ---------------------------------------------------------------------------------------------------
  // Native stores: the catalog, stock and orders Setareh holds itself (native-store.ts decides the rules).
  // Every statement below is scoped by merchant_id: one store never reads or changes another store's rows.
  // ---------------------------------------------------------------------------------------------------

  /**
   * Registers a store with no outside platform. It starts like a store that just approved the Shopify app:
   * pending_setup, no payout address, no caps, so it cannot sell until its owner sets them. Its id doubles
   * as `shop_domain` (the setup flow and the lookups by shop are keyed on that column).
   */
  createNativeMerchant(input: { id: string; name: string }): MerchantRecord {
    if (!NATIVE_MERCHANT_ID.test(input.id)) throw new Error("A native store id uses lowercase letters, digits and hyphens only (1 to 63 characters, no hyphen at either end).");
    const name = input.name.trim();
    if (!name) throw new Error("A native store needs a name.");
    // A Shopify store's id is the handle of its domain, so the id alone covers both kinds of store.
    if (this.getMerchant(input.id) || this.getMerchantByShop(input.id)) throw new Error(`A store with id ${input.id} is already registered.`);
    this.db.prepare("INSERT INTO merchant (id, name, platform, shop_domain, stellar_recipient, status, configured_by, created_at) VALUES (?, ?, 'native', ?, '', 'pending_setup', 'owner', ?)").run(input.id, name, input.id, now());
    log("info", "merchant.registered", { merchantId: input.id, status: "pending_setup" });
    return this.getMerchant(input.id)!;
  }

  /**
   * Writes a validated catalog file in one transaction: every row or none. A SKU the store already has is
   * updated in place, keeping its variant id (quotes and drafts point at it); rows sharing a product title
   * hang from one product. Variants the file does not mention are left as they are.
   *
   * The stock of a SKU the store already has is kept unless `stock` is "replace": the file was exported at
   * some earlier moment and the store may have sold since, so overwriting stock is always an explicit choice.
   * A new SKU takes the file's stock either way (it has no other).
   */
  importNativeCatalog(merchantId: string, rows: NativeCatalogRow[], options: { stock?: CatalogStockMode } = {}): CatalogWriteResult[] {
    const merchant = this.getMerchant(merchantId);
    if (!merchant) throw new Error(`Merchant ${merchantId} is not registered.`);
    if (merchant.platform !== "native") throw new Error(`Store ${merchantId} keeps its catalog on ${merchant.platform}; a catalog can only be imported into a native store.`);
    return this.transaction(() => {
      const result = this.writeNativeCatalogRows(merchantId, rows, options.stock ?? "keep");
      if (result.some((row) => row.action !== "unchanged")) this.touchPanelCatalog(merchantId, "import");
      return result;
    });
  }

  /** The whole catalog of one store, inactive rows included; the caller filters. */
  listNativeVariants(merchantId: string): NativeVariantRecord[] {
    const rows = this.db.prepare(`${NATIVE_VARIANT_SELECT} WHERE v.merchant_id = ? ORDER BY p.title, v.title, v.sku`).all(merchantId) as Array<Record<string, unknown>>;
    return rows.map(nativeVariantFromRow);
  }

  /** When the store's first product was loaded; null while it has none. */
  firstNativeProductAt(merchantId: string): string | null {
    const row = this.db.prepare("SELECT MIN(created_at) AS at FROM native_product WHERE merchant_id = ?").get(merchantId) as { at: string | null };
    return row.at;
  }

  getNativeVariant(merchantId: string, id: string): NativeVariantRecord | undefined {
    const row = this.db.prepare(`${NATIVE_VARIANT_SELECT} WHERE v.merchant_id = ? AND v.id = ?`).get(merchantId, id) as Record<string, unknown> | undefined;
    return row ? nativeVariantFromRow(row) : undefined;
  }

  /** Operator-side stock of one SKU; null stops tracking it. False when the store has no such SKU. */
  setNativeStock(merchantId: string, sku: string, stock: number | null) {
    return this.db.prepare("UPDATE native_variant SET stock = ?, updated_at = ? WHERE merchant_id = ? AND sku = ?").run(stock, now(), merchantId, sku).changes === 1;
  }

  /** Takes units of a tracked variant out of stock. The caller decides whether the stock allows it. */
  takeNativeStock(merchantId: string, variantId: string, quantity: number) {
    return this.db.prepare("UPDATE native_variant SET stock = stock - ?, updated_at = ? WHERE merchant_id = ? AND id = ? AND stock IS NOT NULL").run(quantity, now(), merchantId, variantId).changes === 1;
  }

  /**
   * The next number of one of a store's series (drafts, orders). Call it inside `transaction`: a rolled-back
   * attempt gives its number back, so a series has no gaps left by failures.
   */
  nextNativeNumber(merchantId: string, name: "draft" | "order", first: number): number {
    const row = this.db.prepare("INSERT INTO native_sequence (merchant_id, name, value) VALUES (?, ?, ?) ON CONFLICT(merchant_id, name) DO UPDATE SET value = value + 1 RETURNING value").get(merchantId, name, first) as { value: number };
    return Number(row.value);
  }

  /** Stores a draft with its items as given. Call it inside `transaction`, together with the reads that priced it. */
  insertNativeDraft(input: Omit<NativeDraftRecord, "status" | "createdAt" | "order">): NativeDraftRecord {
    const createdAt = now();
    this.db.prepare("INSERT INTO native_draft (id, merchant_id, number, quote_id, status, test, note, email, shipping_address_json, shipping_title, shipping_clp, total_clp, created_at) VALUES (?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(input.id, input.merchantId, input.number, input.quoteId, input.test ? 1 : 0, input.note, input.email, input.shippingAddressJson, input.shippingTitle, input.shippingClp, input.totalClp, createdAt);
    const insertItem = this.db.prepare("INSERT INTO native_draft_item (draft_id, position, variant_id, sku, title, quantity, unit_price_clp) VALUES (?, ?, ?, ?, ?, ?, ?)");
    input.items.forEach((item, position) => insertItem.run(input.id, position, item.variantId, item.sku, item.title, item.quantity, item.unitPriceClp));
    return { ...input, status: "open", createdAt, order: null };
  }

  getNativeDraft(merchantId: string, id: string): NativeDraftRecord | undefined {
    const row = this.db.prepare("SELECT * FROM native_draft WHERE merchant_id = ? AND id = ?").get(merchantId, id) as Record<string, unknown> | undefined;
    return row ? this.nativeDraftFromRow(row) : undefined;
  }

  /** The draft that became this order, in this store only. */
  getNativeDraftByOrder(merchantId: string, orderId: string): NativeDraftRecord | undefined {
    const row = this.db.prepare("SELECT * FROM native_draft WHERE merchant_id = ? AND order_id = ?").get(merchantId, orderId) as Record<string, unknown> | undefined;
    return row ? this.nativeDraftFromRow(row) : undefined;
  }

  /** Deletes an open draft and its items (the buyer's email and address go with it). A completed draft is an order and stays. */
  deleteNativeDraft(merchantId: string, id: string) {
    return this.db.prepare("DELETE FROM native_draft WHERE merchant_id = ? AND id = ? AND status = 'open'").run(merchantId, id).changes === 1;
  }

  /** Turns an open draft into an order. Call it inside `transaction`, after the stock was taken. */
  completeNativeDraft(merchantId: string, id: string, order: { id: string; number: number }) {
    return this.db.prepare("UPDATE native_draft SET status = 'completed', order_id = ?, order_number = ?, completed_at = ? WHERE merchant_id = ? AND id = ? AND status = 'open'").run(order.id, order.number, now(), merchantId, id).changes === 1;
  }

  /** Overwrites the evidence with the same kind of value, so repeating it changes nothing. False when the store has no such order. */
  setNativeOrderEvidence(merchantId: string, orderId: string, evidenceJson: string) {
    return this.db.prepare("UPDATE native_draft SET payment_evidence_json = ? WHERE merchant_id = ? AND order_id = ?").run(evidenceJson, merchantId, orderId).changes === 1;
  }

  /** How much catalog a store has, for the operator's checks: every variant, and the ones an agent can see. */
  countNativeVariants(merchantId: string): { variants: number; active: number } {
    const row = this.db.prepare("SELECT COUNT(*) AS variants, COALESCE(SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END), 0) AS active FROM native_variant WHERE merchant_id = ?").get(merchantId) as { variants: number; active: number };
    return { variants: Number(row.variants), active: Number(row.active) };
  }

  /** Drafts still unpaid and drafts that became orders, of one store. */
  countNativeDrafts(merchantId: string): { open: number; orders: number } {
    const row = this.db.prepare("SELECT COALESCE(SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END), 0) AS open, COALESCE(SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END), 0) AS orders FROM native_draft WHERE merchant_id = ?").get(merchantId) as { open: number; orders: number };
    return { open: Number(row.open), orders: Number(row.orders) };
  }

  /** The orders of one store, oldest first; `since` keeps the ones completed at or after that instant. */
  listNativeOrders(merchantId: string, since?: string): NativeDraftRecord[] {
    const rows = this.db.prepare("SELECT * FROM native_draft WHERE merchant_id = ? AND status = 'completed' AND completed_at >= ? ORDER BY order_number").all(merchantId, since ?? "") as Array<Record<string, unknown>>;
    return rows.map((row) => this.nativeDraftFromRow(row));
  }

  /** The draft that became the order with this number, in this store only. */
  getNativeDraftByOrderNumber(merchantId: string, orderNumber: number): NativeDraftRecord | undefined {
    const row = this.db.prepare("SELECT * FROM native_draft WHERE merchant_id = ? AND order_number = ?").get(merchantId, orderNumber) as Record<string, unknown> | undefined;
    return row ? this.nativeDraftFromRow(row) : undefined;
  }

  /**
   * Open drafts that can never become an order: their quote expired unpaid or its payment was definitely
   * refused. A draft carries the buyer's email and address, so it goes as soon as it is useless, not when the
   * retention window of its quote closes. `expires_at <= at` is the exact complement of the condition a
   * settlement must meet to start (claimPaymentSubmission), so a draft with a payment in flight is never
   * matched; quotes that need a person (payment_unknown, manual_review, out_of_stock) keep theirs. A draft
   * whose quote was never written (the process died in between) goes after a day. Dry run unless `apply`.
   */
  removeUnpayableNativeDrafts(input: { now?: Date; apply: boolean }): Array<{ merchantId: string; quoteId: string; reason: "quote_expired" | "no_quote"; removed: boolean }> {
    const at = input.now ?? new Date();
    const rows = this.db.prepare(`
      SELECT d.id, d.merchant_id, d.quote_id, CASE WHEN q.id IS NULL THEN 'no_quote' ELSE 'quote_expired' END AS reason
      FROM native_draft d LEFT JOIN quote q ON q.id = d.quote_id
      WHERE d.status = 'open'
        AND ((q.id IS NULL AND d.created_at <= ?)
          OR (q.status IN ('quoted', 'payment_required', 'expired', 'payment_failed') AND q.expires_at <= ?))
      ORDER BY d.created_at`).all(new Date(at.getTime() - ORPHAN_DRAFT_GRACE_MS).toISOString(), at.toISOString()) as Array<{ id: string; merchant_id: string; quote_id: string; reason: "quote_expired" | "no_quote" }>;
    const remove = this.db.prepare("DELETE FROM native_draft WHERE id = ? AND status = 'open'");
    return rows.map((row) => ({ merchantId: String(row.merchant_id), quoteId: String(row.quote_id), reason: row.reason, removed: input.apply && remove.run(row.id).changes === 1 }));
  }

  private nativeDraftFromRow(row: Record<string, unknown>): NativeDraftRecord {
    const items = this.db.prepare("SELECT variant_id, sku, title, quantity, unit_price_clp FROM native_draft_item WHERE draft_id = ? ORDER BY position").all(String(row.id)) as Array<Record<string, unknown>>;
    return {
      id: String(row.id), merchantId: String(row.merchant_id), number: Number(row.number), quoteId: String(row.quote_id), status: row.status === "completed" ? "completed" : "open", test: Number(row.test) === 1, note: String(row.note),
      email: String(row.email), shippingAddressJson: String(row.shipping_address_json), shippingTitle: row.shipping_title === null ? null : String(row.shipping_title), shippingClp: Number(row.shipping_clp), totalClp: Number(row.total_clp), createdAt: String(row.created_at),
      items: items.map((item) => ({ variantId: String(item.variant_id), sku: String(item.sku), title: String(item.title), quantity: Number(item.quantity), unitPriceClp: Number(item.unit_price_clp) })),
      order: row.order_id === null || row.order_id === undefined ? null : { id: String(row.order_id), number: Number(row.order_number), completedAt: String(row.completed_at), paymentEvidenceJson: row.payment_evidence_json === null || row.payment_evidence_json === undefined ? null : String(row.payment_evidence_json) },
      personalDataPurgedAt: row.personal_data_purged_at === null || row.personal_data_purged_at === undefined ? null : String(row.personal_data_purged_at),
    };
  }

  // ---------------------------------------------------------------------------------------------------
  // Store panel: the web panel where the owner of a native store runs it (panel.ts decides the rules).
  // Sessions, login links, import previews, fulfilment and the owner's own catalog edits.
  // Every statement below is scoped by merchant_id: a session of one store never reaches another's rows.
  // ---------------------------------------------------------------------------------------------------

  private migrateStorePanel() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS panel_login_token (
        token_hash TEXT PRIMARY KEY, merchant_id TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, used_at TEXT,
        FOREIGN KEY (merchant_id) REFERENCES merchant(id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS panel_session (
        id_hash TEXT PRIMARY KEY, merchant_id TEXT NOT NULL, created_at TEXT NOT NULL, last_seen_at TEXT NOT NULL,
        expires_at TEXT NOT NULL, revoked_at TEXT,
        FOREIGN KEY (merchant_id) REFERENCES merchant(id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS panel_session_merchant ON panel_session (merchant_id);
      CREATE TABLE IF NOT EXISTS panel_import_preview (
        id TEXT PRIMARY KEY, merchant_id TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL,
        format TEXT NOT NULL, file_name TEXT NOT NULL DEFAULT '', payload_json TEXT NOT NULL, fingerprint TEXT NOT NULL,
        applied_at TEXT, summary_json TEXT,
        FOREIGN KEY (merchant_id) REFERENCES merchant(id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS panel_import_preview_merchant ON panel_import_preview (merchant_id, created_at);
      CREATE TABLE IF NOT EXISTS panel_order_fulfilment (
        merchant_id TEXT NOT NULL, order_number INTEGER NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'shipped')), tracking_note TEXT NOT NULL DEFAULT '',
        shipped_at TEXT, updated_at TEXT NOT NULL,
        PRIMARY KEY (merchant_id, order_number),
        FOREIGN KEY (merchant_id) REFERENCES merchant(id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS panel_catalog_state (
        merchant_id TEXT PRIMARY KEY, updated_at TEXT NOT NULL, source TEXT NOT NULL,
        FOREIGN KEY (merchant_id) REFERENCES merchant(id)
      ) STRICT;
    `);
  }

  /**
   * Stores the hash of a single-use login link. A new link cancels any unused earlier one of the same store,
   * so at most one link per store can open a session at any moment.
   */
  createPanelLoginToken(tokenHash: string, merchantId: string, expiresAt: string, at = Date.now()) {
    const iso = new Date(at).toISOString();
    this.db.prepare("DELETE FROM panel_login_token WHERE expires_at <= ?").run(new Date(at - SETUP_TOKEN_RETENTION_MS).toISOString());
    this.db.prepare("UPDATE panel_login_token SET expires_at = ? WHERE merchant_id = ? AND used_at IS NULL AND expires_at > ?").run(iso, merchantId, iso);
    this.db.prepare("INSERT INTO panel_login_token (token_hash, merchant_id, created_at, expires_at) VALUES (?, ?, ?, ?)").run(tokenHash, merchantId, iso, expiresAt);
  }

  /** The store a login link would open, without spending it. Undefined for anything that cannot be redeemed. */
  peekPanelLoginToken(tokenHash: string, at = Date.now()): { merchantId: string } | undefined {
    const row = this.db.prepare("SELECT merchant_id FROM panel_login_token WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?").get(tokenHash, new Date(at).toISOString()) as { merchant_id: string } | undefined;
    return row ? { merchantId: String(row.merchant_id) } : undefined;
  }

  /** Spends the link in the statement that checks it: one link opens one session, whatever races for it. */
  consumePanelLoginToken(tokenHash: string, at = Date.now()): { merchantId: string } | undefined {
    const iso = new Date(at).toISOString();
    const row = this.db.prepare("UPDATE panel_login_token SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ? RETURNING merchant_id").get(iso, tokenHash, iso) as { merchant_id: string } | undefined;
    return row ? { merchantId: String(row.merchant_id) } : undefined;
  }

  /** `expiresAt` is the absolute end of the session; the idle limit is applied on every read. */
  createPanelSession(idHash: string, merchantId: string, expiresAt: string, at = Date.now()) {
    const iso = new Date(at).toISOString();
    // Rows that ended more than a week ago say nothing anybody still needs.
    this.db.prepare("DELETE FROM panel_session WHERE expires_at <= ?").run(new Date(at - SETUP_TOKEN_RETENTION_MS).toISOString());
    this.db.prepare("INSERT INTO panel_session (id_hash, merchant_id, created_at, last_seen_at, expires_at) VALUES (?, ?, ?, ?, ?)").run(idHash, merchantId, iso, iso, expiresAt);
  }

  /**
   * The session with this hash if it is still alive: not revoked, inside its absolute lifetime and used within
   * `idleMs`. Reading it counts as use (written at most once a minute).
   */
  findPanelSession(idHash: string, idleMs: number, at = Date.now()): PanelSessionRecord | undefined {
    const iso = new Date(at).toISOString();
    const row = this.db.prepare("SELECT merchant_id, created_at, last_seen_at, expires_at FROM panel_session WHERE id_hash = ? AND revoked_at IS NULL AND expires_at > ? AND last_seen_at > ?")
      .get(idHash, iso, new Date(at - idleMs).toISOString()) as { merchant_id: string; created_at: string; last_seen_at: string; expires_at: string } | undefined;
    if (!row) return undefined;
    let lastSeenAt = String(row.last_seen_at);
    if (at - new Date(lastSeenAt).getTime() >= 60_000) {
      this.db.prepare("UPDATE panel_session SET last_seen_at = ? WHERE id_hash = ?").run(iso, idHash);
      lastSeenAt = iso;
    }
    return { merchantId: String(row.merchant_id), createdAt: String(row.created_at), lastSeenAt, expiresAt: String(row.expires_at) };
  }

  revokePanelSession(idHash: string, at = Date.now()) {
    return this.db.prepare("UPDATE panel_session SET revoked_at = ? WHERE id_hash = ? AND revoked_at IS NULL").run(new Date(at).toISOString(), idHash).changes === 1;
  }

  /** Ends every session of a store and cancels its unused login links. Returns how many sessions were still open. */
  revokePanelSessions(merchantId: string, at = Date.now()): number {
    const iso = new Date(at).toISOString();
    this.db.prepare("UPDATE panel_login_token SET expires_at = ? WHERE merchant_id = ? AND used_at IS NULL AND expires_at > ?").run(iso, merchantId, iso);
    return Number(this.db.prepare("UPDATE panel_session SET revoked_at = ? WHERE merchant_id = ? AND revoked_at IS NULL AND expires_at > ?").run(iso, merchantId, iso).changes);
  }

  /** Sessions of a store that have not been revoked nor reached their absolute end (idle ones included). */
  countPanelSessions(merchantId: string, at = Date.now()): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM panel_session WHERE merchant_id = ? AND revoked_at IS NULL AND expires_at > ?").get(merchantId, new Date(at).toISOString()) as { n: number };
    return Number(row.n);
  }

  /** The rows of an import, written inside the caller's transaction. A row equal to what the store has is not rewritten. */
  private writeNativeCatalogRows(merchantId: string, rows: NativeCatalogRow[], stockMode: CatalogStockMode): CatalogWriteResult[] {
    const at = now();
    const findProduct = this.db.prepare("SELECT id FROM native_product WHERE merchant_id = ? AND title = ?");
    const insertProduct = this.db.prepare("INSERT INTO native_product (id, merchant_id, title, handle, created_at) VALUES (?, ?, ?, ?, ?)");
    const findVariant = this.db.prepare("SELECT id, product_id, title, price_clp, stock, policy, status, image_url FROM native_variant WHERE merchant_id = ? AND sku = ?");
    const insertVariant = this.db.prepare("INSERT INTO native_variant (id, merchant_id, product_id, sku, title, price_clp, stock, policy, status, image_url, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    const updateVariant = this.db.prepare("UPDATE native_variant SET product_id = ?, title = ?, price_clp = ?, stock = ?, policy = ?, status = ?, image_url = ?, updated_at = ? WHERE merchant_id = ? AND id = ?");
    const result: CatalogWriteResult[] = [];
    for (const row of rows) {
      let productId = (findProduct.get(merchantId, row.product) as { id: string } | undefined)?.id;
      if (!productId) {
        productId = `${NATIVE_PRODUCT_PREFIX}${randomUUID()}`;
        insertProduct.run(productId, merchantId, row.product, handleFrom(row.product), at);
      }
      const existing = findVariant.get(merchantId, row.sku) as { id: string; product_id: string; title: string; price_clp: number; stock: number | null; policy: string; status: string; image_url: string | null } | undefined;
      if (existing) {
        const stock = stockMode === "replace" ? row.stock : existing.stock === null ? null : Number(existing.stock);
        const same = existing.product_id === productId && existing.title === row.variant && Number(existing.price_clp) === row.priceClp && (existing.stock === null ? null : Number(existing.stock)) === stock
          && existing.policy === row.policy && existing.status === row.status && (existing.image_url ?? null) === row.imageUrl;
        if (!same) updateVariant.run(productId, row.variant, row.priceClp, stock, row.policy, row.status, row.imageUrl, at, merchantId, existing.id);
        result.push({ sku: row.sku, variantId: String(existing.id), action: same ? "unchanged" : "updated" });
      } else {
        const id = `${NATIVE_VARIANT_PREFIX}${randomUUID()}`;
        insertVariant.run(id, merchantId, productId, row.sku, row.variant, row.priceClp, row.stock, row.policy, row.status, row.imageUrl, at, at);
        result.push({ sku: row.sku, variantId: id, action: "created" });
      }
    }
    // A product renamed in the file leaves its old row with no variants; nothing points at products but variants.
    this.db.prepare("DELETE FROM native_product WHERE merchant_id = ? AND id NOT IN (SELECT product_id FROM native_variant WHERE merchant_id = ?)").run(merchantId, merchantId);
    return result;
  }

  /** Records that the catalog was changed on purpose (an import, an edit), which is what the panel's "last updated" shows. */
  touchPanelCatalog(merchantId: string, source: "import" | "edit") {
    this.db.prepare("INSERT INTO panel_catalog_state (merchant_id, updated_at, source) VALUES (?, ?, ?) ON CONFLICT(merchant_id) DO UPDATE SET updated_at = excluded.updated_at, source = excluded.source").run(merchantId, now(), source);
  }

  /** For a catalog loaded before the panel existed, the newest variant's creation stands in. Null for an empty catalog. */
  getPanelCatalogState(merchantId: string): PanelCatalogState {
    const row = this.db.prepare("SELECT updated_at, source FROM panel_catalog_state WHERE merchant_id = ?").get(merchantId) as { updated_at: string; source: string } | undefined;
    if (row) return { updatedAt: String(row.updated_at), source: row.source === "import" ? "import" : "edit" };
    const created = this.db.prepare("SELECT MAX(created_at) AS at FROM native_variant WHERE merchant_id = ?").get(merchantId) as { at: string | null };
    return created.at ? { updatedAt: String(created.at), source: "created" } : null;
  }

  listPanelVariants(merchantId: string): PanelVariantRecord[] {
    const rows = this.db.prepare(`${NATIVE_VARIANT_SELECT} WHERE v.merchant_id = ? ORDER BY p.title, v.title, v.sku`).all(merchantId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({ ...nativeVariantFromRow(row), updatedAt: String(row.updated_at) }));
  }

  /** The owner's edit of one variant. False when this store has no such variant (another store's id included). */
  updatePanelVariant(merchantId: string, variantId: string, change: { priceClp: number; stock: number | null; status: NativeCatalogStatus }) {
    return this.transaction(() => {
      const changed = this.db.prepare("UPDATE native_variant SET price_clp = ?, stock = ?, status = ?, updated_at = ? WHERE merchant_id = ? AND id = ?").run(change.priceClp, change.stock, change.status, now(), merchantId, variantId).changes === 1;
      if (changed) this.touchPanelCatalog(merchantId, "edit");
      return changed;
    });
  }

  /**
   * Adds variants typed into the panel's form, under the product with that title (created if the store has
   * none). All of them or none; a SKU the store already has refuses the whole form and is reported by name.
   */
  createPanelProduct(merchantId: string, input: { title: string; imageUrl: string | null; variants: PanelVariantInput[] }): { ok: true; variantIds: string[] } | { ok: false; takenSkus: string[] } {
    return this.transaction(() => {
      const findVariant = this.db.prepare("SELECT 1 AS present FROM native_variant WHERE merchant_id = ? AND sku = ?");
      const takenSkus = input.variants.map((variant) => variant.sku).filter((sku) => findVariant.get(merchantId, sku));
      if (takenSkus.length > 0) return { ok: false as const, takenSkus };
      const written = this.writeNativeCatalogRows(merchantId, input.variants.map((variant) => ({ sku: variant.sku, product: input.title, variant: variant.title, priceClp: variant.priceClp, stock: variant.stock, policy: variant.policy, imageUrl: input.imageUrl, status: variant.status })), "replace");
      this.touchPanelCatalog(merchantId, "edit");
      return { ok: true as const, variantIds: written.map((row) => row.variantId) };
    });
  }

  /**
   * Takes a variant out of the catalog. One that any draft or order ever pointed at is archived instead of
   * deleted: the order keeps its lines, and its history must keep pointing at something.
   */
  removePanelVariant(merchantId: string, variantId: string): "deleted" | "archived" | "not_found" {
    return this.transaction(() => {
      const variant = this.db.prepare("SELECT product_id FROM native_variant WHERE merchant_id = ? AND id = ?").get(merchantId, variantId) as { product_id: string } | undefined;
      if (!variant) return "not_found" as const;
      this.touchPanelCatalog(merchantId, "edit");
      const referenced = this.db.prepare("SELECT 1 AS present FROM native_draft_item WHERE variant_id = ? LIMIT 1").get(variantId);
      if (referenced) {
        this.db.prepare("UPDATE native_variant SET status = 'archived', updated_at = ? WHERE merchant_id = ? AND id = ?").run(now(), merchantId, variantId);
        return "archived" as const;
      }
      this.db.prepare("DELETE FROM native_variant WHERE merchant_id = ? AND id = ?").run(merchantId, variantId);
      this.db.prepare("DELETE FROM native_product WHERE merchant_id = ? AND id = ? AND id NOT IN (SELECT product_id FROM native_variant WHERE merchant_id = ?)").run(merchantId, String(variant.product_id), merchantId);
      return "deleted" as const;
    });
  }

  /** Keeps a parsed import until its owner confirms it or it expires. Older unapplied previews of the store are dropped. */
  savePanelImportPreview(input: { id: string; merchantId: string; expiresAt: string; format: string; fileName: string; payloadJson: string; fingerprint: string }) {
    const at = now();
    this.db.prepare("DELETE FROM panel_import_preview WHERE applied_at IS NULL AND (merchant_id = ? OR expires_at <= ?)").run(input.merchantId, at);
    this.db.prepare("INSERT INTO panel_import_preview (id, merchant_id, created_at, expires_at, format, file_name, payload_json, fingerprint) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(input.id, input.merchantId, at, input.expiresAt, input.format, input.fileName, input.payloadJson, input.fingerprint);
  }

  /** Drops a preview nobody confirmed. One that was applied stays as the record of that import. */
  deletePanelImportPreview(merchantId: string, id: string) {
    return this.db.prepare("DELETE FROM panel_import_preview WHERE merchant_id = ? AND id = ? AND applied_at IS NULL").run(merchantId, id).changes === 1;
  }

  /** A preview of this store, whatever its state; the caller reads `appliedAt` and `expiresAt`. */
  getPanelImportPreview(merchantId: string, id: string): ImportPreviewRecord | undefined {
    const row = this.db.prepare("SELECT * FROM panel_import_preview WHERE merchant_id = ? AND id = ?").get(merchantId, id) as Record<string, unknown> | undefined;
    return row ? this.importPreviewFromRow(row) : undefined;
  }

  /** The last import the owner confirmed in the panel. */
  lastAppliedPanelImport(merchantId: string): ImportPreviewRecord | undefined {
    const row = this.db.prepare("SELECT * FROM panel_import_preview WHERE merchant_id = ? AND applied_at IS NOT NULL ORDER BY applied_at DESC LIMIT 1").get(merchantId) as Record<string, unknown> | undefined;
    return row ? this.importPreviewFromRow(row) : undefined;
  }

  private importPreviewFromRow(row: Record<string, unknown>): ImportPreviewRecord {
    const text = (value: unknown) => (value === null || value === undefined ? null : String(value));
    return { id: String(row.id), merchantId: String(row.merchant_id), createdAt: String(row.created_at), expiresAt: String(row.expires_at), format: String(row.format), fileName: String(row.file_name), payloadJson: String(row.payload_json), fingerprint: String(row.fingerprint), appliedAt: text(row.applied_at), summaryJson: text(row.summary_json) };
  }

  /**
   * Applies a stored preview: the rows it holds, and nothing read again from any upload. One transaction
   * checks that the preview is this store's, unexpired and unapplied, that the catalog is still the one it was
   * computed against (`fingerprintOf` over the current variants must equal the stored one), writes the rows,
   * pauses what the file does not mention when asked to, and marks the preview applied so it cannot run twice.
   */
  applyPanelImport(merchantId: string, previewId: string, input: { stock: CatalogStockMode; pauseMissing: boolean; fingerprintOf: (variants: NativeVariantRecord[]) => string; at?: number }): ImportApplyResult {
    return this.transaction(() => {
      const at = new Date(input.at ?? Date.now()).toISOString();
      const preview = this.getPanelImportPreview(merchantId, previewId);
      if (!preview || preview.appliedAt !== null || preview.expiresAt <= at) return { ok: false as const, reason: "gone" as const };
      if (input.fingerprintOf(this.listNativeVariants(merchantId)) !== preview.fingerprint) return { ok: false as const, reason: "stale" as const };
      const payload = JSON.parse(preview.payloadJson) as StoredImportPayload;
      const written = this.writeNativeCatalogRows(merchantId, payload.rows, input.stock);
      let paused = 0;
      if (input.pauseMissing) {
        const present = new Set(payload.presentSkus);
        const pause = this.db.prepare("UPDATE native_variant SET status = 'draft', updated_at = ? WHERE merchant_id = ? AND id = ? AND status = 'active'");
        for (const variant of this.listNativeVariants(merchantId)) if (variant.status === "active" && !present.has(variant.sku)) paused += Number(pause.run(at, merchantId, variant.id).changes);
      }
      const count = (action: CatalogWriteResult["action"]) => written.filter((row) => row.action === action).length;
      const summary = { created: count("created"), updated: count("updated"), unchanged: count("unchanged"), paused, stock: input.stock };
      this.db.prepare("UPDATE panel_import_preview SET applied_at = ?, payload_json = '', summary_json = ? WHERE merchant_id = ? AND id = ?").run(at, JSON.stringify(summary), merchantId, previewId);
      this.touchPanelCatalog(merchantId, "import");
      return { ok: true as const, created: summary.created, updated: summary.updated, unchanged: summary.unchanged, paused };
    });
  }

  /** The fulfilment the owner recorded for each order number of this store; an order with no row is pending. */
  listOrderFulfilments(merchantId: string): Map<number, OrderFulfilment> {
    const rows = this.db.prepare("SELECT order_number, status, tracking_note, shipped_at, updated_at FROM panel_order_fulfilment WHERE merchant_id = ?").all(merchantId) as Array<Record<string, unknown>>;
    return new Map(rows.map((row) => [Number(row.order_number), { orderNumber: Number(row.order_number), status: row.status === "shipped" ? "shipped" as const : "pending" as const, trackingNote: String(row.tracking_note), shippedAt: row.shipped_at === null ? null : String(row.shipped_at), updatedAt: String(row.updated_at) }]));
  }

  /** Written only for an order this store has (the statement checks it); false otherwise. */
  setOrderFulfilment(merchantId: string, orderNumber: number, status: FulfilmentStatus, trackingNote: string) {
    const at = now();
    return this.db.prepare(`INSERT INTO panel_order_fulfilment (merchant_id, order_number, status, tracking_note, shipped_at, updated_at)
      SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM native_draft WHERE merchant_id = ? AND order_number = ? AND status = 'completed')
      ON CONFLICT(merchant_id, order_number) DO UPDATE SET status = excluded.status, tracking_note = excluded.tracking_note, shipped_at = excluded.shipped_at, updated_at = excluded.updated_at`)
      .run(merchantId, orderNumber, status, trackingNote, status === "shipped" ? at : null, at, merchantId, orderNumber).changes === 1;
  }

  markManualReview(quoteId: string) { this.updateQuoteStatus(quoteId, "manual_review"); }

  /**
   * Retention policy for personal data (see Docs/operaciones/logs-y-retencion.md). The buyer's email and
   * shipping address are only needed until Shopify has the order or the quote expired unpaid, so they are
   * blanked after a grace period; the raw facilitator receipt goes with them once the order is old enough.
   * Quotes that still need an operator (payment_unknown, manual_review, shopify_failed, in-flight states)
   * are never touched. Amounts, statuses, hashes and the audit trail stay. Dry run unless `apply` is true.
   *
   * A native store's order keeps its own copy of the email and the address (it is what the store ships
   * from), and the same rule reaches it: blanked once the order is `orderedAfterDays` old, the window in
   * which the store prepares and ships it, and only when its quote is `created`. An open native draft that
   * outlived its quote (stock lost after payment) follows the unpaid rule. Those rows are reported with
   * `record: "native_draft"`; the items, the total and the payment evidence of the order stay.
   */
  purgePersonalData(input: { expiredAfterDays: number; orderedAfterDays: number; now?: Date; apply: boolean }): Array<{ quoteId: string; status: QuoteStatus; reason: "unpaid" | "ordered"; purged: boolean; record: "quote" | "native_draft" }> {
    const at = input.now ?? new Date();
    const day = 24 * 60 * 60 * 1000;
    const expiredCutoff = new Date(at.getTime() - input.expiredAfterDays * day).toISOString();
    const orderedCutoff = new Date(at.getTime() - input.orderedAfterDays * day).toISOString();
    const candidates = this.db.prepare(`
      SELECT q.id, q.status, CASE WHEN o.id IS NULL THEN 'unpaid' ELSE 'ordered' END AS reason
      FROM quote q LEFT JOIN orders o ON o.quote_id = q.id
      WHERE q.personal_data_purged_at IS NULL
        AND ((o.id IS NULL AND q.status IN ('quoted', 'payment_required', 'expired', 'out_of_stock', 'payment_failed') AND q.expires_at <= ?)
          OR (o.id IS NOT NULL AND q.status = 'created' AND o.created_at <= ?))
      ORDER BY q.created_at`).all(expiredCutoff, orderedCutoff) as Array<{ id: string; status: QuoteStatus; reason: "unpaid" | "ordered" }>;
    const nativeDrafts = this.db.prepare(`
      SELECT d.id AS draft_id, d.quote_id, q.status, CASE WHEN d.status = 'completed' THEN 'ordered' ELSE 'unpaid' END AS reason
      FROM native_draft d JOIN quote q ON q.id = d.quote_id
      WHERE d.personal_data_purged_at IS NULL
        AND ((d.status = 'completed' AND q.status = 'created' AND d.completed_at <= ?)
          OR (d.status = 'open' AND q.status IN ('quoted', 'payment_required', 'expired', 'out_of_stock', 'payment_failed') AND q.expires_at <= ?))
      ORDER BY d.created_at`).all(orderedCutoff, expiredCutoff) as Array<{ draft_id: string; quote_id: string; status: QuoteStatus; reason: "unpaid" | "ordered" }>;
    const report = (purged: boolean) => [
      ...candidates.map((row) => ({ quoteId: row.id, status: row.status, reason: row.reason, purged, record: "quote" as const })),
      ...nativeDrafts.map((row) => ({ quoteId: String(row.quote_id), status: row.status, reason: row.reason, purged, record: "native_draft" as const })),
    ];
    if (!input.apply) return report(false);
    const purgeNativeDraft = this.db.prepare("UPDATE native_draft SET email = '', shipping_address_json = '{}', personal_data_purged_at = ? WHERE id = ? AND personal_data_purged_at IS NULL");
    const purgeQuote = this.db.prepare("UPDATE quote SET email = '', shipping_address_json = '{}', personal_data_purged_at = ? WHERE id = ? AND personal_data_purged_at IS NULL");
    const purgeReceipt = this.db.prepare("UPDATE payment SET facilitator_receipt_json = NULL WHERE quote_id = ?");
    const purgedAt = at.toISOString();
    this.db.exec("BEGIN");
    try {
      for (const row of candidates) {
        purgeQuote.run(purgedAt, row.id);
        if (row.reason === "ordered") purgeReceipt.run(row.id);
      }
      for (const row of nativeDrafts) purgeNativeDraft.run(purgedAt, row.draft_id);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return report(true);
  }

  personalDataPurgedAt(quoteId: string): string | null {
    const row = this.db.prepare("SELECT personal_data_purged_at FROM quote WHERE id = ?").get(quoteId) as { personal_data_purged_at: string | null } | undefined;
    return row?.personal_data_purged_at ?? null;
  }

  // ---------------------------------------------------------------------------------------------------
  // WooCommerce stores: where each one is reached and the REST API key it gave Setareh (woocommerce-store.ts
  // builds the client). The consumer key and secret arrive here already encrypted and leave the same way:
  // this class never sees them in the clear. Every statement is scoped by merchant_id.
  // ---------------------------------------------------------------------------------------------------

  /**
   * Registers a store that keeps its catalog and orders in WooCommerce, together with its credentials: both
   * rows or neither. It starts like a native store, pending_setup with no payout address and no caps, and its
   * id doubles as `shop_domain` (the setup flow is keyed on that column); the store's address is `storeUrl`.
   */
  createWooCommerceMerchant(input: { id: string; name: string; storeUrl: string; consumerKeyEnc: string; consumerSecretEnc: string }): MerchantRecord {
    if (!NATIVE_MERCHANT_ID.test(input.id)) throw new Error("A WooCommerce store id uses lowercase letters, digits and hyphens only (1 to 63 characters, no hyphen at either end).");
    const name = input.name.trim();
    if (!name) throw new Error("A WooCommerce store needs a name.");
    this.transaction(() => {
      // A Shopify store's id is the handle of its domain, so the id alone covers every kind of store.
      if (this.getMerchant(input.id) || this.getMerchantByShop(input.id)) throw new Error(`A store with id ${input.id} is already registered.`);
      const at = now();
      this.db.prepare("INSERT INTO merchant (id, name, platform, shop_domain, stellar_recipient, status, configured_by) VALUES (?, ?, 'woocommerce', ?, '', 'pending_setup', 'owner')").run(input.id, name, input.id);
      this.db.prepare("INSERT INTO woocommerce_store (merchant_id, store_url, consumer_key_enc, consumer_secret_enc, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)").run(input.id, input.storeUrl, input.consumerKeyEnc, input.consumerSecretEnc, at, at);
    });
    log("info", "merchant.registered", { merchantId: input.id, status: "pending_setup" });
    return this.getMerchant(input.id)!;
  }

  /**
   * Where a WooCommerce store is reached and its credentials, the key and secret encrypted (token-cipher.ts)
   * and bound to the store's id; undefined for a store that has none.
   */
  getWooCommerceStore(merchantId: string): { merchantId: string; storeUrl: string; consumerKeyEnc: string; consumerSecretEnc: string; createdAt: string; updatedAt: string } | undefined {
    const row = this.db.prepare("SELECT * FROM woocommerce_store WHERE merchant_id = ?").get(merchantId) as Record<string, unknown> | undefined;
    return row ? { merchantId: String(row.merchant_id), storeUrl: String(row.store_url), consumerKeyEnc: String(row.consumer_key_enc), consumerSecretEnc: String(row.consumer_secret_enc), createdAt: String(row.created_at), updatedAt: String(row.updated_at) } : undefined;
  }

  /** Replaces the credentials of a WooCommerce store, keeping its address. Refuses a store on another platform. */
  replaceWooCommerceCredentials(merchantId: string, sealed: { consumerKeyEnc: string; consumerSecretEnc: string }) {
    const merchant = this.getMerchant(merchantId);
    if (!merchant) throw new Error(`Merchant ${merchantId} is not registered.`);
    if (merchant.platform !== "woocommerce") throw new Error(`Store ${merchantId} is on the ${merchant.platform} platform; only a WooCommerce store has WooCommerce credentials.`);
    const changed = this.db.prepare("UPDATE woocommerce_store SET consumer_key_enc = ?, consumer_secret_enc = ?, updated_at = ? WHERE merchant_id = ?").run(sealed.consumerKeyEnc, sealed.consumerSecretEnc, now(), merchantId).changes === 1;
    if (!changed) throw new Error(`Store ${merchantId} has no WooCommerce address on record; its credentials cannot be replaced.`);
  }

  close() { this.db.close(); }

  private quoteFromRow(row: Record<string, unknown>): QuoteRecord {
    return {
      id: String(row.id), merchantId: String(row.merchant_id), agentKeyId: row.agent_key_id === null || row.agent_key_id === undefined ? null : String(row.agent_key_id), network: String(row.network ?? "stellar:testnet"), status: row.status as QuoteStatus,
      currencyShopify: String(row.currency_shopify), totalShopify: String(row.total_shopify), currencyPayment: String(row.currency_payment), totalUsdc: String(row.total_usdc), fxRate: String(row.fx_rate), fxSource: String(row.fx_source), expiresAt: String(row.expires_at), shippingAddressJson: String(row.shipping_address_json), lineItemsJson: String(row.line_items_json), email: String(row.email), shopifyDraftOrderId: String(row.shopify_draft_order_id), idempotencyKey: String(row.idempotency_key), createdAt: String(row.created_at),
      payTo: row.pay_to === null || row.pay_to === undefined ? null : String(row.pay_to),
      fxObservedAt: row.fx_observed_at === null || row.fx_observed_at === undefined ? null : String(row.fx_observed_at),
    };
  }

  private merchantFromRow(row: Record<string, unknown>): MerchantRecord {
    const amount = (value: unknown) => (value === null || value === undefined ? null : Number(value));
    return {
      id: String(row.id), name: String(row.name), platform: row.platform === "native" ? "native" : row.platform === "woocommerce" ? "woocommerce" : "shopify", shopDomain: String(row.shop_domain), shopifyCredentialsRef: String(row.shopify_credentials_ref), stellarRecipient: String(row.stellar_recipient),
      network: String(row.network), maxOrderUsdc: amount(row.max_order_usdc), maxDayUsdc: amount(row.max_day_usdc), status: row.status as MerchantStatus,
      configuredBy: row.configured_by === "owner" ? "owner" : "env", nameSetByOperator: Number(row.name_set_by_operator ?? 0) === 1, createdAt: row.created_at === null || row.created_at === undefined ? null : String(row.created_at), activatedAt: row.activated_at === null || row.activated_at === undefined ? null : String(row.activated_at),
    };
  }

  private agentKeyFromRow(row: Record<string, unknown>): AgentKeyRecord {
    const text = (value: unknown) => (value === null || value === undefined ? null : String(value));
    return { id: String(row.id), merchantId: String(row.merchant_id), label: String(row.label), prefix: String(row.prefix), createdAt: String(row.created_at), revokedAt: text(row.revoked_at), lastUsedAt: text(row.last_used_at), expiresAt: text(row.expires_at) };
  }

  private orderFromRow(row: Record<string, unknown>): OrderRecord {
    return { id: String(row.id), quoteId: String(row.quote_id), shopifyOrderId: String(row.shopify_order_id), shopifyOrderName: String(row.shopify_order_name), status: String(row.status), createdAt: String(row.created_at) };
  }
}
