import { resolve } from "node:path";
import { StrKey } from "@stellar/stellar-sdk";
import { DEFAULT_PUBNET_HORIZON_URL, DEFAULT_TESTNET_HORIZON_URL, DEFAULT_TESTNET_RPC_URL } from "@x402/stellar";
import { FX_MAX_AGE_MINUTES, FX_SOURCE_NAMES, type FxSourceName } from "./fx.js";
import { PUBNET_LOCK_OPEN } from "./networks.js";

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function decimal(name: string, fallback?: number): number {
  const raw = process.env[name];
  if (!raw && fallback !== undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number.`);
  return value;
}

function nonNegativeDecimal(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) throw new Error(`${name} must be a non-negative number.`);
  return value;
}

/**
 * `merchantName`, `stellarMerchantAddress`, `maxQuoteUsdc` and `maxDayUsdc` describe the one store this
 * instance can define from its environment (SHOPIFY_STORE_DOMAIN). Stores that install through OAuth
 * bring their own payout address and caps from their setup page and never read these values.
 */
export type SetarehConfig = {
  databasePath: string;
  merchantName: string;
  shopifyCredentialsRef?: string;
  /**
   * The network a store starts on and the one this instance's own defaults describe. It is not the network
   * of every payment: each store carries its own and each quote keeps the one it was priced on (networks.ts).
   */
  stellarNetwork: "stellar:testnet";
  stellarAsset: string;
  /** Payout address of the environment store; empty in an instance that defines none (no SHOPIFY_STORE_DOMAIN). */
  stellarMerchantAddress: string;
  facilitatorUrl: string;
  baseUrl?: string;
  /** Per-order USDC cap of the environment store. */
  maxQuoteUsdc: number;
  /** Per-day (UTC) USDC cap of the environment store; five times the per-order cap when unset. */
  maxDayUsdc?: number;
  /** "required": every /v1 route needs an agent key. "off" is for local development and tests only. */
  agentAuth?: "required" | "off";
  /** Wrong or missing keys tolerated per client address and hour before answering 429. */
  authFailuresPerHour?: number;
  quoteTtlMinutes: number;
  /**
   * USDC for one Chilean peso, written in the configuration. With a fixed rate it prices every quote (testnet
   * only); with a live rate it is the reference a source's answer is checked against.
   */
  usdcPerClp: number;
  fxSource?: string;
  /**
   * Where a quote's rate comes from (fx.ts). "fixed" is the configured number; "live" reads a market source
   * and refuses to quote with a rate older than `maxAgeMinutes`. Absent means fixed.
   */
  fx?: { mode: "fixed" | "live"; sources: FxSourceName[]; maxAgeMinutes: number; refreshSeconds: number; maxDeviation: number };
  shippingFlatClp?: number;
  shippingTitle?: string;
  port?: number;
  httpHost?: string;
  quoteRateLimits?: { perClientPerHour: number; globalPerHour: number };
  /** Independent readers of testnet used to verify every settlement before an order is created. */
  stellarRpcUrl?: string;
  stellarHorizonUrl?: string;
  /** Deployment lock for stellar:pubnet: true only with SETAREH_PUBNET=allowed. Closing it stops pubnet for every store. */
  pubnetAllowed?: boolean;
  /** stellar:pubnet endpoints. Read even with the lock closed, so payments already in flight can still be verified. */
  pubnet?: { rpcUrl?: string; horizonUrl?: string; facilitatorUrl?: string; facilitatorApiKey?: string };
  /** In-request verification: how many times to re-read the network before answering 202 and leaving it to the worker. */
  verification?: { attempts: number; delayMs: number };
  /** Background settlement worker: reconciles payment_unknown, verifies payment_settled, resumes interrupted orders, purges. */
  settlementWorker?: { enabled: boolean; intervalMs: number; maxUnknownMs: number; maxVerificationMs: number };
  retention?: { auto: boolean; expiredAfterDays: number; orderedAfterDays: number; everyMs: number };
  /** The store panel (/panel): how long a session lasts, when the catalog is called stale, and how often one address may try to enter. */
  panel?: { sessionLimits: { idleMs: number; absoluteMs: number }; staleCatalogDays: number; loginAttemptsPerHour: number };
};

function positiveInteger(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a positive integer.`);
  return value;
}

