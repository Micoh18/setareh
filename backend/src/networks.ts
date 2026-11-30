import { Networks } from "@stellar/stellar-sdk";
import { DEFAULT_PUBNET_HORIZON_URL, DEFAULT_TESTNET_HORIZON_URL, DEFAULT_TESTNET_RPC_URL, USDC_PUBNET_ADDRESS, USDC_TESTNET_ADDRESS } from "@x402/stellar";

/**
 * The Stellar network is a property of each store and of each quote, never of the process. A quote keeps
 * the network its store had when it was priced, and everything after it (the 402 requirements, both
 * network readers, the worker, reconciliation) reads that network from the quote, so a payment in flight
 * finishes where it started even if the store is moved meanwhile.
 *
 * stellar:pubnet moves real money. It is off unless three locks are open: the deployment allows it
 * (SETAREH_PUBNET=allowed), the operator moved that store with an explicit confirmation, and the amounts fit
 * under the hard caps below as well as under the store's own.
 */

export const STELLAR_NETWORKS = ["stellar:testnet", "stellar:pubnet"] as const;
export type StellarNetwork = (typeof STELLAR_NETWORKS)[number];

export const TESTNET = "stellar:testnet" satisfies StellarNetwork;
export const PUBNET = "stellar:pubnet" satisfies StellarNetwork;

export function isStellarNetwork(value: unknown): value is StellarNetwork {
  return typeof value === "string" && (STELLAR_NETWORKS as readonly string[]).includes(value);
}

/**
 * Hard caps for any store on stellar:pubnet, whatever the store chose. The lower of the two applies.
 * Raising them is a code change on purpose: it goes through a reviewed pull request, not a setting.
 */
export const PUBNET_HARD_CAPS = Object.freeze({ maxOrderUsdc: 5, maxDayUsdc: 20 });

/** The only value of SETAREH_PUBNET that opens the deployment lock. */
export const PUBNET_LOCK_OPEN = "allowed";

export function passphraseFor(network: StellarNetwork) {
  return network === PUBNET ? Networks.PUBLIC : Networks.TESTNET;
}

/** The Stellar Asset Contract of USDC on each network (Circle's issuer). */
export function usdcAddressFor(network: StellarNetwork) {
  return network === PUBNET ? USDC_PUBNET_ADDRESS : USDC_TESTNET_ADDRESS;
}

/** What every message to a person says about the money involved. */
export function valueNotice(network: StellarNetwork) {
  return network === PUBNET ? "USDC real" : "USDC de testnet, sin valor";
}

/** The caps that actually apply to a store: its own, and on pubnet never above the hard caps. */
export function effectiveCaps(merchant: { network: string; maxOrderUsdc: number | null; maxDayUsdc: number | null }) {
  const maxOrder = merchant.maxOrderUsdc ?? 0;
  const maxDay = merchant.maxDayUsdc ?? 0;
  if (merchant.network !== PUBNET) return { maxOrderUsdc: maxOrder, maxDayUsdc: maxDay, hardCapped: false };
  return { maxOrderUsdc: Math.min(maxOrder, PUBNET_HARD_CAPS.maxOrderUsdc), maxDayUsdc: Math.min(maxDay, PUBNET_HARD_CAPS.maxDayUsdc), hardCapped: true };
}

/** Endpoints of one network. RPC and facilitator have no pubnet default: they must be chosen explicitly. */
export type NetworkEndpoints = { rpcUrl?: string; horizonUrl: string; facilitatorUrl?: string; facilitatorApiKey?: string };

/** The part of the configuration this module reads; kept narrow so tests can build it by hand. */
export type NetworkConfig = {
  facilitatorUrl: string;
  stellarRpcUrl?: string;
  stellarHorizonUrl?: string;
  /** Deployment lock (SETAREH_PUBNET=allowed). Absent or false: no store can be on pubnet. */
  pubnetAllowed?: boolean;
  pubnet?: { rpcUrl?: string; horizonUrl?: string; facilitatorUrl?: string; facilitatorApiKey?: string };
};

export function endpointsFor(config: NetworkConfig, network: StellarNetwork): NetworkEndpoints {
  if (network === TESTNET) return { rpcUrl: config.stellarRpcUrl ?? DEFAULT_TESTNET_RPC_URL, horizonUrl: config.stellarHorizonUrl ?? DEFAULT_TESTNET_HORIZON_URL, facilitatorUrl: config.facilitatorUrl };
  return { rpcUrl: config.pubnet?.rpcUrl, horizonUrl: config.pubnet?.horizonUrl ?? DEFAULT_PUBNET_HORIZON_URL, facilitatorUrl: config.pubnet?.facilitatorUrl, facilitatorApiKey: config.pubnet?.facilitatorApiKey };
}

/** Environment variables pubnet still needs before any store can use it. */
export function missingPubnetSettings(config: NetworkConfig): string[] {
  const missing: string[] = [];
  if (!config.pubnet?.rpcUrl) missing.push("STELLAR_PUBNET_RPC_URL");
  if (!config.pubnet?.facilitatorUrl) missing.push("X402_PUBNET_FACILITATOR_URL");
  return missing;
}

/**
 * Whether new quotes and new payments may use this network right now. Testnet always may. Pubnet only with
 * the deployment lock open and its endpoints configured. Payments already in flight do not ask this.
 */
export function networkOpen(config: NetworkConfig, network: string): { open: true } | { open: false; reason: "unknown_network" | "pubnet_locked" | "pubnet_not_configured"; detail: string } {
  if (!isStellarNetwork(network)) return { open: false, reason: "unknown_network", detail: `Unknown network ${network}.` };
  if (network === TESTNET) return { open: true };
  if (!config.pubnetAllowed) return { open: false, reason: "pubnet_locked", detail: "stellar:pubnet is not allowed on this deployment (SETAREH_PUBNET is not \"allowed\")." };
  const missing = missingPubnetSettings(config);
  if (missing.length) return { open: false, reason: "pubnet_not_configured", detail: `stellar:pubnet is missing ${missing.join(", ")}.` };
  return { open: true };
}
