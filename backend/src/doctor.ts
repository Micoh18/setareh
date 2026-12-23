import dotenv from "dotenv";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { existsSync } from "node:fs";
import { CommerceService, asNetwork } from "./commerce.js";
import { createStoreRuntime, shopifyConfigured, verifyStore } from "./store-runtime.js";
import { loadConfig } from "./config.js";
import { SetarehDatabase } from "./db.js";
import { shopifyAuthMode } from "./shopify-oauth.js";
import { createNetworkRecipientChecker } from "./merchant-setup.js";
import { PUBNET, PUBNET_HARD_CAPS, TESTNET, effectiveCaps, endpointsFor, missingPubnetSettings, networkOpen, type StellarNetwork } from "./networks.js";
import { KNOWN_PROTOCOL_VERSION, checkProtocol } from "./stellar-preflight.js";

dotenv.config({ path: resolve(dirname(fileURLToPath(import.meta.url)), "../.env"), quiet: true });

// An instance that serves native stores only sets no SHOPIFY_* variable, and none is asked of it. With any
// of them set, Shopify is meant to be served and everything it needs is required, as before.
const withShopify = shopifyConfigured();
const authMode = withShopify ? shopifyAuthMode() : undefined;
const required = [...(withShopify ? ["SHOPIFY_STORE_DOMAIN", "SHOPIFY_CLIENT_ID", "SHOPIFY_CLIENT_SECRET", "STELLAR_MERCHANT_ADDRESS"] : []), "SETAREH_USDC_PER_CLP", ...(authMode === "authorization_code" ? ["SETAREH_TOKEN_ENCRYPTION_KEY", "SETAREH_BASE_URL"] : [])];
const missing = required.filter((name) => !process.env[name]?.trim());

