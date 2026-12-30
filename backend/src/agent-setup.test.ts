import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import test from "node:test";
import { Keypair, Networks } from "@stellar/stellar-sdk";
import { USDC_TESTNET_ADDRESS } from "@x402/stellar";
import dotenv from "dotenv";
import { agentVersion } from "./agent-package.js";
import { formatReport, mcpRegistration, nativeClaudePath, prepareEnvFile, registerWithClaude, runInit, upsertEnvText, USDC_PUBNET, USDC_TESTNET, type ClaudeCli, type InitDeps, type TestnetLedger } from "./agent-setup.js";
import { agentEnvPath, DEFAULT_API_URL } from "./agent-wallet.js";
import { PUBNET, usdcAddressFor } from "./networks.js";

const AGENT_KEY = `sak_0a1b2c3d_${"k".repeat(43)}`;

function tempDir() {
  return mkdtempSync(join(tmpdir(), "setareh-agent-setup-"));
}

/** A ledger in memory: accounts appear when funded and the DEX always has a route unless told otherwise. */
function fakeLedger(options: { dex?: boolean; faucetAfterPolls?: number } = {}) {
  const accounts = new Map<string, { xlm: number; usdc?: number }>();
  const calls: string[] = [];
  let polls = 0;
  const ledger: TestnetLedger = {
    async balances(publicKey) {
      const account = accounts.get(publicKey);
      if (account && options.faucetAfterPolls !== undefined && ++polls > options.faucetAfterPolls) account.usdc = 10;
      return account ? { ...account } : undefined;
    },
    async fund(publicKey) { calls.push("fund"); accounts.set(publicKey, { xlm: 10_000 }); },
    async addUsdcTrustline(keypair) { calls.push("trustline"); accounts.get(keypair.publicKey())!.usdc = 0; },
    async buyUsdc(keypair, amount) {
      calls.push("buy");
      if (options.dex === false) return undefined;
      const account = accounts.get(keypair.publicKey())!;
      account.usdc = Number(amount);
      account.xlm -= 32;
      return { xlmSpent: "31.7605223" };
    },
  };
  return { ledger, calls, accounts };
}

/** A Claude Code double that keeps registrations by name, like the real user scope does. */
function fakeClaude(installed = true) {
  const servers = new Map<string, string[]>();
  const calls: string[][] = [];
  const claude: ClaudeCli = {
    available: () => installed,
    run(args) {
      calls.push(args);
      if (args[1] === "remove") return { ok: servers.delete(args.at(-1)!), output: "" };
      if (args[1] === "add") {
        const name = args[4]!;
        if (servers.has(name)) return { ok: false, output: `MCP server ${name} already exists` };
        servers.set(name, args.slice(args.indexOf("--") + 1));
        return { ok: true, output: "" };
      }
      return { ok: true, output: "" };
    },
  };
  return { claude, servers, calls };
}

/** The Setareh API as init sees it: keys required, and only AGENT_KEY accepted. */
const fakeApi = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.pathname === "/health") return Response.json({ status: "ok", agentAuth: "required" });
  const authorization = new Headers(init?.headers).get("authorization");
  return new Response("{}", { status: authorization === `Bearer ${AGENT_KEY}` ? 404 : 401 });
}) as typeof fetch;

function deps(overrides: Partial<InitDeps> & { ledger: TestnetLedger; claude: ClaudeCli }) {
  const lines: string[] = [];
  const value: InitDeps = {
    fetchImpl: fakeApi,
    // An insecure URL the Horizon client refuses before any request: the final check stays offline.
    horizonUrl: "http://127.0.0.1:9",
    out: (line) => lines.push(line),
    ask: async () => "",
    waitForEnter: () => ({ pressed: new Promise<void>(() => undefined), cancel: () => undefined }),
    sleep: async () => undefined,
    ...overrides,
  };
  return { deps: value, lines };
}

test("upsertEnvText replaces existing keys in place and appends the missing ones", () => {
  const text = "# comment\nSETAREH_API_URL=http://old\r\nAGENT_MAX_USDC=30\n\n";
  assert.equal(upsertEnvText(text, { SETAREH_API_URL: "https://new", SETAREH_AGENT_KEY: "sak" }), "# comment\nSETAREH_API_URL=https://new\nAGENT_MAX_USDC=30\nSETAREH_AGENT_KEY=sak\n");
});

