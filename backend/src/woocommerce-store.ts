import { readFileSync } from "node:fs";
import { CommerceError } from "./commerce.js";
import type { MerchantRecord, SetarehDatabase } from "./db.js";
import { errorMessage, log } from "./log.js";
import { TOKEN_ENCRYPTION_KEY_VARIABLE, type TokenCipher } from "./token-cipher.js";
import { WooCommerceClient } from "./woocommerce.js";

/**
 * What stands between a registered WooCommerce store and the client that talks to it (woocommerce.ts): the
 * store's address and its REST API key, kept in the database with the consumer key and secret encrypted.
 *
 * The key is the store owner's: generated in WooCommerce > Settings > Advanced > REST API with Read/Write
 * permission and handed to the operator, who registers the store with `npm run merchant -- create-woocommerce`.
 * It never travels in a command line, where the shell history and the process list would keep it, and it is
 * never printed or logged, here or anywhere else.
 */

export type WooCommerceCredentials = { consumerKey: string; consumerSecret: string };

/**
 * What each encrypted value is bound to. The store's id, so a row copied onto another store does not decrypt
 * there; and which of the two fields it is, so the key and the secret cannot be swapped within a row.
 */
const boundTo = (merchantId: string, field: "consumer_key" | "consumer_secret") => `woocommerce:${merchantId}:${field}`;

export function sealWooCommerceCredentials(cipher: TokenCipher, merchantId: string, credentials: WooCommerceCredentials) {
  return { consumerKeyEnc: cipher.encrypt(credentials.consumerKey, boundTo(merchantId, "consumer_key")), consumerSecretEnc: cipher.encrypt(credentials.consumerSecret, boundTo(merchantId, "consumer_secret")) };
}

function missingKey(what: string) {
  return `${TOKEN_ENCRYPTION_KEY_VARIABLE} is not set, and ${what}. Set it to 32 random bytes encoded as base64, the same value on every start: a new key cannot read what an older one stored.`;
}

/**
 * The consumer key and secret as the operator supplied them: two lines, the key first. WooCommerce names
 * them itself (`ck_…`, `cs_…`), which is what lets a paste in the wrong order, or of something else, be
 * refused here. No message ever repeats a value.
 */
export function parseWooCommerceCredentials(text: string): WooCommerceCredentials {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length !== 2) throw new Error(`Expected two lines, the consumer key and then the consumer secret; received ${lines.length}.`);
  const [consumerKey, consumerSecret] = lines;
  if (consumerKey.startsWith("cs_") && consumerSecret.startsWith("ck_")) throw new Error("The two lines are in the wrong order: the consumer key (ck_…) goes first, the consumer secret (cs_…) second.");
  if (!consumerKey.startsWith("ck_") || !consumerSecret.startsWith("cs_")) throw new Error("These do not look like a WooCommerce REST API key: the consumer key starts with ck_ and the consumer secret with cs_.");
  return { consumerKey, consumerSecret };
}

/** Reads the two lines from a file the operator names; the path is the only thing an error mentions. */
export function readWooCommerceCredentialsFile(path: string): WooCommerceCredentials {
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch { throw new Error(`The credentials file ${path} could not be read.`); }
  return parseWooCommerceCredentials(text);
}

/** The store's address as it is stored: what the client accepts (HTTPS, no credentials, no query), without a trailing slash. */
function normalizeStoreUrl(storeUrl: string, credentials: WooCommerceCredentials): { storeUrl: string; client: WooCommerceClient } {
  const client = new WooCommerceClient(storeUrl, credentials.consumerKey, credentials.consumerSecret);
  const url = new URL(storeUrl.trim());
  return { storeUrl: `${url.origin}${url.pathname.replace(/\/+$/, "")}`, client };
}

/** A failure of the check, said without anything the store or the operator would not want in a terminal log. */
function checkFailure(error: unknown, credentials: WooCommerceCredentials) {
  let message = errorMessage(error);
  // A store's own error text is passed on because it says what to fix; should it ever quote the key back, it does not get through.
  for (const secret of [credentials.consumerKey, credentials.consumerSecret]) message = message.split(secret).join("[redacted]");
  return new Error(`The WooCommerce store did not pass the check, and nothing was saved. ${message}`);
}

async function checkStore(client: WooCommerceClient, credentials: WooCommerceCredentials) {
  try { return await client.checkStore(); } catch (error) { throw checkFailure(error, credentials); }
}

export type WooCommerceRegistration = { merchant: MerchantRecord; storeUrl: string; checked: { currency: string; sampleProducts: number } | null };

/**
 * Registers a WooCommerce store: validates the address, asks the store itself whether the key works and
 * whether it sells in CLP, and only then writes the store and its encrypted credentials. `skipCheck` leaves
 * the store unasked, for tests and for a store that is down at the moment of registering; `doctor --verify`
 * asks the same questions later.
 */
