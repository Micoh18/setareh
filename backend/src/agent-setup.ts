import dotenv from "dotenv";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { Asset, BASE_FEE, Horizon, Keypair, Networks, Operation, TransactionBuilder, type xdr } from "@stellar/stellar-sdk";
import type { Placement } from "./agent-install.js";
import { AGENT_PACKAGE_NAME, agentEntryPoint, agentVersion, npxCommand } from "./agent-package.js";
import { agentHorizonUrl, agentNetwork, AGENT_KEY_PATTERN, checkSetup, DEFAULT_API_URL, MAINNET_MAX_USDC, redactSecret, usdcBalance, type AgentEnv, type SetupReport } from "./agent-wallet.js";
import { PUBNET, TESTNET, type StellarNetwork } from "./networks.js";

/**
 * `init`: prepares a machine to run the buyer agent without cloning the repository. Every step
 * checks before it acts, so running it twice reuses the same wallet and the same registration. The
 * wallet secret is generated here, written only to agent.env and never printed.
 */

export const FRIENDBOT_URL = "https://friendbot.stellar.org";
/** Circle's testnet USDC; its Stellar Asset Contract is the USDC_TESTNET_ADDRESS x402 pays with. */
export const USDC_TESTNET_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
export const USDC_TESTNET = new Asset("USDC", USDC_TESTNET_ISSUER);
export const CIRCLE_FAUCET_URL = "https://faucet.circle.com";
/** Enough for several pilot purchases; bought only when the wallet holds less than the minimum. */
export const USDC_TARGET = "20";
export const USDC_MINIMUM = 5;
/** Never spend more testnet XLM than this on the swap, whatever the order book says. */
export const MAX_XLM_FOR_USDC = 500;
/** The evaluator guide's spending cap, equal to the test USDC the wallet is funded with: anything above it is refused locally. */
export const DEFAULT_MAX_USDC = "20";
export const MCP_SERVER_NAME = "setareh";

/** Circle's USDC on the main network: real money. Its contract is the one x402 pays with on stellar:pubnet. */
export const USDC_PUBNET = new Asset("USDC", "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN");
/** Written to agent.env by `init --mainnet`; SDF runs no public RPC for the main network. */
export const DEFAULT_PUBNET_RPC_URL = "https://mainnet.sorobanrpc.com";
/** 1 XLM keeps the account open, 0.5 the USDC trustline, the rest pays fees. */
export const MAINNET_MIN_XLM = 2;

// ---------------------------------------------------------------------------------------------
// agent.env

/** Sets KEY=value lines in an env file's text, replacing existing ones and appending the rest. */
export function upsertEnvText(text: string, updates: Record<string, string>) {
  const pending = new Map(Object.entries(updates));
  const lines = text.split(/\r?\n/).map((line) => {
    const key = /^\s*([A-Z0-9_]+)\s*=/.exec(line)?.[1];
    if (!key || !pending.has(key)) return line;
    const value = pending.get(key)!;
    pending.delete(key);
    return `${key}=${value}`;
  });
  while (lines.length > 0 && lines.at(-1) === "") lines.pop();
  for (const [key, value] of pending) lines.push(`${key}=${value}`);
  return `${lines.join("\n")}\n`;
}

const MAINNET_FILE_HEADER = [
  "# Agente comprador de Setareh (red principal: DINERO REAL). Creado por `setareh-agent init --mainnet`.",
  "# AGENT_STELLAR_PRIVATE_KEY mueve los fondos de esta wallet: no compartas ni copies este archivo.",
  "",
].join("\n");

const NEW_FILE_HEADER = [
  "# Agente comprador de Setareh (testnet). Creado por `setareh-agent init`.",
  "# AGENT_STELLAR_PRIVATE_KEY mueve los fondos de esta wallet: no compartas ni copies este archivo.",
  "",
].join("\n");

export type EnvFileResult = { env: AgentEnv; created: boolean; changed: string[] };

