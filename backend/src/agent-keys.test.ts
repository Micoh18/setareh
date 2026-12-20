import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { authenticateAgentKey, hashAgentKey, issueAgentKey, rotateAgentKey } from "./agent-keys.js";
import { LEGACY_AGENT_KEY_DAYS, LEGACY_AGENT_KEY_MIN_DAYS, SetarehDatabase } from "./db.js";

/** Review, P12: every agent key expires, the ones from before expiry existed included, and a key can be rotated. */

const DAY = 24 * 60 * 60_000;
const HOUR = 60 * 60_000;
const backendDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "setareh-keys-"));
  const path = join(directory, "setareh.db");
  const open = () => {
    const database = new SetarehDatabase(path);
    database.upsertMerchant({ id: "tienda-a", name: "Tienda A", shopDomain: "tienda-a.myshopify.com", stellarRecipient: "GTEST" });
    return database;
  };
  return { path, open, close: () => rmSync(directory, { recursive: true, force: true }) };
}

const works = (database: SetarehDatabase, key: string, at: Date) => Boolean(database.findAgentKey(hashAgentKey(key), at.toISOString()));

test("P12: keys issued before expiry existed get one when the database is migrated, and only once", () => {
  const run = fixture();
  try {
    run.open().close();
    // Rows exactly as they were before the change: no expiry.
    const raw = new DatabaseSync(run.path);
    const insert = raw.prepare("INSERT INTO agent_key (id, merchant_id, label, prefix, key_hash, created_at, revoked_at) VALUES (?, 'tienda-a', ?, ?, ?, ?, ?)");
    const recent = new Date(Date.now() - 20 * DAY).toISOString();
    const ancient = new Date(Date.now() - 200 * DAY).toISOString();
    const recentKey = `sak_aaaaaaaa_${"a".repeat(43)}`;
    const ancientKey = `sak_bbbbbbbb_${"b".repeat(43)}`;
    insert.run("recent", "evaluadora", "aaaaaaaa", hashAgentKey(recentKey), recent, null);
    insert.run("ancient", "prueba antigua", "bbbbbbbb", hashAgentKey(ancientKey), ancient, null);
    insert.run("revoked", "revocada", "cccccccc", hashAgentKey(`sak_cccccccc_${"c".repeat(43)}`), recent, recent);
    raw.close();

    const before = Date.now();
    const database = run.open();
    const keys = Object.fromEntries(database.listAgentKeys().map((key) => [key.id, key]));
    assert.ok(database.listAgentKeys().every((key) => key.expiresAt !== null), "no key is left without an expiry");
    assert.equal(keys.recent.expiresAt, new Date(new Date(recent).getTime() + LEGACY_AGENT_KEY_DAYS * DAY).toISOString(), "90 days from when it was created");
    const ancientExpiry = new Date(keys.ancient.expiresAt!).getTime();
    assert.ok(ancientExpiry >= before + LEGACY_AGENT_KEY_MIN_DAYS * DAY && ancientExpiry <= Date.now() + LEGACY_AGENT_KEY_MIN_DAYS * DAY, "a key already older than 90 days is not cut off at once: it gets 14 days");
    assert.ok(keys.revoked.revokedAt, "a revoked key stays revoked");

    assert.ok(authenticateAgentKey(database, `Bearer ${recentKey}`), "it works today");
    assert.equal(works(database, recentKey, new Date(Date.now() + 69 * DAY)), true);
    assert.equal(works(database, recentKey, new Date(Date.now() + 71 * DAY)), false, "and stops by itself 90 days after its creation");
    assert.equal(works(database, ancientKey, new Date(Date.now() + 13 * DAY)), true);
    assert.equal(works(database, ancientKey, new Date(Date.now() + 15 * DAY)), false);
    database.close();

    // A second start changes nothing: the dates do not slide forward on every restart.
    const again = run.open();
    assert.deepEqual(Object.fromEntries(again.listAgentKeys().map((key) => [key.id, key.expiresAt])), Object.fromEntries(Object.values(keys).map((key) => [key.id, key.expiresAt])));
    again.close();
  } finally { run.close(); }
});

test("P12: rotating a key issues a new one for the same store and holder; the old one works through the overlap and no longer", () => {
  const run = fixture();
  const database = run.open();
  try {
    const now = new Date();
    const old = issueAgentKey(database, { merchantId: "tienda-a", label: "evaluadora 1", now });
    const rotated = rotateAgentKey(database, { idOrPrefix: old.record.prefix, now });
    assert.notEqual(rotated.key, old.key);
    assert.equal(rotated.record.merchantId, "tienda-a");
    assert.equal(rotated.record.label, "evaluadora 1");
    assert.equal(rotated.record.expiresAt, new Date(now.getTime() + 90 * DAY).toISOString(), "the new key has its own 90 days");
    assert.deepEqual(rotated.replaced, { id: old.record.id, prefix: old.record.prefix, worksUntil: new Date(now.getTime() + 24 * HOUR).toISOString() });

    assert.equal(works(database, rotated.key, now), true);
    assert.equal(works(database, old.key, new Date(now.getTime() + 23 * HOUR)), true, "the old key works during the 24-hour overlap");
    assert.equal(works(database, old.key, new Date(now.getTime() + 25 * HOUR)), false, "and not after it");
    assert.equal(works(database, rotated.key, new Date(now.getTime() + 25 * HOUR)), true);
    assert.equal(database.listAgentKeys("tienda-a").length, 2);
  } finally { database.close(); run.close(); }
});

