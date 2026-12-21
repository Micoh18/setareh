import dotenv from "dotenv";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { CommerceService } from "./commerce.js";
import { loadConfig } from "./config.js";
import { SetarehDatabase } from "./db.js";
import { createHttpApp } from "./http.js";
import { createMcpServer } from "./mcp.js";
import { createNativeDirectory } from "./native-store.js";
import { resolveTransport } from "./runtime.js";
import { createShopifyRuntime } from "./shopify-oauth.js";
import { startSettlementWorker } from "./settlement-worker.js";
import { composeDirectories } from "./store-platform.js";
import { PROTOCOL_CHECK_INTERVAL_MS, checkProtocol } from "./stellar-preflight.js";
import { log } from "./log.js";

dotenv.config({ path: resolve(dirname(fileURLToPath(import.meta.url)), "../.env"), quiet: true });

const config = loadConfig();
const database = new SetarehDatabase(config.databasePath);
const shopify = createShopifyRuntime(database, config.baseUrl);
// Each store is served by the platform recorded on it. The environment store is still Shopify's, and the
// service registers it at start-up exactly as before.
const stores = { ...composeDirectories({ shopify: shopify.directory, native: createNativeDirectory(database) }), environmentStore: shopify.directory.environmentStore };
const commerce = new CommerceService(config, database, stores);
const server = createMcpServer(commerce, config);
const transport = resolveTransport(process.env.SETAREH_TRANSPORT, config.port);

if (transport === "http" || transport === "both") {
  const app = createHttpApp(commerce, { shopifyOAuth: shopify.oauth });
  const host = config.httpHost ?? "127.0.0.1";
  app.listen(config.port!, host, () => log("info", "server.listening", { url: config.baseUrl ?? `http://${host}:${config.port}`, authMode: shopify.mode, oauthRoutes: shopify.oauth ? "enabled" : "disabled" }));
  if (config.agentAuth === "off") log("warn", "server.agent_auth", { status: "off", reason: "SETAREH_AGENT_AUTH=off serves /v1 without agent keys; never use it on a public address" });
  // Protocol preflight: say so at start-up when the network moved past the version this build was tested with.
  // It is repeated while the service runs: /health shows the network as it is now, not as it was at start-up.
  let lastProtocolStatus: string | undefined;
  const runProtocolCheck = () => checkProtocol(commerce.chain).then((check) => {
    const status = !check.supported ? "newer_than_tested" : !check.consistent ? "readers_disagree" : "known";
    // Logged at start-up and whenever the status changes, not every ten minutes.
    if (status !== lastProtocolStatus) log(status === "known" ? "info" : "warn", "stellar.protocol", { status, amount: check.rpc.protocolVersion ?? check.horizon.protocolVersion ?? undefined, reason: check.rpc.error ?? check.horizon.error });
    lastProtocolStatus = status;
  }).catch(() => undefined);
  void runProtocolCheck();
  setInterval(() => void runProtocolCheck(), PROTOCOL_CHECK_INTERVAL_MS).unref();
  const worker = config.settlementWorker ?? { enabled: true, intervalMs: 30_000, maxUnknownMs: 5 * 60_000, maxVerificationMs: 5 * 60_000 };
  if (worker.enabled) {
    const retention = config.retention?.auto ? config.retention : undefined;
    startSettlementWorker({ db: database, commerce, options: { maxUnknownMs: worker.maxUnknownMs, maxVerificationMs: worker.maxVerificationMs, retention } }, worker.intervalMs);
  } else {
    log("warn", "settlement.worker", { action: "disabled" });
  }
}

if (transport === "stdio" || transport === "both") {
  log("info", "server.started", { transport: "stdio" });
  void serveStdio(() => server);
} else {
  log("info", "server.started", { transport: "http" });
}