/**
 * Creates agent.env, or completes an existing one without touching what is already there: the
 * wallet is never replaced, only the agent key when the person passes a new one explicitly.
 * Throws, without writing anything, if the existing file holds a secret that is not valid, or if
 * `mainnet` is asked for on a file whose wallet was made for testnet.
 */
export function prepareEnvFile(file: string, agentKey: string | undefined, mainnet = false): EnvFileResult {
  const created = !existsSync(file);
  const text = created ? (mainnet ? MAINNET_FILE_HEADER : NEW_FILE_HEADER) : readFileSync(file, "utf8");
  const current = dotenv.parse(text);
  const existingSecret = current.AGENT_STELLAR_PRIVATE_KEY?.trim();
  if (existingSecret) {
    try {
      Keypair.fromSecret(existingSecret);
    } catch {
      throw new Error(`${file} ya existe y su AGENT_STELLAR_PRIVATE_KEY no es una clave Stellar válida. No lo modifico: corrígela o mueve ese archivo a otra carpeta y vuelve a correr init.`);
    }
  }

  const onMainnet = current.AGENT_NETWORK?.trim() === PUBNET;
  if (mainnet && existingSecret && !onMainnet) {
    throw new Error(`${file} ya existe y su wallet es de prueba (testnet). No la convierto en una de dinero real: cambia el nombre de ese archivo a agent-testnet.env y vuelve a correr init --mainnet.`);
  }
  const real = mainnet || onMainnet;

  const updates: Record<string, string> = {};
  if (real && !onMainnet) updates.AGENT_NETWORK = PUBNET;
  if (real && !current.AGENT_STELLAR_RPC_URL?.trim()) updates.AGENT_STELLAR_RPC_URL = DEFAULT_PUBNET_RPC_URL;
  if (!current.SETAREH_API_URL?.trim()) updates.SETAREH_API_URL = DEFAULT_API_URL;
  if (agentKey && agentKey !== current.SETAREH_AGENT_KEY?.trim()) updates.SETAREH_AGENT_KEY = agentKey;
  else if (current.SETAREH_AGENT_KEY === undefined) updates.SETAREH_AGENT_KEY = "";
  if (!existingSecret) updates.AGENT_STELLAR_PRIVATE_KEY = Keypair.random().secret();
  if (!current.AGENT_MAX_USDC?.trim()) updates.AGENT_MAX_USDC = real ? MAINNET_MAX_USDC : DEFAULT_MAX_USDC;
  // A file made for testnet may carry a higher limit. A lower one is the person's choice and stays.
  else if (real && Number(current.AGENT_MAX_USDC) > Number(MAINNET_MAX_USDC)) updates.AGENT_MAX_USDC = MAINNET_MAX_USDC;

  const changed = Object.keys(updates);
  if (changed.length > 0) {
    // 0700/0600 keep other users of the machine out on macOS and Linux. On Windows these modes
    // are ignored; the file sits in the user's profile, which other accounts cannot read.
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, upsertEnvText(text, updates), { mode: 0o600 });
    try { chmodSync(file, 0o600); } catch { /* best effort where the file system has no modes */ }
  }
  const values = { ...current, ...updates };
  const env: AgentEnv = {
    file,
    apiUrl: values.SETAREH_API_URL?.trim() || DEFAULT_API_URL,
    agentKey: values.SETAREH_AGENT_KEY?.trim() || undefined,
    secret: values.AGENT_STELLAR_PRIVATE_KEY?.trim() || undefined,
    maxUsdc: values.AGENT_MAX_USDC?.trim() || undefined,
    network: values.AGENT_NETWORK?.trim() || undefined,
    rpcUrl: values.AGENT_STELLAR_RPC_URL?.trim() || undefined,
    horizonUrl: values.AGENT_HORIZON_URL?.trim() || undefined,
  };
  return { env, created, changed };
}

// ---------------------------------------------------------------------------------------------
// Testnet ledger

export type AccountBalances = { xlm: number; usdc?: number };

const SUBMIT_TIMEOUT_SECONDS = 120;

