import { userInfo } from "node:os";
import { rpc } from "@stellar/stellar-sdk";
import type { SetarehConfig } from "./config.js";
import type { QuoteStatus, SetarehDatabase } from "./db.js";
import { log } from "./log.js";
import { createNetworkRecipientChecker, type RecipientChecker } from "./merchant-setup.js";
import { PUBNET, TESTNET, effectiveCaps, endpointsFor, isStellarNetwork, networkOpen, passphraseFor, valueNotice, type StellarNetwork } from "./networks.js";

/**
 * `npm run merchant -- network <merchantId> pubnet --confirm <merchantId>` and its way back,
 * `npm run merchant -- network <merchantId> testnet` (the kill-switch).
 *
 * Moving a store to pubnet is slow on purpose: explicit confirmation, deployment lock open, the payout account
 * able to receive pubnet USDC, and pubnet's RPC, Horizon and facilitator answering. Moving it back is the
 * opposite: no confirmation, no network call before the change, no restart. From the moment the row changes,
 * no new quote of that store is priced on pubnet and its unpaid pubnet quotes can no longer be paid; payments
 * already in flight are finished on pubnet by the settlement worker.
 */

export type ProbeResult = { ok: true; detail?: string } | { ok: false; detail: string };
export type PubnetProbes = { rpc(): Promise<ProbeResult>; horizon(): Promise<ProbeResult>; facilitator(): Promise<ProbeResult> };

export type NetworkSwitchInput = {
  db: SetarehDatabase;
  config: SetarehConfig;
  merchantId: string;
  target: string;
  /** Must repeat the merchant id to move a store to pubnet. Ignored on the way back to testnet. */
  confirm?: string;
  /** The payout account the store uses on pubnet, when it is not the one it has on testnet. Checked on pubnet. */
  payout?: string;
  operator?: string;
  checkRecipient?: RecipientChecker;
  probes?: PubnetProbes;
};

/** What the command prints. Fields that do not apply to a direction are absent. */
export type NetworkSwitchReport = {
  changed: boolean; merchantId: string; from: string; network: StellarNetwork; operator: string; at?: string;
  payoutChanged?: boolean; valueNotice?: string; effectiveCaps?: ReturnType<typeof effectiveCaps>; checks?: Record<string, unknown>; killSwitch?: string;
  pubnetQuotes?: { inFlightStillVerifiedOnPubnet: number; unpaidNowRefused: number }; payoutOnTestnet?: string; status?: string; warning?: string;
};

const IN_FLIGHT: QuoteStatus[] =["payment_submitted", "payment_settled", "creating_shopify_order", "payment_unknown"];

/** Who ran the command, for the audit line: SETAREH_OPERATOR when set, else the local user name. */
export function operatorName() {
  const named = process.env.SETAREH_OPERATOR?.trim();
  if (named) return named.slice(0, 64);
  try { return userInfo().username.slice(0, 64); } catch { return "unknown"; }
}

async function probe(run: () => Promise<string | undefined>): Promise<ProbeResult> {
  try { return { ok: true, detail: await run() }; } catch (error) { return { ok: false, detail: error instanceof Error ? error.message : "request failed" }; }
}

