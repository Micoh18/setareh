import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/** The one key every secret this instance keeps for a store is encrypted with: 32 random bytes, as base64. */
export const TOKEN_ENCRYPTION_KEY_VARIABLE = "SETAREH_TOKEN_ENCRYPTION_KEY";

/**
 * AES-256-GCM for the secrets Setareh keeps at rest on behalf of a store: a Shopify store's OAuth tokens, a
 * WooCommerce store's consumer key and secret. Each value is bound to what it belongs to (`boundTo`: the shop
 * domain, the store id) as associated data, so a row copied onto another store does not decrypt there.
 */
export class TokenCipher {
  private readonly key: Buffer;

  constructor(base64Key: string) {
    const key = Buffer.from(base64Key, "base64");
    if (key.length !== 32) throw new Error(`${TOKEN_ENCRYPTION_KEY_VARIABLE} must be 32 random bytes encoded as base64.`);
    this.key = key;
  }

  encrypt(plaintext: string, boundTo: string) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(Buffer.from(boundTo, "utf8"));
    const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    return `v1:${Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64url")}`;
  }

  decrypt(sealed: string, boundTo: string) {
    if (!sealed.startsWith("v1:")) throw new Error("Unsupported encoding of an encrypted value.");
    const raw = Buffer.from(sealed.slice(3), "base64url");
    if (raw.length < 29) throw new Error("Corrupted encrypted value.");
    const decipher = createDecipheriv("aes-256-gcm", this.key, raw.subarray(0, 12));
    decipher.setAAD(Buffer.from(boundTo, "utf8"));
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
  }
}

/**
 * The cipher of this instance, or undefined when it has no key: Shopify OAuth is not what decides that, so a
 * deployment with WooCommerce stores alone still encrypts what it stores. Throws when the key is set but is
 * not 32 bytes, naming the variable and never its value.
 */
export function tokenCipherFromEnvironment(env: NodeJS.ProcessEnv = process.env): TokenCipher | undefined {
  const key = env[TOKEN_ENCRYPTION_KEY_VARIABLE]?.trim();
  return key ? new TokenCipher(key) : undefined;
}
