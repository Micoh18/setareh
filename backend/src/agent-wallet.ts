import dotenv from "dotenv";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Asset, Horizon, Keypair } from "@stellar/stellar-sdk";
import { wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { ExactStellarScheme } from "@x402/stellar/exact/client";
import { DEFAULT_PUBNET_HORIZON_URL, createEd25519Signer } from "@x402/stellar";
import { PUBNET, TESTNET, isStellarNetwork, passphraseFor, usdcAddressFor, valueNotice, type StellarNetwork } from "./networks.js";
import { agentVersion, MIN_NODE_MAJOR, npxCommand, runningFromPackage } from "./agent-package.js";

/**
 * Buyer-side wallet helpers shared by the reference CLI (`demo:pay`, `demo:check`) and the
 * local MCP server (`agent:mcp`). The secret key is read from `agent.env`, stays in this process
 * and is never included in any value these functions return.
 */

export const HORIZON_TESTNET_URL = "https://horizon-testnet.stellar.org";
export { MIN_NODE_MAJOR };
/** The public service the published agent talks to unless agent.env says otherwise. */
export const DEFAULT_API_URL = "https://api.setareh.site";
export const RECOMMENDED_NODE_MAJOR = 24;
export const MIN_XLM_FOR_FEES = 1;

/**
 * `network` (AGENT_NETWORK) is the only network this wallet signs on: stellar:testnet unless agent.env says
 * stellar:pubnet explicitly. Pubnet signing also needs `rpcUrl` (AGENT_STELLAR_RPC_URL): SDF runs no public pubnet RPC.
 */
export type AgentEnv = { file: string; apiUrl?: string; maxUsdc?: string; secret?: string; agentKey?: string; network?: string; rpcUrl?: string; horizonUrl?: string };

/** The network this wallet may sign on. Anything but an explicit stellar:pubnet means testnet. */
export function agentNetwork(env: Pick<AgentEnv, "network">): StellarNetwork {
  return env.network === PUBNET ? PUBNET : TESTNET;
}

/** Horizon of the wallet's network: AGENT_HORIZON_URL, else the public one. */
export function agentHorizonUrl(env: Pick<AgentEnv, "network" | "horizonUrl">) {
  return env.horizonUrl ?? (agentNetwork(env) === PUBNET ? DEFAULT_PUBNET_HORIZON_URL : HORIZON_TESTNET_URL);
}

/** Shape of a Setareh agent key. It identifies this agent to the API; it is not the wallet secret. */
export const AGENT_KEY_PATTERN = /^sak_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/;

/**
 * Where `agent.env` lives: SETAREH_AGENT_ENV_FILE if set; `~/.setareh/agent.env` for the npm
 * package (its own folder sits in the npx cache and is replaced on every version); next to the
 * backend package for a clone of the repository, as before.
 */
export function agentEnvPath() {
  const override = process.env.SETAREH_AGENT_ENV_FILE;
  if (override) return resolve(process.cwd(), override);
  return runningFromPackage() ? join(homedir(), ".setareh", "agent.env") : resolve(dirname(fileURLToPath(import.meta.url)), "../agent.env");
}

export function loadAgentEnv(): AgentEnv {
  const file = agentEnvPath();
  dotenv.config({ path: file, quiet: true });
  return {
    file, apiUrl: process.env.SETAREH_API_URL?.trim() || DEFAULT_API_URL, maxUsdc: process.env.AGENT_MAX_USDC?.trim() || undefined, secret: process.env.AGENT_STELLAR_PRIVATE_KEY?.trim() || undefined, agentKey: process.env.SETAREH_AGENT_KEY?.trim() || undefined,
    network: process.env.AGENT_NETWORK?.trim() || undefined, rpcUrl: process.env.AGENT_STELLAR_RPC_URL?.trim() || undefined, horizonUrl: process.env.AGENT_HORIZON_URL?.trim() || undefined,
  };
}

/** Replaces the secret key with a marker wherever it could have leaked into a message. */
export function redactSecret(message: string, secret?: string) {
  return secret ? message.replaceAll(secret, "[redacted]") : message;
}

/** The header that identifies this agent; empty while the service runs without agent keys (local development). */
export function agentAuthorization(env: Pick<AgentEnv, "agentKey">): Record<string, string> {
  return env.agentKey ? { Authorization: `Bearer ${env.agentKey}` } : {};
}

export type SetupCheck = { name: string; ok: boolean; detail: string };
export type SetupReport = { ok: boolean; agentVersion: string; publicKey?: string; checks: SetupCheck[]; next: string };

export function usdcBalance(balances: Horizon.HorizonApi.BalanceLine[], network: StellarNetwork = TESTNET) {
  for (const line of balances) {
    if (line.asset_type !== "credit_alphanum4" && line.asset_type !== "credit_alphanum12") continue;
    if (new Asset(line.asset_code, line.asset_issuer).contractId(passphraseFor(network)) === usdcAddressFor(network)) return Number(line.balance);
  }
  return undefined;
}

/** Verifies, without signing or paying anything, that this machine can complete the evaluator walkthrough. */
export async function checkSetup(env: AgentEnv, options: { fetchImpl?: typeof fetch; horizonUrl?: string } = {}): Promise<SetupReport> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const checks: SetupCheck[] = [];
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });

  const nodeMajor = Number(process.versions.node.split(".")[0]);
  add("node", nodeMajor >= MIN_NODE_MAJOR, nodeMajor >= RECOMMENDED_NODE_MAJOR ? `Node ${process.versions.node}` : `Node ${process.versions.node}; se recomienda ${RECOMMENDED_NODE_MAJOR} o superior`);
  add("agent.env", existsSync(env.file), existsSync(env.file) ? `Encontrado en ${env.file}` : `No existe ${env.file}`);
  add("SETAREH_API_URL", Boolean(env.apiUrl), env.apiUrl ?? "Falta SETAREH_API_URL");
  const maxUsdc = spendingLimit(Number(env.maxUsdc ?? ""), env.network?.trim() === PUBNET ? PUBNET : TESTNET);
  const maxOk = Number.isFinite(maxUsdc) && maxUsdc > 0;
  add("AGENT_MAX_USDC", maxOk, maxOk ? `Tope local ${maxUsdc} USDC por pago` : "AGENT_MAX_USDC debe ser un número positivo");

  let keypair: Keypair | undefined;
  try {
    if (!env.secret) throw new Error("Falta AGENT_STELLAR_PRIVATE_KEY");
    keypair = Keypair.fromSecret(env.secret);
    add("AGENT_STELLAR_PRIVATE_KEY", true, `Clave válida; cuenta pública ${keypair.publicKey()}`);
  } catch (error) {
    add("AGENT_STELLAR_PRIVATE_KEY", false, env.secret ? "La clave no es una clave secreta Stellar válida (debe empezar con S y tener 56 caracteres)" : (error as Error).message);
  }

  const network = agentNetwork(env);
  if (env.network && !isStellarNetwork(env.network)) add("AGENT_NETWORK", false, `AGENT_NETWORK no es una red conocida (${env.network}); usa stellar:testnet o bórrala`);
  else if (network === PUBNET) {
    add("AGENT_NETWORK", true, "stellar:pubnet: esta wallet paga con USDC real");
    add("AGENT_STELLAR_RPC_URL", Boolean(env.rpcUrl), env.rpcUrl ? `RPC de la red principal: ${env.rpcUrl}` : "Falta AGENT_STELLAR_RPC_URL: la red principal no tiene un RPC público de SDF");
  }

  if (env.agentKey && !AGENT_KEY_PATTERN.test(env.agentKey)) add("SETAREH_AGENT_KEY", false, "SETAREH_AGENT_KEY no tiene el formato de una clave de agente (empieza con sak_); cópiala completa desde el mensaje que te enviaron");

  if (env.apiUrl) {
    let keyRequired = false;
    try {
      const response = await fetchImpl(new URL("/health", env.apiUrl), { signal: AbortSignal.timeout(10_000) });
      add("api", response.ok, response.ok ? `${env.apiUrl} responde ${response.status}` : `${env.apiUrl}/health respondió ${response.status}`);
      if (response.ok) keyRequired = ((await response.json().catch(() => ({}))) as { agentAuth?: string }).agentAuth === "required";
    } catch (error) {
      add("api", false, `No se pudo contactar ${env.apiUrl}: ${(error as Error).message}`);
    }
    if (keyRequired && !env.agentKey) {
      add("SETAREH_AGENT_KEY", false, "Falta SETAREH_AGENT_KEY en agent.env: pide tu clave de agente al equipo de Setareh");
    } else if (keyRequired && AGENT_KEY_PATTERN.test(env.agentKey ?? "")) {
      try {
        // The cheapest authenticated call: it proves the key is live without touching the store.
        const response = await fetchImpl(new URL("/v1/orders/agent-key-check", env.apiUrl), { headers: agentAuthorization(env), signal: AbortSignal.timeout(10_000) });
        add("SETAREH_AGENT_KEY", response.status !== 401 && response.status !== 429, response.status === 401 ? "La API rechazó la clave de agente: fue revocada, venció o está mal copiada" : response.status === 429 ? "Demasiados intentos con una clave inválida; espera una hora" : "Clave de agente aceptada por la API");
      } catch (error) {
        add("SETAREH_AGENT_KEY", false, `No se pudo comprobar la clave de agente: ${(error as Error).message}`);
      }
    }
  }

  if (keypair) {
    try {
      // Balance and trustline on the network this wallet signs on, never on another one.
      const account = await new Horizon.Server(options.horizonUrl ?? agentHorizonUrl(env)).loadAccount(keypair.publicKey());
      const xlm = Number(account.balances.find((line) => line.asset_type === "native")?.balance ?? "0");
      const where = network === PUBNET ? "de la red principal" : "de testnet";
      add("xlm", xlm >= MIN_XLM_FOR_FEES, `${xlm} XLM ${where} (mínimo ${MIN_XLM_FOR_FEES} para comisiones)`);
      const usdc = usdcBalance(account.balances, network);
      if (usdc === undefined) add("usdc", false, network === PUBNET ? "La cuenta no tiene trustline al USDC de la red principal (USDC real)" : `La cuenta no tiene trustline al USDC de testnet; corre ${npxCommand("init")} o pide USDC en el faucet de Circle`);
      else add("usdc", usdc > 0, `${usdc} ${valueNotice(network)}${maxOk && usdc < maxUsdc ? ` (menos que el tope local de ${maxUsdc})` : ""}`);
    } catch (error) {
      const notFound = (error as { response?: { status?: number } }).response?.status === 404;
      add("account", false, notFound ? (network === PUBNET ? "La cuenta no existe en la red principal" : `La cuenta no existe en testnet todavía; corre ${npxCommand("init")} o fondéala con Friendbot`) : `Horizon ${network === PUBNET ? "de la red principal" : "testnet"} no respondió: ${(error as Error).message}`);
    }
  }

  const ok = checks.every((check) => check.ok);
  return { ok, agentVersion: agentVersion(), publicKey: keypair?.publicKey(), checks, next: ok ? "Todo listo: puedes crear un quote y pagarlo" : "Corrige los puntos con ok=false antes de crear el quote" };
}