async function main() {
  if (missing.length) {
    process.stdout.write(`${JSON.stringify({ ok: false, missing, message: "Complete backend/.env before the demo. Values are intentionally not displayed." }, null, 2)}\n`);
    process.exitCode = 1;
    return;
  }

    const config = loadConfig();
  const report: Record<string, unknown> = {
    ok: true,
    network: config.stellarNetwork,
    paymentAsset: config.stellarAsset,
    merchantAddressConfigured: Boolean(config.stellarMerchantAddress),
    shopifyAuthMode: authMode ?? "shopify_not_configured",
    agentAuth: config.agentAuth ?? "required",
    quoteTtlMinutes: config.quoteTtlMinutes,
    agentEnvironmentFilePresent: existsSync(resolve(process.cwd(), "agent.env")),
    verifyMode: process.argv.includes("--verify"),
  };
  // Every warning is kept: a second one must not replace the first.
  const warn = (message: string) => { report.warning = report.warning ? `${report.warning} | ${message}` : message; };
  if (config.agentAuth === "off") warn("SETAREH_AGENT_AUTH=off: /v1 is served without agent keys. Use it only on a local address.");
  // The deployment lock for real money, and what pubnet would still need. Never the API key itself.
  report.pubnet = { lock: config.pubnetAllowed ? "open" : "closed", missing: missingPubnetSettings(config), facilitatorApiKeySet: Boolean(config.pubnet?.facilitatorApiKey), hardCaps: PUBNET_HARD_CAPS };
  if (process.argv.includes("--verify")) {
    const database = new SetarehDatabase(config.databasePath);
    const runtime = createStoreRuntime(database, config.baseUrl);
    // Registers the environment store exactly as the service does at start-up, so the list below is what the service serves.
    const commerce = new CommerceService(config, database, runtime.stores);
    if (runtime.shopify?.oauth) report.shopifyInstallation = runtime.shopify.oauth.installationStatus(runtime.shopify.client.domain);
    // Each store's payout account is checked on the store's own network (its Horizon, its USDC).
    const checkRecipient = createNetworkRecipientChecker(config);
    const networksInUse = new Set<StellarNetwork>([TESTNET]);
    const stores: Array<Record<string, unknown>> = [];
    let failedStores = 0;
    for (const merchant of database.listMerchants()) {
      // One line per store: who it is, whether it can sell, and what was actually verified. Never the payout address itself.
      const caps = effectiveCaps(merchant);
      const entry: Record<string, unknown> = { merchant: merchant.id, name: merchant.name, ...(merchant.platform !== "shopify" ? { platform: merchant.platform } : {}), shopDomain: merchant.shopDomain, status: merchant.status, network: merchant.network, networkOpen: networkOpen(config, merchant.network).open, configuredBy: merchant.configuredBy, maxOrderUsdc: merchant.maxOrderUsdc, maxDayUsdc: merchant.maxDayUsdc, ...(caps.hardCapped ? { appliedCaps: { maxOrderUsdc: caps.maxOrderUsdc, maxDayUsdc: caps.maxDayUsdc } } : {}), agentKeys: database.listAgentKeys(merchant.id).filter((key) => !key.revokedAt).length };
      if (merchant.status === "active") {
        try {
          networksInUse.add(asNetwork(merchant.network));
          // Each store is checked on the platform it is on: Shopify's scopes, what a native store holds, or what a WooCommerce store answers.
          const checked = await verifyStore({ merchant, config, db: database, stores: runtime.stores, checkRecipient });
          entry.verified = checked.verified;
          checked.warnings.forEach(warn);
        } catch (error) {
          failedStores += 1;
          entry.verified = false;
          entry.error = error instanceof Error ? error.message : "verification failed";
        }
      }
      stores.push(entry);
    }
    report.stores = stores;
    // The database must itself refuse one Stellar transaction on two payments (review, P2, second barrier).
    const transactionIndex = database.transactionIndexStatus();
    report.transactionHashUnique = transactionIndex.unique;
    if (!transactionIndex.unique) throw new Error(`The unique index over the transaction hash is missing: ${transactionIndex.duplicates.length} hash(es) appear on more than one payment (${transactionIndex.duplicates.map((hash) => `${hash.slice(0, 8)}…`).join(", ")}). Resolve those rows and restart.`);
    // Where quotes get their rate. Real money needs a live one, and a live one must be answering now.
    const pubnetStores = stores.filter((store) => store.status === "active" && store.network === PUBNET).length;
    if (!commerce.fx.live) {
      if (pubnetStores > 0) throw new Error(`${pubnetStores} active store(s) are on ${PUBNET} but SETAREH_FX_MODE is not live: their quotes are refused. Real money is not priced with a fixed rate.`);
      report.exchangeRate = commerce.fx.status();
    } else {
      try {
        await commerce.fx.current();
      } catch (error) {
        throw new Error(`Exchange rate: ${error instanceof Error ? error.message : "unavailable"} ${"reasons" in (error as object) ? `(${((error as { reasons: string[] }).reasons).join("; ")})` : ""}`.trim());
      }
      report.exchangeRate = commerce.fx.status();
    }
    report.activeStores = stores.filter((store) => store.status === "active").length;
    if (failedStores > 0) throw new Error(`${failedStores} active store(s) failed verification: ${stores.filter((store) => store.error).map((store) => `${store.merchant} (${store.error})`).join("; ")}`);
    if (runtime.shopify) {
      const variants = await runtime.shopify.client.searchVariants("", 1);
      report.shopify = { connected: true, sampleVariants: variants.length, requiredScopesVerified: true };
    } else {
      report.shopify = { configured: false };
    }
    // Pubnet is checked whenever its lock is open, even before any store uses it: that is the moment to find out.
    if (config.pubnetAllowed) networksInUse.add(PUBNET);
    const networks: Record<string, unknown> = {};
    for (const network of networksInUse) {
      const endpoints = endpointsFor(config, network);
      if (!endpoints.facilitatorUrl) throw new Error(`${network}: no facilitator is configured (X402_PUBNET_FACILITATOR_URL).`);
      const facilitatorUrl = new URL(endpoints.facilitatorUrl.endsWith("/") ? "supported" : `${endpoints.facilitatorUrl}/supported`);
      const facilitator = await fetch(facilitatorUrl, { headers: { Accept: "application/json", ...(endpoints.facilitatorApiKey ? { Authorization: `Bearer ${endpoints.facilitatorApiKey}` } : {}) } });
      if (!facilitator.ok) throw new Error(`${network}: facilitator support check failed (${facilitator.status}).`);
      const capabilities = await facilitator.json() as { kinds?: Array<{ network?: string; scheme?: string }> };
      if (!(capabilities.kinds?.some((kind) => kind.network === network && kind.scheme === "exact") ?? false)) throw new Error(`Facilitator does not advertise exact settlement for ${network}.`);
      // Both network readers must answer: every order needs the hash confirmed by Stellar RPC and Horizon of its own network.
      const protocol = await checkProtocol(commerce.chainFor(network));
      if (protocol.rpc.error) throw new Error(`${network}: Stellar RPC is not answering: ${protocol.rpc.error}`);
      if (protocol.horizon.error) throw new Error(`${network}: Horizon is not answering: ${protocol.horizon.error}`);
      networks[network] = { facilitator: { connected: true, exact: true }, rpc: { connected: true, protocolVersion: protocol.rpc.protocolVersion }, horizon: { connected: true, protocolVersion: protocol.horizon.protocolVersion }, protocolSupported: protocol.supported };
      if (!protocol.consistent) warn(`${network}: Stellar RPC reports protocol ${protocol.rpc.protocolVersion} and Horizon ${protocol.horizon.protocolVersion}. Verification needs both readers to agree; this is a warning only, payments are not blocked by it.`);
      if (!protocol.supported) warn(`${network} runs a protocol newer than ${protocol.known}, the version this build was tested with. Run a smoke purchase before accepting payments.`);
    }
    const testnet = networks[TESTNET] as { rpc: unknown; horizon: unknown; protocolSupported: boolean };
    report.facilitator = { connected: true, stellarTestnetExact: true };
    report.stellar = { ...testnet, knownProtocolVersion: KNOWN_PROTOCOL_VERSION, settlementWorker: config.settlementWorker?.enabled === false ? "off" : "on" };
    report.networks = networks;
  }
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "Preflight check failed.";
  process.stdout.write(`${JSON.stringify({ ok: false, message }, null, 2)}\n`);
  process.exitCode = 1;
});