function optionalUrl(name: string): string | undefined {
  const value = process.env[name]?.trim();
  if (!value) return undefined;
  try { new URL(value); } catch { throw new Error(`${name} must be an absolute URL.`); }
  return value;
}

function agentAuthMode(): "required" | "off" {
  const value = (process.env.SETAREH_AGENT_AUTH ?? "required").trim().toLowerCase();
  if (value !== "required" && value !== "off") throw new Error("SETAREH_AGENT_AUTH must be required or off.");
  return value;
}

function fxSettings(): NonNullable<SetarehConfig["fx"]> {
  const mode = (process.env.SETAREH_FX_MODE ?? "fixed").trim().toLowerCase();
  if (mode !== "fixed" && mode !== "live") throw new Error("SETAREH_FX_MODE must be fixed or live.");
  const sources = (process.env.SETAREH_FX_SOURCES ?? FX_SOURCE_NAMES.join(",")).split(",").map((name) => name.trim().toLowerCase()).filter(Boolean);
  const unknown = sources.filter((name) => !(FX_SOURCE_NAMES as readonly string[]).includes(name));
  if (unknown.length > 0 || sources.length === 0) throw new Error(`SETAREH_FX_SOURCES must list one or more of: ${FX_SOURCE_NAMES.join(", ")}.`);
  const maxAgeMinutes = decimal("SETAREH_FX_MAX_AGE_MINUTES", FX_MAX_AGE_MINUTES);
  // The limit is a public commitment; the configuration may make it stricter, never looser.
  if (maxAgeMinutes > FX_MAX_AGE_MINUTES) throw new Error(`SETAREH_FX_MAX_AGE_MINUTES cannot be more than ${FX_MAX_AGE_MINUTES}.`);
  const maxDeviation = decimal("SETAREH_FX_MAX_DEVIATION", 0.25);
  if (maxDeviation >= 1) throw new Error("SETAREH_FX_MAX_DEVIATION is a fraction below 1 (0.25 means 25 %).");
  return { mode, sources: sources as FxSourceName[], maxAgeMinutes, refreshSeconds: decimal("SETAREH_FX_REFRESH_SECONDS", 60), maxDeviation };
}