export type PayOutcome =
  | { outcome: "created"; httpStatus: number; order: unknown; recoveredFrom?: "connection_lost"; meaning?: string }
  | { outcome: "pending_verification"; httpStatus: number; order: unknown; meaning: string }
  | { outcome: "refused_locally"; message: string; meaning: string }
  | { outcome: "rejected_before_payment"; httpStatus: number; message: string; meaning: string }
  | { outcome: "failed_after_payment_attempt"; httpStatus: number; message: string; meaning: string };

/**
 * Plain-language reading of a non-created outcome, so the agent that relays it to a non-technical
 * person explains it the same way regardless of how the person phrased the request.
 */
export function describePayOutcome(outcome: "refused_locally" | "refused_network" | "rejected_before_payment" | "failed_after_payment_attempt" | "pending_verification", httpStatus?: number) {
  switch (outcome) {
    case "pending_verification":
      return "La wallet firmó y el facilitador dice que el pago se liquidó, pero Setareh todavía no lo ve en Stellar RPC y Horizon a la vez. No se creó la orden ni se cobrará de nuevo: consulta el estado con el mismo quoteId en un minuto; la orden se crea sola cuando la red lo confirma.";
    case "refused_locally":
      return "La wallet local se negó a firmar: no se movió USDC ni se creó ninguna orden.";
    case "refused_network":
      return "La wallet local se negó a firmar: este quote se paga en otra red que la que autoriza agent.env. Un quote de la red principal de Stellar (stellar:pubnet) se paga con USDC real, y esta wallet sólo firma ahí si agent.env dice AGENT_NETWORK=stellar:pubnet. No se movió dinero ni se creó ninguna orden.";
    case "rejected_before_payment":
      return httpStatus === 409
        ? "Setareh rechazó este cobro antes de que la wallet firmara nada: no se movió USDC ni se creó otra orden. Si el quote ya estaba pagado, ese rechazo es exactamente lo esperado y la orden original sigue intacta."
        : "Setareh no aceptó la solicitud antes de que la wallet firmara nada: no se movió USDC ni se creó ninguna orden.";
    case "failed_after_payment_attempt":
      return httpStatus === 0
        ? "La wallet firmó el pago, pero la conexión con Setareh se cortó antes de recibir respuesta. El cobro pudo haber ocurrido igual. No pagues de nuevo ni pidas otro quote: consulta el estado con el mismo quoteId; si se cobró, la orden aparece ahí."
        : "La wallet firmó el pago pero Setareh no confirmó la orden. No pidas otro quote: consulta el estado con el mismo quoteId para saber si el cobro ocurrió.";
  }
}