/** The few testnet operations init needs, behind an interface so tests run without a network. */
export type TestnetLedger = {
  balances(publicKey: string): Promise<AccountBalances | undefined>;
  fund(publicKey: string): Promise<void>;
  addUsdcTrustline(keypair: Keypair): Promise<void>;
  /** Buys `amount` USDC with XLM on the testnet DEX; returns undefined when no route fits the cap. */
  buyUsdc(keypair: Keypair, amount: string): Promise<{ xlmSpent: string } | undefined>;
};

export function horizonLedger(options: { network?: StellarNetwork; horizonUrl?: string; friendbotUrl?: string; fetchImpl?: typeof fetch } = {}): TestnetLedger {
  const network = options.network ?? TESTNET;
  const real = network === PUBNET;
  const server = new Horizon.Server(options.horizonUrl ?? agentHorizonUrl({ network }));
  const fetchImpl = options.fetchImpl ?? fetch;
  const submit = async (keypair: Keypair, operation: xdr.Operation) => {
    const account = await server.loadAccount(keypair.publicKey());
    // Expiry counted from Horizon's clock: a computer running a minute behind would otherwise sign a transaction that is already too late.
    const timebounds = await server.fetchTimebounds(SUBMIT_TIMEOUT_SECONDS);
    const transaction = new TransactionBuilder(account, { fee: real ? "100000" : BASE_FEE, networkPassphrase: real ? Networks.PUBLIC : Networks.TESTNET, timebounds }).addOperation(operation).build();
    transaction.sign(keypair);
    try {
      await server.submitTransaction(transaction);
    } catch (error) {
      const codes = (error as { response?: { data?: { extras?: { result_codes?: { transaction?: string; operations?: string[] } } } } }).response?.data?.extras?.result_codes;
      if (!codes) throw error;
      throw new Error(`La red ${real ? "principal" : "de prueba"} rechazó la transacción (${[codes.transaction, ...(codes.operations ?? [])].filter(Boolean).join(", ")})`, { cause: error });
    }
  };
  return {
    async balances(publicKey) {
      try {
        const account = await server.loadAccount(publicKey);
        return { xlm: Number(account.balances.find((line) => line.asset_type === "native")?.balance ?? "0"), usdc: usdcBalance(account.balances, network) };
      } catch (error) {
        if ((error as { response?: { status?: number } }).response?.status === 404) return undefined;
        throw error;
      }
    },
    async fund(publicKey) {
      if (real) throw new Error("La red principal no regala fondos");
      const response = await fetchImpl(`${options.friendbotUrl ?? FRIENDBOT_URL}/?addr=${encodeURIComponent(publicKey)}`, { signal: AbortSignal.timeout(60_000) });
      if (!response.ok) throw new Error(`Friendbot respondió ${response.status}`);
    },
    async addUsdcTrustline(keypair) {
      await submit(keypair, Operation.changeTrust({ asset: real ? USDC_PUBNET : USDC_TESTNET }));
    },
    async buyUsdc(keypair, amount) {
      if (real) return undefined; // init never trades real money
      const { records } = await server.strictReceivePaths([Asset.native()], USDC_TESTNET, amount).call();
      const cheapest = records.filter((record) => record.source_asset_type === "native").sort((a, b) => Number(a.source_amount) - Number(b.source_amount))[0];
      if (!cheapest) return undefined;
      // 5% slippage on top of the quoted path; the trade fails rather than overpay.
      const sendMax = (Number(cheapest.source_amount) * 1.05).toFixed(7);
      if (Number(sendMax) > MAX_XLM_FOR_USDC) return undefined;
      const path = cheapest.path.map((hop) => (hop.asset_type === "native" ? Asset.native() : new Asset(hop.asset_code, hop.asset_issuer)));
      await submit(keypair, Operation.pathPaymentStrictReceive({ sendAsset: Asset.native(), sendMax, destination: keypair.publicKey(), destAsset: USDC_TESTNET, destAmount: amount, path }));
      return { xlmSpent: cheapest.source_amount };
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Claude Code registration

export type McpRegistration = { args: string[]; display: string };

function quoteForDisplay(arg: string) {
  return /[\s"]/.test(arg) ? `"${arg.replaceAll('"', '\\"')}"` : arg;
}

/** How Claude Code starts the server without the PATH: this Node binary running the installed CLI. */
export type DirectLaunch = { node: string; script: string };

function defaultLaunch(): DirectLaunch | undefined {
  const script = agentEntryPoint();
  return script ? { node: process.execPath, script } : undefined;
}

/**
 * The `claude mcp add` arguments, at user scope so the agent is available from any folder.
 *
 * From the installed package the server starts as `<absolute node> <absolute dist/agent-cli.js> mcp`:
 * no `cmd`, `npx` or PATH lookup when Claude Code launches it (in the December repetitions that
 * lookup failed on Windows machines), and no network round trip on every start. The npx form,
 * pinned to this version (`cmd /c` on native Windows), stays for a clone of the repository and
 * as the fallback shown to type by hand.
 */
export function mcpRegistration(options: { envFile?: string; platform?: NodeJS.Platform; version?: string; launch?: DirectLaunch | null } = {}): McpRegistration {
  const platform = options.platform ?? process.platform;
  const launch = options.launch === undefined ? defaultLaunch() : options.launch ?? undefined;
  const env = options.envFile ? ["-e", `SETAREH_AGENT_ENV_FILE=${options.envFile}`] : [];
  const command = launch
    ? [launch.node, launch.script, "mcp"]
    : [...(platform === "win32" ? ["cmd", "/c", "npx"] : ["npx"]), "-y", `${AGENT_PACKAGE_NAME}@${options.version ?? agentVersion()}`, "mcp"];
  const args = ["mcp", "add", "--scope", "user", MCP_SERVER_NAME, ...env, "--", ...command];
  return { args, display: ["claude", ...args].map(quoteForDisplay).join(" ") };
}

/** Where Claude Code's native installer puts the binary; on Windows that folder is often missing from PATH. */
export function nativeClaudePath(platform: NodeJS.Platform = process.platform, home = homedir()) {
  return platform === "win32" ? join(home, ".local", "bin", "claude.exe") : join(home, ".local", "bin", "claude");
}

export type ClaudeCli = {
  available(): boolean;
  run(args: string[]): { ok: boolean; output: string };
  /** Set when `claude` was only found at the native installer's path, not on the PATH. */
  outsidePath?(): string | undefined;
};

/**
 * Runs the real `claude` binary. On Windows it may be a .cmd shim, which only starts through a
 * shell. If the PATH has no `claude`, it falls back to the native installer's folder and runs the
 * binary there by absolute path, so `init` can still register the server.
 */
export function systemClaude(options: { nativePath?: string } = {}): ClaudeCli {
  const shell = process.platform === "win32";
  const onPath = (args: string[]) => {
    // Through a shell the command goes as one quoted string: Node deprecates passing args alongside shell.
    const result = shell
      ? spawnSync(["claude", ...args].map(quoteForDisplay).join(" "), { encoding: "utf8", shell, timeout: 60_000 })
      : spawnSync("claude", args, { encoding: "utf8", timeout: 60_000 });
    return { ok: result.status === 0, output: `${result.stdout ?? ""}${result.stderr ?? ""}`.trim() };
  };
  const native = options.nativePath ?? nativeClaudePath();
  const direct = (args: string[]) => {
    const result = spawnSync(native, args, { encoding: "utf8", timeout: 60_000 });
    return { ok: result.status === 0, output: `${result.stdout ?? ""}${result.stderr ?? ""}`.trim() };
  };
  let resolved: "path" | "native" | "none" | undefined;
  const resolve = () => {
    resolved ??= onPath(["--version"]).ok ? "path" : existsSync(native) && direct(["--version"]).ok ? "native" : "none";
    return resolved;
  };
  return {
    available: () => resolve() !== "none",
    run: (args) => (resolve() === "native" ? direct(args) : onPath(args)),
    outsidePath: () => (resolve() === "native" ? native : undefined),
  };
}

/** Replaces any earlier user-scope registration, so a second run (or a newer version) leaves exactly one. */
export function registerWithClaude(claude: ClaudeCli, registration: McpRegistration) {
  if (!claude.available()) return { registered: false as const, reason: "missing" as const };
  claude.run(["mcp", "remove", "--scope", "user", MCP_SERVER_NAME]);
  const added = claude.run(registration.args);
  return added.ok ? { registered: true as const } : { registered: false as const, reason: "failed" as const, output: added.output };
}

// ---------------------------------------------------------------------------------------------
// init

export type InitOptions = {
  envFile: string;
  /** Whether SETAREH_AGENT_ENV_FILE chose the file; if so, the registration has to carry it. */
  customEnvFile: boolean;
  key?: string;
  skipUsdc?: boolean;
  /** Prepare a wallet for the main network (real USDC). An agent.env already on it is kept there without the flag. */
  mainnet?: boolean;
  registerClaude?: boolean;
  interactive: boolean;
};

export type InitDeps = {
  ledger: TestnetLedger;
  /** Used instead of `ledger` when the wallet is on the main network. */
  mainnetLedger?: TestnetLedger;
  claude: ClaudeCli;
  fetchImpl?: typeof fetch;
  horizonUrl?: string;
  out: (line: string) => void;
  ask: (question: string) => Promise<string>;
  /** Like `ask`, but what the person types or pastes is not echoed. Falls back to `ask`. */
  askSecret?: (question: string) => Promise<string>;
  /** Resolves when the person presses Enter; `cancel` stops listening. */
  waitForEnter: () => { pressed: Promise<void>; cancel: () => void };
  /**
   * Copies the agent to ~/.setareh/agent, writes the `setareh-agent` command and puts it on the
   * PATH (agent-install.ts). Receives the env file to bake in when SETAREH_AGENT_ENV_FILE chose it.
   * Absent in tests and in a clone: Claude Code then gets the default registration.
   */
  place?: (envFile: string | undefined) => Placement;
  sleep: (ms: number) => Promise<void>;
  /** How long init waits for faucet USDC before moving on. */
  faucetWaitMs?: number;
};

export type InitResult = { report: SetupReport; publicKey: string; registered: boolean };

async function askForKey(options: InitOptions, deps: InitDeps, existing?: string) {
  if (options.key !== undefined) return options.key.trim();
  if (existing) return existing;
  if (!options.interactive) return undefined;
  deps.out("");
  deps.out("Pega la clave de agente que te envió el equipo de Setareh (empieza con sak_) y presiona Enter.");
  deps.out("No vas a ver nada mientras la pegas: la clave no se muestra en pantalla.");
  const typed = (await (deps.askSecret ?? deps.ask)("Clave de agente: ")).trim();
  if (typed) deps.out(`  Clave recibida (${typed.length} caracteres, no se muestra).`);
  return typed || undefined;
}

/** Confirms the key with the service through the same check `check` runs; nothing else is sent. */
async function confirmAgentKey(env: AgentEnv, deps: InitDeps) {
  const report = await checkSetup(env, { fetchImpl: deps.fetchImpl, horizonUrl: deps.horizonUrl });
  const api = report.checks.find((check) => check.name === "api");
  const key = report.checks.find((check) => check.name === "SETAREH_AGENT_KEY");
  if (api && !api.ok) return { ok: false, detail: api.detail };
  return key ? { ok: key.ok, detail: key.detail } : { ok: true, detail: "El servicio no exige clave de agente" };
}

async function waitForFaucetUsdc(publicKey: string, options: InitOptions, deps: InitDeps) {
  deps.out("");
  deps.out("No pude conseguir USDC de prueba automáticamente. Pídelo a mano en el faucet de Circle:");
  deps.out(`  1. Abre ${CIRCLE_FAUCET_URL}`);
  deps.out("  2. Elige la red Stellar Testnet.");
  deps.out("  3. Pega esta dirección y pide los USDC:");
  deps.out("");
  deps.out(`     ${publicKey}`);
  deps.out("");
  if (!options.interactive || options.skipUsdc) {
    deps.out(`Cuando lleguen, comprueba con: ${npxCommand("check")}`);
    return;
  }
  deps.out("Espero a que lleguen (reviso cada 10 segundos). Presiona Enter para saltar este paso y seguir.");
  const enter = deps.waitForEnter();
  let skipped = false;
  void enter.pressed.then(() => { skipped = true; });
  const deadline = Date.now() + (deps.faucetWaitMs ?? 10 * 60_000);
  try {
    while (!skipped && Date.now() < deadline) {
      const balances = await deps.ledger.balances(publicKey).catch(() => undefined);
      if ((balances?.usdc ?? 0) > 0) {
        deps.out(`Llegaron ${balances!.usdc} USDC de prueba.`);
        return;
      }
      await Promise.race([deps.sleep(10_000), enter.pressed]);
    }
    deps.out(skipped ? "Paso saltado." : "Se acabó el tiempo de espera.");
    deps.out(`Cuando lleguen los USDC, comprueba con: ${npxCommand("check")}`);
  } finally {
    enter.cancel();
  }
}

/** Waits until `ready` holds, the person presses Enter or time runs out. Never waits without a terminal. */
async function waitForFunds(publicKey: string, ready: (balances: AccountBalances) => boolean, ledger: TestnetLedger, options: InitOptions, deps: InitDeps) {
  if (!options.interactive) return undefined;
  deps.out("Espero a que lleguen (reviso cada 10 segundos). Presiona Enter para seguir sin esperar.");
  const enter = deps.waitForEnter();
  let skipped = false;
  void enter.pressed.then(() => { skipped = true; });
  const deadline = Date.now() + (deps.faucetWaitMs ?? 30 * 60_000);
  try {
    while (!skipped && Date.now() < deadline) {
      const balances = await ledger.balances(publicKey).catch(() => undefined);
      if (balances && ready(balances)) return balances;
      await Promise.race([deps.sleep(10_000), enter.pressed]);
    }
    return undefined;
  } finally {
    enter.cancel();
  }
}

/**
 * Main network: nothing is given away or traded here. The person sends the public address to
 * Setareh, which sends XLM first and USDC once the trustline exists.
 */
async function prepareMainnetWallet(keypair: Keypair, options: InitOptions, deps: InitDeps) {
  const { out } = deps;
  const ledger = deps.mainnetLedger ?? horizonLedger({ network: PUBNET });
  const publicKey = keypair.publicKey();
  const later = "Cuando lleguen, corre init otra vez: sigue donde quedó, con la misma wallet.";
  let balances = await ledger.balances(publicKey);
  if (balances?.usdc === undefined && (balances?.xlm ?? 0) < MAINNET_MIN_XLM) {
    out("Envía esta dirección pública a Setareh por el canal privado, para recibir los XLM de las comisiones:");
    out("");
    out(`     ${publicKey}`);
    out("");
    balances = await waitForFunds(publicKey, (value) => value.xlm >= MAINNET_MIN_XLM, ledger, options, deps);
    if (!balances) { out(later); return; }
    out(`  Llegaron: la cuenta tiene ${balances.xlm} XLM.`);
  }
  if (balances!.usdc === undefined) {
    out("Habilitando USDC en la wallet (trustline)…");
    await ledger.addUsdcTrustline(keypair);
    balances = { ...balances!, usdc: 0 };
    out("  Listo.");
  }
  if ((balances!.usdc ?? 0) > 0) { out(`  La wallet tiene ${balances!.usdc} USDC reales.`); return; }
  if (options.skipUsdc) { out("Sin USDC todavía (--skip-usdc)."); return; }
  out("Avisa a Setareh que la wallet ya puede recibir USDC.");
  balances = await waitForFunds(publicKey, (value) => (value.usdc ?? 0) > 0, ledger, options, deps);
  out(balances ? `  Llegaron ${balances.usdc} USDC reales.` : later);
}

/** Funds the wallet on testnet: XLM from Friendbot, the USDC trustline, then USDC from the DEX or the faucet. */
async function prepareWallet(keypair: Keypair, options: InitOptions, deps: InitDeps) {
  const publicKey = keypair.publicKey();
  let balances = await deps.ledger.balances(publicKey);
  if (!balances) {
    deps.out("Pidiendo XLM de prueba a Friendbot…");
    await deps.ledger.fund(publicKey);
    balances = (await deps.ledger.balances(publicKey)) ?? { xlm: 0 };
    deps.out(`  Cuenta creada en testnet con ${balances.xlm} XLM de prueba.`);
  } else {
    deps.out(`  La cuenta ya existe en testnet (${balances.xlm} XLM de prueba).`);
  }
  if (balances.usdc === undefined) {
    deps.out("Habilitando USDC de prueba en la wallet (trustline)…");
    await deps.ledger.addUsdcTrustline(keypair);
    balances = { ...balances, usdc: 0 };
    deps.out("  Listo.");
  }
  if ((balances.usdc ?? 0) >= USDC_MINIMUM) {
    deps.out(`  La wallet ya tiene ${balances.usdc} USDC de prueba.`);
    return;
  }
  if (options.skipUsdc) {
    deps.out(`Saltando el USDC de prueba (--skip-usdc). Dirección pública para pedirlo: ${publicKey}`);
    return;
  }
  deps.out(`Cambiando XLM de prueba por ${USDC_TARGET} USDC de prueba en el mercado de testnet…`);
  const bought = await deps.ledger.buyUsdc(keypair, USDC_TARGET).catch(() => undefined);
  if (bought) {
    deps.out(`  Listo: ${USDC_TARGET} USDC de prueba por ${bought.xlmSpent} XLM de prueba.`);
    return;
  }
  await waitForFaucetUsdc(publicKey, options, deps);
}

export async function runInit(options: InitOptions, deps: InitDeps): Promise<InitResult> {
  const { out } = deps;
  const saved = existsSync(options.envFile) ? dotenv.parse(readFileSync(options.envFile, "utf8")) : {};
  const real = options.mainnet === true || agentNetwork({ network: saved.AGENT_NETWORK?.trim() }) === PUBNET;
  out(`Setareh · agente comprador ${agentVersion()} · red ${real ? "principal de Stellar (DINERO REAL)" : "Stellar testnet (sin dinero real)"}`);
  out("");

  // 1. Configuration file and wallet.
  const existing = saved.SETAREH_AGENT_KEY?.trim() || undefined;
  const key = await askForKey(options, deps, existing);
  if (key && !AGENT_KEY_PATTERN.test(key)) throw new Error("Esa clave de agente no tiene el formato correcto: empieza con sak_ y tiene 56 caracteres. Cópiala completa del mensaje que te enviaron y vuelve a correr init.");
  const prepared = prepareEnvFile(options.envFile, key, options.mainnet);
  const env = prepared.env;
  const keypair = Keypair.fromSecret(env.secret!);
  out(prepared.created ? `Configuración creada en ${env.file}` : `Configuración existente en ${env.file}${prepared.changed.length ? ` (completé: ${prepared.changed.join(", ")})` : " (sin cambios)"}`);
  out(prepared.changed.includes("AGENT_STELLAR_PRIVATE_KEY") ? "Wallet nueva generada en este computador. Su clave secreta quedó sólo en ese archivo." : "Uso la wallet que ya estaba en ese archivo.");
  out(`Dirección pública de la wallet: ${keypair.publicKey()}`);
  out("");

  // 2. Agent key, confirmed with the service.
  if (env.agentKey) {
    out("Comprobando la clave de agente con Setareh…");
    const confirmation = await confirmAgentKey(env, deps);
    out(`  ${confirmation.ok ? "Aceptada" : "Problema"}: ${redactSecret(redactSecret(confirmation.detail, env.secret), env.agentKey)}`);
  } else {
    out(`Sin clave de agente todavía. Cuando la tengas, corre de nuevo ${npxCommand("init")} y pégala cuando te la pida.`);
  }
  out("");

  // 3. Funds.
  await (real ? prepareMainnetWallet : prepareWallet)(keypair, options, deps);
  out("");

  // 4. A stable copy, the terminal command and Claude Code.
  const customEnvFile = options.customEnvFile ? env.file : undefined;
  let placement: Placement | undefined;
  if (deps.place) {
    out("Instalando el agente en este computador…");
    placement = deps.place(customEnvFile);
    for (const line of placement.lines) out(line);
  }
  const registration = mcpRegistration({ envFile: customEnvFile, launch: placement?.launch });
  let registered = false;
  if (options.registerClaude === false) {
    out("Registro en Claude Code omitido (--no-claude). Para hacerlo después:");
    out(`  ${registration.display}`);
  } else {
    out("Registrando el agente en Claude Code…");
    const outcome = registerWithClaude(deps.claude, registration);
    registered = outcome.registered;
    if (outcome.registered) {
      placement?.commit();
      out(`  Listo: Claude Code usará ${AGENT_PACKAGE_NAME}@${agentVersion()} desde cualquier carpeta.`);
      const native = deps.claude.outsidePath?.();
      if (native) {
        out(`  Aviso: Claude Code está instalado en ${native}, pero esta terminal no lo encuentra al escribir claude.`);
        out("  Cierra esta terminal y abre una nueva. Si claude sigue sin reconocerse, ábrelo con la ruta completa de arriba.");
      }
    } else {
      out(outcome.reason === "missing" ? "  No encontré Claude Code (el comando claude) en este computador. Instálalo y luego corre:" : `  Claude Code no aceptó el registro (${outcome.output}). Puedes intentarlo a mano:`);
      out(`  ${registration.display}`);
    }
  }
  out("");

  // 5. Same check as `check`.
  out("Comprobación final:");
  const report = await checkSetup(env, { fetchImpl: deps.fetchImpl, horizonUrl: deps.horizonUrl });
  for (const line of formatReport(report, [env.secret, env.agentKey])) out(line);
  return { report, publicKey: keypair.publicKey(), registered };
}

// ---------------------------------------------------------------------------------------------
// check

const LABELS: Record<string, string> = {
  node: "Node.js",
  "agent.env": "Archivo de configuración",
  SETAREH_API_URL: "Dirección del servicio",
  AGENT_MAX_USDC: "Tope de gasto por pago",
  AGENT_STELLAR_PRIVATE_KEY: "Wallet",
  SETAREH_AGENT_KEY: "Clave de agente",
  api: "Servicio Setareh",
  account: "Cuenta en testnet",
  xlm: "XLM de prueba",
  usdc: "USDC de prueba",
  claude: "Registro en Claude Code",
};

const MAINNET_LABELS: Record<string, string> = { ...LABELS, AGENT_NETWORK: "Red", AGENT_STELLAR_RPC_URL: "Conexión a la red", account: "Cuenta en la red principal", xlm: "XLM", usdc: "USDC real" };

/** One line per check, readable by a person who does not know the variable names. Secrets are scrubbed. */
export function formatReport(report: SetupReport, secrets: Array<string | undefined> = []) {
  const scrub = (text: string) => secrets.reduce<string>((value, secret) => redactSecret(value, secret), text);
  const labels = report.checks.some((check) => check.name === "AGENT_STELLAR_RPC_URL") ? MAINNET_LABELS : LABELS;
  const lines = report.checks.map((check) => `  ${check.ok ? "[ok]   " : "[falta]"} ${labels[check.name] ?? check.name}: ${scrub(check.detail)}`);
  lines.push("");
  const failing = report.checks.filter((check) => !check.ok).map((check) => check.name);
  lines.push(report.ok
    ? "Todo listo. Abre Claude Code en una carpeta de trabajo (escribe claude) y pregúntale: «¿Está todo listo?»"
    : failing.length === 1 && failing[0] === "SETAREH_AGENT_KEY"
      ? `Sólo falta la clave de agente: corre de nuevo ${npxCommand("init")} y pégala cuando te la pida.`
      : `Falta algo: revisa las líneas [falta]. Para completar la instalación corre ${npxCommand("init")}`);
  return lines;
}