/** Read-only checks against pubnet's own endpoints: each must answer and say it is the public network. */
export function createPubnetProbes(config: SetarehConfig, fetchImpl: typeof fetch = fetch): PubnetProbes {
  const endpoints = endpointsFor(config, PUBNET);
  const passphrase = passphraseFor(PUBNET);
  return {
    rpc: () => probe(async () => {
      if (!endpoints.rpcUrl) throw new Error("STELLAR_PUBNET_RPC_URL is not set");
      const server = new rpc.Server(endpoints.rpcUrl);
      const [network, health] = await Promise.all([server.getNetwork(), server.getHealth()]);
      if (network.passphrase !== passphrase) throw new Error(`the RPC follows another network (${network.passphrase})`);
      if (health.status !== "healthy") throw new Error(`the RPC reports ${health.status}`);
      return `ledger ${health.latestLedger}, protocol ${network.protocolVersion}`;
    }),
    horizon: () => probe(async () => {
      const response = await fetchImpl(endpoints.horizonUrl, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
      if (!response.ok) throw new Error(`Horizon answered ${response.status}`);
      const body = await response.json() as { network_passphrase?: string; core_latest_ledger?: number };
      if (body.network_passphrase !== passphrase) throw new Error(`Horizon follows another network (${body.network_passphrase})`);
      return `ledger ${body.core_latest_ledger}`;
    }),
    facilitator: () => probe(async () => {
      if (!endpoints.facilitatorUrl) throw new Error("X402_PUBNET_FACILITATOR_URL is not set");
      const url = new URL(endpoints.facilitatorUrl.endsWith("/") ? "supported" : `${endpoints.facilitatorUrl}/supported`);
      const headers: Record<string, string> = { Accept: "application/json", ...(endpoints.facilitatorApiKey ? { Authorization: `Bearer ${endpoints.facilitatorApiKey}` } : {}) };
      const response = await fetchImpl(url, { headers, signal: AbortSignal.timeout(15_000) });
      if (!response.ok) throw new Error(`the facilitator answered ${response.status} to /supported`);
      const body = await response.json() as { kinds?: Array<{ network?: string; scheme?: string }> };
      if (!body.kinds?.some((kind) => kind.network === PUBNET && kind.scheme === "exact")) throw new Error("the facilitator does not advertise exact settlement on stellar:pubnet");
      return "exact on stellar:pubnet";
    }),
  };
}

function quoteCounts(db: SetarehDatabase, merchantId: string, network: StellarNetwork) {
  const quotes = db.listQuotesOfMerchant(merchantId, network);
  const now = Date.now();
  return {
    inFlight: quotes.filter((quote) => IN_FLIGHT.includes(quote.status)).length,
    unpaidOpen: quotes.filter((quote) => (quote.status === "quoted" || quote.status === "payment_required") && new Date(quote.expiresAt).getTime() > now).length,
  };
}

export async function switchMerchantNetwork(input: NetworkSwitchInput): Promise<NetworkSwitchReport> {
  const { db, config, merchantId } = input;
  if (!isStellarNetwork(input.target)) throw new Error("The network must be testnet or pubnet.");
  const target = input.target;
  const merchant = db.getMerchant(merchantId);
  if (!merchant) throw new Error(`Merchant ${merchantId} is not registered. Run: npm run merchant -- list`);
  const operator = input.operator ?? operatorName();
  const from = merchant.network;

  if (target === TESTNET) {
    // Kill-switch: the change comes first and needs nothing from the network. Everything after it is a report.
    if (from !== TESTNET) {
      db.setMerchantNetwork(merchant.id, TESTNET);
      log("warn", "merchant.network_changed", { merchantId: merchant.id, from, to: TESTNET, network: TESTNET, action: "kill_switch", operator });
    }
    const left = from === TESTNET ? { inFlight: 0, unpaidOpen: 0 } : quoteCounts(db, merchant.id, from as StellarNetwork);
    // The payout address must also be able to receive testnet USDC. If the network says it cannot, the store
    // stops selling (disabled) instead of quoting into an address that would fail; Horizon being down is not a "no".
    const check = merchant.stellarRecipient ? await (input.checkRecipient ?? createNetworkRecipientChecker(config))(merchant.stellarRecipient, TESTNET) : { ok: false as const, reason: "invalid_address" as const };
    let disabled = false;
    if (!check.ok && check.reason !== "horizon_unavailable" && merchant.status === "active") {
      db.setMerchantStatus(merchant.id, "disabled");
      disabled = true;
      log("warn", "merchant.disabled", { merchantId: merchant.id, reason: `payout_${check.reason}_on_testnet`, operator });
    }
    return {
      changed: from !== TESTNET, merchantId: merchant.id, from, network: TESTNET, operator, at: new Date().toISOString(),
      pubnetQuotes: { inFlightStillVerifiedOnPubnet: left.inFlight, unpaidNowRefused: left.unpaidOpen },
      payoutOnTestnet: check.ok ? "ok" : check.reason,
      status: db.getMerchant(merchant.id)!.status,
      ...(disabled ? { warning: "The payout address cannot receive testnet USDC, so the store was disabled. The owner fixes the address on the setup page (that re-activates it)." } : {}),
      ...(!check.ok && check.reason === "horizon_unavailable" ? { warning: "Testnet Horizon did not answer; the payout address was not checked. Run doctor -- --verify." } : {}),
    };
  }

  // To pubnet: every lock must be open and every check must pass before the row changes.
  if (input.confirm !== merchant.id) throw new Error(`Moving a store to stellar:pubnet moves real money. Repeat the store id to confirm: npm run merchant -- network ${merchant.id} pubnet --confirm ${merchant.id}`);
  const gate = networkOpen(config, PUBNET);
  if (!gate.open) throw new Error(`Refused: ${gate.detail}`);
  // Real money is never priced with the configured number: without a live rate every quote of this store would be refused.
  if (config.fx?.mode !== "live") throw new Error("Refused: SETAREH_FX_MODE is not live. A store on stellar:pubnet is quoted only with a live CLP/USDC rate; set SETAREH_FX_MODE=live, restart the service and check it with doctor -- --verify.");
  if (input.payout !== undefined && merchant.platform === "shopify") throw new Error("Refused: the payout account of a Shopify store is set by its owner on the setup page, never by this command.");
  if (input.payout !== undefined && from === PUBNET) throw new Error(`Refused: this store is already on stellar:pubnet. Its payout account changes with a setup link: npm run merchant -- setup-link ${merchant.id}`);
  const payout = input.payout ?? merchant.stellarRecipient;
  if (!merchant.stellarRecipient || merchant.maxOrderUsdc === null || merchant.maxDayUsdc === null) throw new Error("Refused: this store has not finished its setup (payout address and caps).");
  if (merchant.status !== "active") throw new Error(`Refused: the store is ${merchant.status}.`);
  if (from === PUBNET) return { changed: false, merchantId: merchant.id, from, network: PUBNET, operator, effectiveCaps: effectiveCaps(merchant) };

  const recipient = await (input.checkRecipient ?? createNetworkRecipientChecker(config))(payout, PUBNET);
  if (!recipient.ok) throw new Error(`Refused: the payout account cannot receive pubnet USDC (${recipient.reason}).`);
  const probes = input.probes ?? createPubnetProbes(config);
  const [rpcCheck, horizonCheck, facilitatorCheck] = await Promise.all([probes.rpc(), probes.horizon(), probes.facilitator()]);
  const failed = Object.entries({ rpc: rpcCheck, horizon: horizonCheck, facilitator: facilitatorCheck }).filter(([, result]) => !result.ok);
  if (failed.length) throw new Error(`Refused: pubnet ${failed.map(([name, result]) => `${name}: ${result.detail}`).join("; ")}.`);

  const payoutChanged = payout !== merchant.stellarRecipient;
  if (payoutChanged) db.setMerchantNetworkAndPayout(merchant.id, PUBNET, payout);
  else db.setMerchantNetwork(merchant.id, PUBNET);
  log("warn", "merchant.network_changed", { merchantId: merchant.id, from, to: PUBNET, network: PUBNET, action: "activate", operator });
  if (payoutChanged) log("warn", "merchant.payout_changed", { merchantId: merchant.id, network: PUBNET, action: "recipient_changed", operator });
  return {
    changed: true, merchantId: merchant.id, from, network: PUBNET, valueNotice: valueNotice(PUBNET), operator, at: new Date().toISOString(),
    effectiveCaps: effectiveCaps({ ...merchant, network: PUBNET }),
    payoutChanged,
    checks: { payoutTrustsPubnetUsdc: true, rpc: rpcCheck.detail, horizon: horizonCheck.detail, facilitator: facilitatorCheck.detail },
    killSwitch: `npm run merchant -- network ${merchant.id} testnet`,
  };
}