export async function registerWooCommerceStore(db: SetarehDatabase, cipher: TokenCipher | undefined, input: { id: string; name: string; storeUrl: string; credentials: WooCommerceCredentials; skipCheck?: boolean }): Promise<WooCommerceRegistration> {
  if (!cipher) throw new Error(missingKey("a WooCommerce store's consumer key and secret are only stored encrypted"));
  if (db.getMerchant(input.id) || db.getMerchantByShop(input.id)) throw new Error(`A store with id ${input.id} is already registered.`);
  const { storeUrl, client } = normalizeStoreUrl(input.storeUrl, input.credentials);
  const checked = input.skipCheck ? null : await checkStore(client, input.credentials);
  const merchant = db.createWooCommerceMerchant({ id: input.id, name: input.name, storeUrl, ...sealWooCommerceCredentials(cipher, input.id, input.credentials) });
  return { merchant, storeUrl, checked };
}

/** Replaces the key of a registered WooCommerce store, asking the store first whether the new one works. Its address stays. */
export async function replaceWooCommerceCredentials(db: SetarehDatabase, cipher: TokenCipher | undefined, input: { id: string; credentials: WooCommerceCredentials; skipCheck?: boolean }): Promise<WooCommerceRegistration> {
  if (!cipher) throw new Error(missingKey("a WooCommerce store's consumer key and secret are only stored encrypted"));
  const merchant = db.getMerchant(input.id);
  if (!merchant) throw new Error(`Merchant ${input.id} is not registered. Run: npm run merchant -- list`);
  if (merchant.platform !== "woocommerce") throw new Error(`Store ${merchant.id} is on the ${merchant.platform} platform; only a WooCommerce store has WooCommerce credentials.`);
  const stored = db.getWooCommerceStore(merchant.id);
  if (!stored) throw new Error(`Store ${merchant.id} has no WooCommerce address on record; its credentials cannot be replaced.`);
  const { client } = normalizeStoreUrl(stored.storeUrl, input.credentials);
  const checked = input.skipCheck ? null : await checkStore(client, input.credentials);
  db.replaceWooCommerceCredentials(merchant.id, sealWooCommerceCredentials(cipher, merchant.id, input.credentials));
  return { merchant, storeUrl: stored.storeUrl, checked };
}

/** Refused with 503 and a code, like a Shopify store in an instance without Shopify: the store exists, this instance cannot reach it. */
function notConfigured(merchantId: string, reason: string, message: string): CommerceError {
  log("error", "merchant.platform_not_configured", { merchantId, reason });
  return new CommerceError("store_platform_not_configured", message, 503);
}

/**
 * The WooCommerce stores of one database, as a StoreDirectory. One client per store, kept while the stored
 * credentials are the ones it was built from: `woocommerce-credentials` runs in another process, and the
 * service must start using a replaced key without a restart. A store on another platform is refused, and so
 * is one this instance cannot serve (no encryption key, no credentials, or credentials another key encrypted).
 */
export function createWooCommerceDirectory(db: SetarehDatabase, cipher: TokenCipher | undefined): { clientFor(merchant: MerchantRecord): WooCommerceClient } {
  const clients = new Map<string, { sealed: string; client: WooCommerceClient }>();
  return {
    clientFor(merchant) {
      if (merchant.platform !== "woocommerce") throw new Error(`Store ${merchant.id} is on the ${merchant.platform} platform, not a WooCommerce store.`);
      if (!cipher) throw notConfigured(merchant.id, "encryption_key_not_set", `Store ${merchant.id} keeps its catalog and orders on WooCommerce. ${missingKey("its credentials cannot be read without it")}`);
      const stored = db.getWooCommerceStore(merchant.id);
      if (!stored) throw notConfigured(merchant.id, "woocommerce_credentials_missing", `Store ${merchant.id} is on WooCommerce but has no credentials on record. Enter them with: npm run merchant -- woocommerce-credentials ${merchant.id}`);
      const sealed = `${stored.storeUrl}\n${stored.consumerKeyEnc}\n${stored.consumerSecretEnc}`;
      const known = clients.get(merchant.id);
      if (known?.sealed === sealed) return known.client;
      let credentials: WooCommerceCredentials;
      try {
        credentials = { consumerKey: cipher.decrypt(stored.consumerKeyEnc, boundTo(merchant.id, "consumer_key")), consumerSecret: cipher.decrypt(stored.consumerSecretEnc, boundTo(merchant.id, "consumer_secret")) };
      } catch {
        // The cause is not passed on: it says nothing an operator can use beyond this, and nothing of the row belongs in a message.
        throw notConfigured(merchant.id, "woocommerce_credentials_unreadable", `The WooCommerce credentials of store ${merchant.id} cannot be decrypted with this instance's ${TOKEN_ENCRYPTION_KEY_VARIABLE}: the key changed, or the row was not written for this store. Enter them again with: npm run merchant -- woocommerce-credentials ${merchant.id}`);
      }
      const client = new WooCommerceClient(stored.storeUrl, credentials.consumerKey, credentials.consumerSecret);
      clients.set(merchant.id, { sealed, client });
      return client;
    },
  };
}
