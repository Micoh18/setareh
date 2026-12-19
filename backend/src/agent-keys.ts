import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { AgentKeyRecord, SetarehDatabase } from "./db.js";

/**
 * Agent keys identify a buyer agent to the API and bind it to one store. They are issued by the
 * operator (`npm run agent-key -- create`), shown once and stored only as a SHA-256 hash: a copy of
 * the database does not let anyone call the API. They have nothing to do with the buyer's Stellar
 * wallet, whose secret never reaches Setareh; a key opens the API, the wallet still signs the payment.
 *
 * Format: sak_<8 hex, public prefix>_<43 base64url characters, 256 random bits>.
 */
const AGENT_KEY_PATTERN = /^sak_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/;

export function hashAgentKey(key: string) {
  return createHash("sha256").update(key, "utf8").digest("hex");
}

/** How long a new key works unless the operator says otherwise. A forgotten key stops opening the API by itself. */
export const DEFAULT_AGENT_KEY_DAYS = 90;
const MAX_AGENT_KEY_DAYS = 366;

/**
 * Creates a key for one store. The returned `key` is the only time the secret exists in clear text.
 * It expires after `days` (90 by default, 366 at most); an expired key answers like a revoked one.
 */
export function issueAgentKey(db: SetarehDatabase, input: { merchantId: string; label: string; days?: number; now?: Date }): { key: string; record: AgentKeyRecord } {
  const days = input.days ?? DEFAULT_AGENT_KEY_DAYS;
  if (!Number.isInteger(days) || days < 1 || days > MAX_AGENT_KEY_DAYS) throw new Error(`An agent key lasts between 1 and ${MAX_AGENT_KEY_DAYS} days.`);
  const expiresAt = new Date((input.now ?? new Date()).getTime() + days * 24 * 60 * 60_000).toISOString();
  if (!db.getMerchant(input.merchantId)) throw new Error(`Merchant ${input.merchantId} is not registered.`);
  const label = input.label.trim();
  if (!label || label.length > 80) throw new Error("An agent key needs a label of 1 to 80 characters saying who holds it.");
  const prefix = randomBytes(4).toString("hex");
  const key = `sak_${prefix}_${randomBytes(32).toString("base64url")}`;
  const record = db.createAgentKey({ id: randomUUID(), merchantId: input.merchantId, label, prefix, keyHash: hashAgentKey(key), expiresAt });
  return { key, record };
}

/** How long the replaced key keeps working after a rotation unless the operator says otherwise: time to hand over the new one. */
export const DEFAULT_ROTATION_GRACE_HOURS = 24;
const MAX_ROTATION_GRACE_HOURS = 7 * 24;

/**
 * Replaces a key: issues a new one for the same store and holder, and brings the old one's expiry forward
 * to `graceHours` from now (0 revokes it at once). The overlap exists so the buyer is not cut off between
 * the moment the operator rotates and the moment the new key reaches their agent.env; it never extends the
 * old key's life. Both writes happen together or not at all. A revoked or expired key cannot be rotated:
 * there is nothing left to replace, and `create` issues a fresh one.
 */
export function rotateAgentKey(db: SetarehDatabase, input: { idOrPrefix: string; days?: number; graceHours?: number; now?: Date }): { key: string; record: AgentKeyRecord; replaced: { id: string; prefix: string; worksUntil: string } } {
  const now = input.now ?? new Date();
  const graceHours = input.graceHours ?? DEFAULT_ROTATION_GRACE_HOURS;
  if (!Number.isInteger(graceHours) || graceHours < 0 || graceHours > MAX_ROTATION_GRACE_HOURS) throw new Error(`The replaced key may keep working between 0 and ${MAX_ROTATION_GRACE_HOURS} hours.`);
  const matches = db.findAgentKeysByIdOrPrefix(input.idOrPrefix);
  if (matches.length === 0) throw new Error("No active agent key has that id or prefix.");
  if (matches.length > 1) throw new Error("More than one key has that prefix; rotate it by its id.");
  const old = matches[0];
  if (old.expiresAt !== null && old.expiresAt <= now.toISOString()) throw new Error("That key already expired; create a new one instead of rotating it.");
  return db.transaction(() => {
    const issued = issueAgentKey(db, { merchantId: old.merchantId, label: old.label, days: input.days, now });
    const until = new Date(now.getTime() + graceHours * 60 * 60_000).toISOString();
    if (graceHours === 0) db.revokeAgentKey(old.id);
    else db.shortenAgentKey(old.id, until);
    // The old key stops at the overlap's end, or at its own expiry if that comes first.
    const worksUntil = graceHours === 0 ? now.toISOString() : old.expiresAt !== null && old.expiresAt < until ? old.expiresAt : until;
    return { ...issued, replaced: { id: old.id, prefix: old.prefix, worksUntil } };
  });
}

/** Resolves an `Authorization: Bearer sak_…` header to its active key. Malformed, unknown, revoked and expired keys all answer undefined. */
export function authenticateAgentKey(db: SetarehDatabase, authorization: string | undefined): AgentKeyRecord | undefined {
  const match = /^Bearer\s+(\S+)$/i.exec(authorization?.trim() ?? "");
  if (!match || !AGENT_KEY_PATTERN.test(match[1])) return undefined;
  const record = db.findAgentKey(hashAgentKey(match[1]));
  if (record) db.touchAgentKey(record.id);
  return record;
}