function decodePaymentRequired(response: Response) {
  const encoded = response.headers.get("payment-required");
  if (!encoded) throw new Error("Setareh did not return a PAYMENT-REQUIRED challenge.");
  return JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as { accepts: Array<{ network: string; asset: string; amount: string; payTo: string }> };
}

/**
 * Pays one quote with the local wallet: asks for the 402 challenge first, verifies network, asset
 * and the local spending limit, and only then signs and retries. Any non-402 answer to the first
 * request means nothing was signed; this is how a repeated quote is rejected (409).
 */
/** The most this agent signs per payment with real money, whatever agent.env says. */
export const MAINNET_MAX_USDC = "5";

/** The limit that applies: agent.env can lower the real-money ceiling, never raise it. */
export function spendingLimit(maxUsdc: number, network: StellarNetwork) {
  return network === PUBNET ? Math.min(maxUsdc, Number(MAINNET_MAX_USDC)) : maxUsdc;
}

export async function payQuote(input: { apiUrl: string; quoteId: string; secret: string; maxUsdc: number; agentKey?: string; network?: StellarNetwork; rpcUrl?: string; fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void> }): Promise<PayOutcome> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const endpoint = new URL(`/v1/quotes/${input.quoteId}/pay-and-place`, input.apiUrl).toString();
  // The agent key travels on both requests: the unpaid one that asks for the challenge and the signed retry.
  const request = { method: "POST", headers: { "Content-Type": "application/json", ...agentAuthorization(input) }, body: JSON.stringify({ userConfirmed: true }) };
  const preview = await fetchImpl(endpoint, request);
  if (preview.status !== 402) return { outcome: "rejected_before_payment", httpStatus: preview.status, message: await preview.text(), meaning: describePayOutcome("rejected_before_payment", preview.status) };
  const requirement = decodePaymentRequired(preview).accepts[0];
  // The wallet signs only on the network agent.env allows (testnet unless AGENT_NETWORK=stellar:pubnet).
  const allowed = input.network ?? TESTNET;
  if (requirement && isStellarNetwork(requirement.network) && requirement.network !== allowed) return { outcome: "refused_locally", message: `Setareh requested a payment on ${requirement.network} (${valueNotice(requirement.network)}); this wallet only signs on ${allowed}.`, meaning: describePayOutcome("refused_network") };
  if (!requirement || requirement.network !== allowed || requirement.asset !== usdcAddressFor(allowed)) return { outcome: "refused_locally", message: "Setareh requested an unsupported payment network or asset.", meaning: describePayOutcome("refused_locally") };
  if (allowed === PUBNET && !input.rpcUrl) return { outcome: "refused_locally", message: "AGENT_STELLAR_RPC_URL is required to sign on stellar:pubnet.", meaning: describePayOutcome("refused_locally") };
  const limit = spendingLimit(input.maxUsdc, allowed);
  if (BigInt(requirement.amount) > BigInt(Math.round(limit * 10_000_000))) return { outcome: "refused_locally", message: `Quote exceeds the local ${limit} USDC spending limit.`, meaning: describePayOutcome("refused_locally") };

  const signer = createEd25519Signer(input.secret, allowed);
  // x402 defaults to a conservative $1 cap. Keep the SDK cap aligned with the explicit local
  // limit checked above rather than disabling its spend controls for the demo wallet.
  const client = x402Client.fromConfig({
    schemes: [{ network: allowed, client: new ExactStellarScheme(signer, input.rpcUrl ? { url: input.rpcUrl } : undefined) }],
    spendControls: { maxAmountPerPayment: `$${limit}` },
  });
  let response: Response;
  let requests = 0;
  const counted = ((...args: Parameters<typeof fetch>) => { requests += 1; return fetchImpl(...args); }) as typeof fetch;
  try {
    // Setareh answers a paid request in about ten seconds. Without a limit, an answer lost on the way
    // leaves the person waiting until some proxy closes the connection, a minute or more later.
    response = await wrapFetchWithPayment(counted, client)(endpoint, { ...request, signal: AbortSignal.timeout(PAID_REQUEST_TIMEOUT_MS) });
  } catch (error) {
    // The SDK simulates the transfer before signing it. When that fails (typically, not enough USDC)
    // no signed request ever left, so there is no charge to look for and nothing to warn about.
    if (requests < 2 && error instanceof Error && error.message.startsWith("Failed to create payment payload")) {
      return { outcome: "refused_locally", message: error.message, meaning: /insufficient balance/i.test(error.message) ? NO_BALANCE : describePayOutcome("refused_locally") };
    }
    // The signed request may have reached Setareh and settled even though no answer came back
    // (a dropped connection reads as "fetch failed"). Ask Setareh what happened to the quote before
    // answering: an order that exists is a purchase that worked, not a failure to explain.
    const lost = await statusAfterLostAnswer({ ...input, fetchImpl });
    if (lost.order) return { outcome: "created", httpStatus: 200, order: lost.status, recoveredFrom: "connection_lost", meaning: "La conexión con Setareh se cortó antes de recibir la respuesta del pago, pero el agente consultó el estado del quote y la orden está creada. Se cobró una sola vez; no hay que pagar de nuevo." };
    const message = `${describeFetchError(error)}${lost.lastStatus ? `; último estado del quote: ${lost.lastStatus}` : "; no se pudo consultar el estado del quote"}`;
    return { outcome: "failed_after_payment_attempt", httpStatus: 0, message, meaning: describePayOutcome("failed_after_payment_attempt", 0) };
  }
  if (!response.ok) return { outcome: "failed_after_payment_attempt", httpStatus: response.status, message: await response.text(), meaning: describePayOutcome("failed_after_payment_attempt", response.status) };
  if (response.status === 202) return { outcome: "pending_verification", httpStatus: response.status, order: await response.json(), meaning: describePayOutcome("pending_verification", response.status) };
  return { outcome: "created", httpStatus: response.status, order: await response.json() };
}