export function loadConfig(): SetarehConfig {
  const network = process.env.STELLAR_NETWORK ?? "stellar:testnet";
  if (network !== "stellar:testnet") {
    // Pubnet is never a process-wide switch: it is set per store with `npm run merchant -- network`.
    throw new Error("STELLAR_NETWORK must be stellar:testnet. stellar:pubnet is enabled per store with SETAREH_PUBNET=allowed and `npm run merchant -- network <merchantId> pubnet`.");
  }

  const stellarAsset = process.env.STELLAR_PAYMENT_ASSET ?? "USDC";
  if (stellarAsset !== "USDC") throw new Error("Only USDC is supported by the hackathon payment flow.");
  // The address belongs to the store this instance defines from its environment. An instance with no such
  // store (native stores only: each brings its own address from its setup page) does not need one.
  const stellarMerchantAddress = process.env.SHOPIFY_STORE_DOMAIN?.trim() ? required("STELLAR_MERCHANT_ADDRESS") : process.env.STELLAR_MERCHANT_ADDRESS?.trim() ?? "";
  if (stellarMerchantAddress && !StrKey.isValidEd25519PublicKey(stellarMerchantAddress)) {
    throw new Error("STELLAR_MERCHANT_ADDRESS must be a valid Stellar public account address.");
  }
  const baseUrl = process.env.SETAREH_BASE_URL?.trim();
  if (baseUrl) {
    try { new URL(baseUrl); } catch { throw new Error("SETAREH_BASE_URL must be an absolute URL."); }
  }
  const port = process.env.PORT ? Number(process.env.PORT) : undefined;
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65_535)) {
    throw new Error("PORT must be an integer between 1 and 65535.");
  }

  return {
    databasePath: resolve(process.cwd(), process.env.SETAREH_DATABASE_PATH ?? "setareh.db"),
    merchantName: process.env.SETAREH_MERCHANT_NAME ?? "Micohstore",
    shopifyCredentialsRef: process.env.SHOPIFY_CREDENTIALS_REF ?? "env:SHOPIFY_CLIENT_ID",
    stellarNetwork: network,
    stellarAsset,
    stellarMerchantAddress,
    facilitatorUrl: process.env.X402_FACILITATOR_URL ?? "https://x402.org/facilitator",
    baseUrl,
    maxQuoteUsdc: decimal("SETAREH_MAX_QUOTE_USDC", 30),
    maxDayUsdc: process.env.SETAREH_MAX_DAY_USDC ? decimal("SETAREH_MAX_DAY_USDC") : undefined,
    agentAuth: agentAuthMode(),
    authFailuresPerHour: positiveInteger("SETAREH_AUTH_FAILURES_PER_HOUR", 30),
    quoteTtlMinutes: decimal("QUOTE_TTL_MINUTES", 10),
    usdcPerClp: decimal("SETAREH_USDC_PER_CLP"),
    fxSource: process.env.SETAREH_FX_SOURCE ?? "configured_demo_rate",
    fx: fxSettings(),
    shippingFlatClp: nonNegativeDecimal("SETAREH_FLAT_SHIPPING_CLP", 0),
    shippingTitle: process.env.SETAREH_SHIPPING_TITLE ?? "Despacho Setareh",
    port,
    httpHost: process.env.SETAREH_HTTP_HOST ?? "127.0.0.1",
    quoteRateLimits: { perClientPerHour: positiveInteger("SETAREH_QUOTES_PER_CLIENT_PER_HOUR", 10), globalPerHour: positiveInteger("SETAREH_QUOTES_PER_HOUR", 60) },
    stellarRpcUrl: process.env.STELLAR_RPC_URL?.trim() || DEFAULT_TESTNET_RPC_URL,
    stellarHorizonUrl: process.env.STELLAR_HORIZON_URL?.trim() || DEFAULT_TESTNET_HORIZON_URL,
    pubnetAllowed: process.env.SETAREH_PUBNET?.trim() === PUBNET_LOCK_OPEN,
    pubnet: {
      rpcUrl: optionalUrl("STELLAR_PUBNET_RPC_URL"),
      horizonUrl: optionalUrl("STELLAR_PUBNET_HORIZON_URL") ?? DEFAULT_PUBNET_HORIZON_URL,
      facilitatorUrl: optionalUrl("X402_PUBNET_FACILITATOR_URL"),
      facilitatorApiKey: process.env.X402_PUBNET_FACILITATOR_API_KEY?.trim() || undefined,
    },
    verification: { attempts: positiveInteger("SETAREH_VERIFY_ATTEMPTS", 4), delayMs: positiveInteger("SETAREH_VERIFY_DELAY_MS", 2_000) },
    settlementWorker: {
      enabled: (process.env.SETAREH_SETTLEMENT_WORKER ?? "on") !== "off",
      intervalMs: positiveInteger("SETAREH_SETTLEMENT_WORKER_INTERVAL_MS", 30_000),
      // The addendum commits to a decision on every payment_unknown quote within five minutes, with no operator.
      maxUnknownMs: positiveInteger("SETAREH_SETTLEMENT_MAX_UNKNOWN_MS", 5 * 60_000),
      maxVerificationMs: positiveInteger("SETAREH_SETTLEMENT_MAX_VERIFICATION_MS", 5 * 60_000),
    },
    panel: {
      sessionLimits: { idleMs: positiveInteger("SETAREH_PANEL_IDLE_MINUTES", 12 * 60) * 60_000, absoluteMs: positiveInteger("SETAREH_PANEL_SESSION_HOURS", 7 * 24) * 60 * 60_000 },
      staleCatalogDays: positiveInteger("SETAREH_PANEL_STALE_CATALOG_DAYS", 14),
      loginAttemptsPerHour: positiveInteger("SETAREH_PANEL_LOGIN_ATTEMPTS_PER_HOUR", 20),
    },
    retention: { auto: (process.env.SETAREH_RETENTION_AUTO ?? "on") !== "off", expiredAfterDays: positiveInteger("SETAREH_RETENTION_EXPIRED_DAYS", 30), orderedAfterDays: positiveInteger("SETAREH_RETENTION_ORDERED_DAYS", 90), everyMs: positiveInteger("SETAREH_RETENTION_EVERY_MS", 24 * 60 * 60_000) },
  };
}
