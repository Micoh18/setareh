import { CommerceError, asNetwork } from "./commerce.js";
import type { SetarehConfig } from "./config.js";
import type { MerchantRecord, SetarehDatabase } from "./db.js";
import { log } from "./log.js";
import type { RecipientChecker } from "./merchant-setup.js";
import { createNativeDirectory } from "./native-store.js";
import { networkOpen } from "./networks.js";
import { SHOPIFY_REQUIRED_SCOPES, createShopifyRuntime } from "./shopify-oauth.js";
import type { ShopifyClient } from "./shopify.js";
import { composeDirectories, type StoreDirectory } from "./store-platform.js";
import { TOKEN_ENCRYPTION_KEY_VARIABLE, tokenCipherFromEnvironment } from "./token-cipher.js";
import { createWooCommerceDirectory } from "./woocommerce-store.js";
import { WOO_STORE_CURRENCY, type WooCommerceClient } from "./woocommerce.js";

/**
 * How one instance reaches every store it serves, built the same way by the service and by each operator
 * command: a store is served by the platform recorded on it. Shopify is optional. A deployment that only
 * has native stores sets no SHOPIFY_* variable at all, and starts. WooCommerce needs no variable of its own:
 * each store's address and key are in the database, read with the instance's encryption key when the store is used.
 */

/** Any of these says the operator means to serve Shopify stores; the configuration must then be complete, as before. */
const SHOPIFY_VARIABLES = ["SHOPIFY_STORE_DOMAIN", "SHOPIFY_CLIENT_ID", "SHOPIFY_CLIENT_SECRET", "SHOPIFY_AUTH_MODE", "SHOPIFY_APPS"] as const;

export function shopifyConfigured(env: NodeJS.ProcessEnv = process.env) {
  return SHOPIFY_VARIABLES.some((name) => Boolean(env[name]?.trim()));
}

/**
 * Stands where the Shopify directory would be in an instance without Shopify. A store on Shopify registered
 * in such an instance (a database moved from another deployment, a variable lost) is refused when it is
 * used, by name, instead of keeping the whole service from starting.
 */
const shopifyNotConfigured: StoreDirectory = {
  clientFor(merchant) {
    log("error", "merchant.platform_not_configured", { merchantId: merchant.id, reason: "shopify_not_configured" });
    throw new CommerceError("store_platform_not_configured", `Store ${merchant.id} keeps its catalog and orders on Shopify, and this instance has no Shopify configuration (SHOPIFY_STORE_DOMAIN, SHOPIFY_CLIENT_ID, SHOPIFY_CLIENT_SECRET).`, 503);
  },
};

/**
 * The WooCommerce stores of this instance. A malformed encryption key must not keep an instance from
 * starting when it has no WooCommerce store at all (it never did before): the complaint is kept for the
 * moment a WooCommerce store is used, and names that store.
 */
function wooCommerceDirectory(db: SetarehDatabase): StoreDirectory {
  try {
    return createWooCommerceDirectory(db, tokenCipherFromEnvironment());
  } catch {
    return {
      clientFor(merchant) {
        log("error", "merchant.platform_not_configured", { merchantId: merchant.id, reason: "encryption_key_invalid" });
        throw new CommerceError("store_platform_not_configured", `Store ${merchant.id} keeps its catalog and orders on WooCommerce, and this instance's ${TOKEN_ENCRYPTION_KEY_VARIABLE} is not 32 random bytes encoded as base64, so its credentials cannot be read.`, 503);
      },
    };
  }
}

export function createStoreRuntime(db: SetarehDatabase, baseUrl: string | undefined) {
  const native = createNativeDirectory(db);
  const woocommerce = wooCommerceDirectory(db);
  if (!shopifyConfigured()) return { shopify: undefined, native, woocommerce, stores: composeDirectories({ shopify: shopifyNotConfigured, native, woocommerce }) };
  const shopify = createShopifyRuntime(db, baseUrl);
  // The environment store is still Shopify's, and the service registers it at start-up exactly as before.
  return { shopify, native, woocommerce, stores: { ...composeDirectories({ shopify: shopify.directory, native, woocommerce }), environmentStore: shopify.client } };
}

export type StoreRuntime = ReturnType<typeof createStoreRuntime>;

/**
 * What `doctor --verify` checks on one active store, on the platform it is on. Throws with the reason when
 * the store could not sell. A Shopify store must answer and grant every scope; a native store has no outside
 * party to ask, so what is checked is that its catalog reads through the same interface agents use, and what
 * it holds: how many variants (and how many an agent can see), how many drafts wait for a payment, how many
 * orders exist. A WooCommerce store is asked through its own REST API: reaching the client proves its stored
 * credentials decrypt, and the store must accept them, answer as WooCommerce and sell in CLP. Its key is not
 * shown to have write permission, which nothing short of writing to the store proves.
 * Never the payout address itself, nor anything about a buyer.
 */
export async function verifyStore(input: { merchant: MerchantRecord; config: SetarehConfig; db: SetarehDatabase; stores: StoreDirectory; checkRecipient: RecipientChecker }): Promise<{ verified: Record<string, unknown>; warnings: string[] }> {
  const { merchant, config, db, stores, checkRecipient } = input;
  const network = asNetwork(merchant.network);
  const gate = networkOpen(config, network);
  if (!gate.open) throw new Error(`network: ${gate.detail}`);
  const client = stores.clientFor(merchant);
  const sample = await client.searchVariants("", 1);
  const warnings: string[] = [];
  let platform: Record<string, unknown>;
  if (client.kind === "native") {
    const catalog = db.countNativeVariants(merchant.id);
    const drafts = db.countNativeDrafts(merchant.id);
    if (catalog.active === 0) warnings.push(`${merchant.id}: the store is active but its catalog has no active variant, so agents find nothing to buy. Load it with: npm run catalog -- import ${merchant.id} --file <path.csv>`);
    platform = { native: true, sampleVariants: sample.length, catalogVariants: catalog.variants, activeVariants: catalog.active, openDrafts: drafts.open, orders: drafts.orders };
  } else if (client.kind === "woocommerce") {
    // Asked again, and not taken from the sample above: this read never answers from memory, and it names the currency.
    const store = await (client as WooCommerceClient).checkStore();
    if (store.currency !== WOO_STORE_CURRENCY) throw new Error(`the store sells in ${store.currency}, not ${WOO_STORE_CURRENCY}`);
    if (sample.length === 0) warnings.push(`${merchant.id}: the store is active but WooCommerce lists no published product that can be bought, so agents find nothing to buy.`);
    platform = { woocommerce: true, credentialsDecrypt: true, storeAnswers: true, currency: store.currency, sampleVariants: sample.length };
  } else {
    const scopes = await (client as ShopifyClient).getAccessScopes();
    const missing = SHOPIFY_REQUIRED_SCOPES.filter((scope) => !scopes.includes(scope));
    if (missing.length) throw new Error(`missing Shopify scopes: ${missing.join(", ")}`);
    platform = { shopify: true, sampleVariants: sample.length, requiredScopes: true };
  }
  const recipient = await checkRecipient(merchant.stellarRecipient, network);
  if (!recipient.ok) throw new Error(`payout account on ${network}: ${recipient.reason}`);
  if (merchant.maxOrderUsdc === null || merchant.maxDayUsdc === null) throw new Error("caps are not set");
  return { verified: { ...platform, payoutAccountTrustsUsdc: true, capsSet: true }, warnings };
}