const NO_BALANCE = "La wallet no tiene USDC suficiente para pagar este quote, así que no firmó nada: no se movió USDC ni se creó ninguna orden. Carga USDC en la wallet y paga el mismo quote si no ha vencido.";
const PAID_REQUEST_TIMEOUT_MS = 45_000;
const LOST_ANSWER_CHECKS = 8;
const LOST_ANSWER_WAIT_MS = 4_000;

/** `fetch failed` hides why: the cause (ECONNRESET, UND_ERR_SOCKET, a timeout) is what tells a dropped connection from an unreachable host. */
export function describeFetchError(error: unknown) {
  if (!(error instanceof Error)) return String(error);
  const cause = (error as { cause?: { code?: unknown; message?: unknown } }).cause;
  const detail = typeof cause?.code === "string" ? cause.code : typeof cause?.message === "string" ? cause.message : error.name !== "Error" && error.name !== "TypeError" ? error.name : "";
  return detail ? `${error.message} (${detail})` : error.message;
}

/**
 * After a signed request that got no answer, reads the quote's status for about half a minute. Reading
 * never charges: it is the same lookup as get_order_status. Returns the status once it carries an order.
 */
async function statusAfterLostAnswer(input: { apiUrl: string; quoteId: string; agentKey?: string; fetchImpl: typeof fetch; sleep?: (ms: number) => Promise<void> }) {
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let lastStatus: string | undefined;
  for (let attempt = 0; attempt < LOST_ANSWER_CHECKS; attempt += 1) {
    await sleep(attempt === 0 ? 1_000 : LOST_ANSWER_WAIT_MS);
    try {
      const response = await input.fetchImpl(new URL(`/v1/orders/${input.quoteId}`, input.apiUrl), { headers: agentAuthorization(input), signal: AbortSignal.timeout(10_000) });
      if (!response.ok) continue;
      const status = (await response.json()) as { status?: string; order?: unknown };
      lastStatus = status.status ?? lastStatus;
      if (status.order) return { order: true as const, status, lastStatus };
    } catch { /* the connection may still be down; the next check tries again */ }
  }
  return { order: false as const, lastStatus };
}

/** Public Horizon lookup of a settled transaction; anyone can repeat it without credentials. */
export async function horizonTransaction(hash: string, options: { fetchImpl?: typeof fetch; horizonUrl?: string } = {}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const response = await fetchImpl(`${options.horizonUrl ?? HORIZON_TESTNET_URL}/transactions/${encodeURIComponent(hash)}`);
  if (response.status === 404) return { found: false as const, hash };
  if (!response.ok) throw new Error(`Horizon respondió ${response.status}`);
  const record = (await response.json()) as { successful: boolean; ledger: number; created_at: string; source_account: string };
  return { found: true as const, hash, successful: record.successful, ledger: record.ledger, createdAt: record.created_at, sourceAccount: record.source_account, url: `${options.horizonUrl ?? HORIZON_TESTNET_URL}/transactions/${hash}` };
}