test("P12: a rotation with no overlap revokes the old key at once, and an overlap never extends a key that expires sooner", () => {
  const run = fixture();
  const database = run.open();
  try {
    const now = new Date();
    const first = issueAgentKey(database, { merchantId: "tienda-a", label: "comprometida", now });
    const replaced = rotateAgentKey(database, { idOrPrefix: first.record.id, graceHours: 0, days: 30, now });
    assert.equal(works(database, first.key, now), false, "revoked in the same instant");
    assert.ok(database.listAgentKeys().find((key) => key.id === first.record.id)?.revokedAt);
    assert.equal(replaced.record.expiresAt, new Date(now.getTime() + 30 * DAY).toISOString());
    assert.equal(replaced.replaced.worksUntil, now.toISOString());

    // A key with six hours left, rotated with a 24-hour overlap, still stops in six hours.
    const short = issueAgentKey(database, { merchantId: "tienda-a", label: "por vencer", days: 1, now: new Date(now.getTime() - 18 * HOUR) });
    const next = rotateAgentKey(database, { idOrPrefix: short.record.id, now });
    assert.equal(next.replaced.worksUntil, short.record.expiresAt);
    assert.equal(works(database, short.key, new Date(now.getTime() + 7 * HOUR)), false);
  } finally { database.close(); run.close(); }
});

test("P12: a key that does not exist, is revoked or already expired cannot be rotated, and a refused rotation issues nothing", () => {
  const run = fixture();
  const database = run.open();
  try {
    const now = new Date();
    assert.throws(() => rotateAgentKey(database, { idOrPrefix: "00000000" }), /No active agent key/);
    const revoked = issueAgentKey(database, { merchantId: "tienda-a", label: "revocada" });
    database.revokeAgentKey(revoked.record.id);
    assert.throws(() => rotateAgentKey(database, { idOrPrefix: revoked.record.id }), /No active agent key/);
    const expired = issueAgentKey(database, { merchantId: "tienda-a", label: "vencida", days: 1, now: new Date(now.getTime() - 2 * DAY) });
    assert.throws(() => rotateAgentKey(database, { idOrPrefix: expired.record.id, now }), /already expired/);
    const live = issueAgentKey(database, { merchantId: "tienda-a", label: "vigente" });
    assert.throws(() => rotateAgentKey(database, { idOrPrefix: live.record.id, graceHours: 500 }), /between 0 and 168 hours/);
    assert.throws(() => rotateAgentKey(database, { idOrPrefix: live.record.id, days: 0 }), /between 1 and 366 days/);
    assert.equal(database.listAgentKeys().length, 3, "no key was issued by a refused rotation");
    assert.equal(works(database, live.key, now), true, "and the key that was to be replaced is untouched");
    assert.equal(database.listAgentKeys().find((key) => key.id === live.record.id)?.expiresAt, live.record.expiresAt);
  } finally { database.close(); run.close(); }
});

test("P12: `npm run agent-key -- rotate` prints the new key once and says until when the old one works", () => {
  const run = fixture();
  try {
    const database = run.open();
    const old = issueAgentKey(database, { merchantId: "tienda-a", label: "evaluadora 2" });
    database.close();
    const cli = (...args: string[]) => spawnSync(process.execPath, ["./node_modules/tsx/dist/cli.mjs", "src/agent-key.ts", ...args], {
      cwd: backendDirectory, encoding: "utf8", timeout: 120_000,
      env: { ...process.env, SETAREH_DATABASE_PATH: run.path, STELLAR_MERCHANT_ADDRESS: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5", SETAREH_USDC_PER_CLP: "0.001", SETAREH_FX_MODE: "fixed" },
    });
    const result = cli("rotate", old.record.prefix, "--grace-hours", "2", "--days", "30");
    assert.equal(result.status, 0, result.stderr);
    const body = JSON.parse(result.stdout) as { rotated: boolean; key: string; label: string; expiresAt: string; replaced: { prefix: string; worksUntil: string } };
    assert.equal(body.rotated, true);
    assert.match(body.key, /^sak_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/);
    assert.equal(body.label, "evaluadora 2");
    assert.equal(body.replaced.prefix, old.record.prefix);
    const overlap = new Date(body.replaced.worksUntil).getTime() - Date.now();
    assert.ok(overlap > 1.9 * HOUR && overlap <= 2 * HOUR);

    const after = run.open();
    try {
      assert.equal(works(after, body.key, new Date()), true);
      assert.equal(works(after, old.key, new Date(Date.now() + 3 * HOUR)), false);
    } finally { after.close(); }
    assert.notEqual(cli("rotate").status, 0, "without a key to rotate it fails with the usage line");
    assert.notEqual(cli("rotate", old.record.prefix, "--grace-hours", "soon").status, 0);
  } finally { run.close(); }
});