test("prepareEnvFile creates a complete agent.env once and never replaces its wallet", () => {
  const directory = tempDir();
  const file = join(directory, "nested", "agent.env");
  try {
    const first = prepareEnvFile(file, AGENT_KEY);
    assert.equal(first.created, true);
    const values = dotenv.parse(readFileSync(file, "utf8"));
    assert.equal(values.SETAREH_API_URL, DEFAULT_API_URL);
    assert.equal(values.SETAREH_AGENT_KEY, AGENT_KEY);
    assert.equal(values.AGENT_MAX_USDC, "20");
    assert.doesNotThrow(() => Keypair.fromSecret(values.AGENT_STELLAR_PRIVATE_KEY!));
    if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600, "only the owner can read the wallet secret");

    const second = prepareEnvFile(file, undefined);
    assert.equal(second.created, false);
    assert.deepEqual(second.changed, [], "a second run writes nothing");
    assert.equal(second.env.secret, values.AGENT_STELLAR_PRIVATE_KEY);

    const rotatedKey = `sak_ffffffff_${"r".repeat(43)}`;
    const third = prepareEnvFile(file, rotatedKey);
    assert.deepEqual(third.changed, ["SETAREH_AGENT_KEY"], "a new agent key replaces only the key");
    assert.equal(dotenv.parse(readFileSync(file, "utf8")).AGENT_STELLAR_PRIVATE_KEY, values.AGENT_STELLAR_PRIVATE_KEY);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("prepareEnvFile refuses to touch a file whose wallet secret is broken", () => {
  const directory = tempDir();
  const file = join(directory, "agent.env");
  const original = "AGENT_STELLAR_PRIVATE_KEY=SNOTAREALKEY\n";
  try {
    writeFileSync(file, original);
    assert.throws(() => prepareEnvFile(file, AGENT_KEY), /No lo modifico/);
    assert.equal(readFileSync(file, "utf8"), original);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the trustline init creates is to the same USDC x402 pays with", () => {
  assert.equal(USDC_TESTNET.contractId(Networks.TESTNET), USDC_TESTNET_ADDRESS);
});

test("the Claude Code registration is pinned to this version, at user scope, with cmd /c on Windows", () => {
  const posix = mcpRegistration({ platform: "darwin", version: "9.9.9" });
  assert.deepEqual(posix.args, ["mcp", "add", "--scope", "user", "setareh", "--", "npx", "-y", "@micoh18/setareh-agent@9.9.9", "mcp"]);
  const windows = mcpRegistration({ platform: "win32", version: "9.9.9", envFile: "C:\\Mis datos\\agent.env" });
  assert.deepEqual(windows.args.slice(5), ["-e", "SETAREH_AGENT_ENV_FILE=C:\\Mis datos\\agent.env", "--", "cmd", "/c", "npx", "-y", "@micoh18/setareh-agent@9.9.9", "mcp"]);
  assert.match(windows.display, /"SETAREH_AGENT_ENV_FILE=C:\\Mis datos\\agent.env"/, "a path with spaces is shown ready to paste");
  assert.equal(mcpRegistration().args.includes(`@micoh18/setareh-agent@${agentVersion()}`), true, "the default version is the package's own");
});

test("from the installed package Claude Code starts the server with absolute node and script paths, no npx or PATH", () => {
  const launch = { node: "C:\\Program Files\\nodejs\\node.exe", script: "C:\\Users\\Ana Pérez\\AppData\\Local\\npm-cache\\_npx\\abc\\node_modules\\setareh-agent\\dist\\agent-cli.js" };
  const windows = mcpRegistration({ platform: "win32", version: "9.9.9", launch });
  assert.deepEqual(windows.args, ["mcp", "add", "--scope", "user", "setareh", "--", launch.node, launch.script, "mcp"]);
  assert.equal(windows.args.includes("npx") || windows.args.includes("cmd"), false);
  assert.match(windows.display, /"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\Ana Pérez\\/, "paths with spaces are quoted for the shell");
  const withEnv = mcpRegistration({ platform: "darwin", launch: { node: "/usr/local/bin/node", script: "/tmp/agent-cli.js" }, envFile: "/tmp/agent.env" });
  assert.deepEqual(withEnv.args.slice(5), ["-e", "SETAREH_AGENT_ENV_FILE=/tmp/agent.env", "--", "/usr/local/bin/node", "/tmp/agent-cli.js", "mcp"]);
  assert.deepEqual(mcpRegistration({ platform: "linux", version: "1.0.0", launch: null }).args.slice(-4), ["npx", "-y", "@micoh18/setareh-agent@1.0.0", "mcp"], "without a package, the pinned npx form");
});

test("the native Claude Code path is the installer's .local/bin folder", () => {
  assert.equal(nativeClaudePath("win32", "C:\\Users\\ana"), join("C:\\Users\\ana", ".local", "bin", "claude.exe"));
  assert.equal(nativeClaudePath("darwin", "/Users/ana"), join("/Users/ana", ".local", "bin", "claude"));
});

test("registering twice leaves exactly one server, and a missing claude is reported, not thrown", () => {
  const { claude, servers } = fakeClaude();
  const registration = mcpRegistration({ platform: "linux", version: "1.0.0" });
  assert.equal(registerWithClaude(claude, registration).registered, true);
  assert.equal(registerWithClaude(claude, mcpRegistration({ platform: "linux", version: "1.0.1" })).registered, true);
  assert.equal(servers.size, 1);
  assert.deepEqual(servers.get("setareh"), ["npx", "-y", "@micoh18/setareh-agent@1.0.1", "mcp"]);
  assert.deepEqual(registerWithClaude(fakeClaude(false).claude, registration), { registered: false, reason: "missing" });
});

test("init funds the wallet, buys test USDC and registers once; a second run reuses everything", async () => {
  const directory = tempDir();
  const file = join(directory, "agent.env");
  const { ledger, calls, accounts } = fakeLedger();
  const claude = fakeClaude();
  try {
    const first = deps({ ledger, claude: claude.claude });
    const result = await runInit({ envFile: file, customEnvFile: true, key: AGENT_KEY, interactive: false }, first.deps);
    assert.deepEqual(calls, ["fund", "trustline", "buy"]);
    assert.equal(accounts.get(result.publicKey)?.usdc, 20);
    assert.equal(result.registered, true);
    assert.ok(claude.servers.get("setareh")!.includes(`@micoh18/setareh-agent@${agentVersion()}`));
    const secret = dotenv.parse(readFileSync(file, "utf8")).AGENT_STELLAR_PRIVATE_KEY!;
    const output = first.lines.join("\n");
    assert.ok(!output.includes(secret), "the wallet secret is never printed");
    assert.ok(!output.includes(AGENT_KEY), "nor is the agent key");
    assert.match(output, new RegExp(result.publicKey), "the public address is shown");
    assert.match(output, /Aceptada: Clave de agente aceptada/);
    assert.ok(result.report.checks.find((check) => check.name === "SETAREH_AGENT_KEY")?.ok);

    const second = deps({ ledger, claude: claude.claude });
    const again = await runInit({ envFile: file, customEnvFile: true, interactive: false }, second.deps);
    assert.equal(again.publicKey, result.publicKey, "the same wallet");
    assert.deepEqual(calls, ["fund", "trustline", "buy"], "no second funding, trustline or purchase");
    assert.equal(claude.servers.size, 1);
    assert.match(second.lines.join("\n"), /sin cambios/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("init rejects a mistyped agent key before creating anything", async () => {
  const directory = tempDir();
  const file = join(directory, "agent.env");
  const { ledger, calls } = fakeLedger();
  try {
    await assert.rejects(runInit({ envFile: file, customEnvFile: true, key: "sak_mal_copiada", interactive: false }, deps({ ledger, claude: fakeClaude().claude }).deps), /formato correcto/);
    assert.equal(existsSync(file), false);
    assert.deepEqual(calls, []);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("without a DEX route init shows the address for the faucet and waits until the USDC arrives", async () => {
  const directory = tempDir();
  const file = join(directory, "agent.env");
  const { ledger } = fakeLedger({ dex: false, faucetAfterPolls: 3 });
  try {
    const run = deps({ ledger, claude: fakeClaude().claude });
    const result = await runInit({ envFile: file, customEnvFile: true, key: AGENT_KEY, interactive: true }, run.deps);
    const output = run.lines.join("\n");
    assert.match(output, /faucet\.circle\.com/);
    assert.ok(run.lines.includes(`     ${result.publicKey}`), "the address sits alone on its line, ready to copy");
    assert.match(output, /Llegaron 10 USDC de prueba/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("asked to skip, init does not wait for the faucet and says how to check later", async () => {
  const directory = tempDir();
  const file = join(directory, "agent.env");
  const { ledger, calls } = fakeLedger({ dex: false });
  try {
    const run = deps({ ledger, claude: fakeClaude().claude });
    await runInit({ envFile: file, customEnvFile: true, key: AGENT_KEY, interactive: true, skipUsdc: true }, run.deps);
    assert.ok(!calls.includes("buy"));
    assert.match(run.lines.join("\n"), /--skip-usdc/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("init without Claude Code still finishes and prints the exact command for later", async () => {
  const directory = tempDir();
  try {
    const run = deps({ ledger: fakeLedger().ledger, claude: fakeClaude(false).claude });
    const result = await runInit({ envFile: join(directory, "agent.env"), customEnvFile: false, key: AGENT_KEY, interactive: false }, run.deps);
    assert.equal(result.registered, false);
    assert.ok(run.lines.some((line) => line.trim().startsWith("claude mcp add --scope user setareh -- ")));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a clone of the repository keeps reading backend/agent.env", () => {
  const previous = process.env.SETAREH_AGENT_ENV_FILE;
  delete process.env.SETAREH_AGENT_ENV_FILE;
  try {
    assert.ok(agentEnvPath().endsWith(`backend${sep}agent.env`));
  } finally {
    if (previous !== undefined) process.env.SETAREH_AGENT_ENV_FILE = previous;
  }
});

test("check reads as plain lines, hides secrets and names the one next step", () => {
  const secret = Keypair.random().secret();
  const report = { ok: false, agentVersion: "1.2.3", checks: [{ name: "node", ok: true, detail: "Node 24" }, { name: "SETAREH_AGENT_KEY", ok: false, detail: `rechazada ${secret}` }], next: "" };
  const lines = formatReport(report, [secret]);
  assert.equal(lines[0], "  [ok]    Node.js: Node 24");
  assert.equal(lines[1], "  [falta] Clave de agente: rechazada [redacted]");
  assert.match(lines.at(-1)!, /Sólo falta la clave de agente: corre de nuevo npx(\.cmd)? -y "?@micoh18\/setareh-agent@\S+ init/);
});

test("init registers the stable copy it placed, and clears old versions only once Claude Code accepted it", async () => {
  const directory = tempDir();
  const launch = { node: "/opt/homebrew/bin/node", script: "/Users/ana/.setareh/agent/9.9.9/dist/agent-cli.js" };
  try {
    for (const installed of [true, false]) {
      let commits = 0;
      const claude = fakeClaude(installed);
      const run = deps({
        ledger: fakeLedger().ledger,
        claude: claude.claude,
        place: () => ({ launch, lines: ["  Comando setareh-agent creado en ~/.local/bin/setareh-agent."], commit: () => { commits += 1; } }),
      });
      await runInit({ envFile: join(directory, `agent-${installed}.env`), customEnvFile: false, key: AGENT_KEY, interactive: false }, run.deps);
      const output = run.lines.join("\n");
      assert.match(output, /Comando setareh-agent creado/);
      if (installed) {
        assert.deepEqual(claude.servers.get("setareh"), [launch.node, launch.script, "mcp"]);
        assert.equal(commits, 1);
      } else {
        assert.equal(commits, 0, "a failed registration keeps the old copy Claude Code may still use");
        assert.ok(output.includes(`-- ${launch.node} ${launch.script} mcp`), "the command to type later already points at the copy");
      }
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

/** Main network double: funds appear only because someone sends them, one step per poll. */
function fakeMainnet() {
  const calls: string[] = [];
  let account: { xlm: number; usdc?: number } | undefined;
  let polls = 0;
  const ledger: TestnetLedger = {
    async balances() {
      polls += 1;
      if (polls === 3) account = { xlm: 3 };
      if (account?.usdc === 0 && polls > 5) account.usdc = 4.5;
      return account ? { ...account } : undefined;
    },
    async fund() { calls.push("fund"); },
    async addUsdcTrustline() { calls.push("trustline"); account!.usdc = 0; },
    async buyUsdc() { calls.push("buy"); return undefined; },
  };
  return { ledger, calls };
}

test("init --mainnet waits for real funds, adds the trustline and never touches testnet", async () => {
  const directory = tempDir();
  const file = join(directory, "agent.env");
  const testnet = fakeLedger();
  const mainnet = fakeMainnet();
  const run = deps({ ledger: testnet.ledger, mainnetLedger: mainnet.ledger, claude: fakeClaude().claude });
  try {
    const result = await runInit({ envFile: file, customEnvFile: true, key: AGENT_KEY, interactive: true, mainnet: true }, run.deps);
    assert.deepEqual(mainnet.calls, ["trustline"], "no faucet and no trade with real money");
    assert.deepEqual(testnet.calls, []);
    const env = dotenv.parse(readFileSync(file, "utf8"));
    assert.equal(env.AGENT_NETWORK, PUBNET);
    assert.equal(env.AGENT_MAX_USDC, "5");
    assert.ok(env.AGENT_STELLAR_RPC_URL);
    const output = run.lines.join("\n");
    assert.match(output, /DINERO REAL/);
    assert.match(output, /Llegaron 4\.5 USDC reales/);
    assert.doesNotMatch(output, /de prueba/);
    assert.ok(!output.includes(env.AGENT_STELLAR_PRIVATE_KEY!));

    // A later plain `init` stays on the main network and on the same wallet.
    const again = await runInit({ envFile: file, customEnvFile: true, interactive: false }, deps({ ledger: testnet.ledger, mainnetLedger: mainnet.ledger, claude: fakeClaude().claude }).deps);
    assert.equal(again.publicKey, result.publicKey);
    assert.deepEqual(testnet.calls, []);
    assert.deepEqual(mainnet.calls, ["trustline"]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("init --mainnet refuses to turn a testnet wallet into a real one, and without a terminal it does not wait", async () => {
  const directory = tempDir();
  const file = join(directory, "agent.env");
  try {
    prepareEnvFile(file, AGENT_KEY);
    const before = readFileSync(file, "utf8");
    assert.throws(() => prepareEnvFile(file, undefined, true), /es de prueba/);
    assert.equal(readFileSync(file, "utf8"), before);
    const mainnet = fakeMainnet();
    const run = deps({ ledger: fakeLedger().ledger, mainnetLedger: mainnet.ledger, claude: fakeClaude().claude });
    const result = await runInit({ envFile: join(directory, "real.env"), customEnvFile: true, key: AGENT_KEY, interactive: false, mainnet: true }, run.deps);
    assert.match(run.lines.join("\n"), new RegExp(result.publicKey));
    assert.deepEqual(mainnet.calls, []);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the main network trustline is to the same USDC x402 pays with there", () => {
  assert.equal(USDC_PUBNET.contractId(Networks.PUBLIC), usdcAddressFor(PUBNET));
});

test("with real money init lowers a limit above 5 USDC and keeps a lower one", () => {
  const directory = tempDir();
  try {
    for (const [index, [before, after]] of [["20", "5"], ["100", "5"], ["2", "2"]].entries()) {
      const file = join(directory, `real-${index}.env`);
      writeFileSync(file, `AGENT_MAX_USDC=${before}\n`);
      assert.equal(prepareEnvFile(file, undefined, true).env.maxUsdc, after);
      writeFileSync(file, readFileSync(file, "utf8").replace(/AGENT_MAX_USDC=.*/, `AGENT_MAX_USDC=${before}`));
      assert.equal(prepareEnvFile(file, undefined).env.maxUsdc, after, "a plain init on a real-money file does the same");
    }
    const testnet = join(directory, "testnet.env");
    writeFileSync(testnet, "AGENT_MAX_USDC=30\n");
    assert.equal(prepareEnvFile(testnet, undefined).env.maxUsdc, "30");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
