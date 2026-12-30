import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { homedir } from "node:os";
import { placeAgent, registrationCheck, registrationStatus } from "./agent-install.js";
import { AGENT_COMMAND_NAME, AGENT_PACKAGE_NAME, agentPackageRoot, agentVersion, npxCommand } from "./agent-package.js";
import { startAgentMcp } from "./agent-mcp.js";
import { horizonLedger, MCP_SERVER_NAME, runInit, systemClaude, formatReport } from "./agent-setup.js";
import { checkSetup, loadAgentEnv, redactSecret } from "./agent-wallet.js";

/** The three subcommands of `setareh-agent`: init, check and mcp. Returns the process exit code. */

const USAGE = () => `${AGENT_PACKAGE_NAME} ${agentVersion()} · agente comprador de Setareh (Stellar testnet, o la red principal con --mainnet)

Uso:
  ${npxCommand("init")} [--mainnet] [--key sak_…] [--skip-usdc] [--no-claude] [--no-path]
      Crea la wallet de prueba y ~/.setareh/agent.env, guarda la clave de agente,
      consigue XLM y USDC de prueba, instala el agente en ~/.setareh/agent, crea el
      comando ${AGENT_COMMAND_NAME} en ~/.local/bin y lo registra en Claude Code.
      --mainnet prepara una wallet de la red principal, con DINERO REAL: no consigue
      fondos, espera a que se los envíen y no paga más de 5 USDC por compra.
      --no-path no toca el PATH: crea el comando pero no agrega ~/.local/bin.
  ${npxCommand("check")} [--json]
      Revisa que todo esté listo. No firma ni paga nada.
  ${npxCommand("mcp")}
      Servidor MCP por stdio; lo arranca Claude Code, no una persona.

SETAREH_AGENT_ENV_FILE elige otro archivo de configuración.`;

function flag(args: string[], name: string) {
  return args.includes(name);
}

function option(args: string[], name: string) {
  const inline = args.find((arg) => arg.startsWith(`${name}=`));
  if (inline) return inline.slice(name.length + 1);
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

/** One readline for the whole run: questions and "press Enter to skip" share stdin. */
export function terminal(input: NodeJS.ReadableStream = process.stdin, screen: NodeJS.WritableStream = process.stdout, isTerminal = Boolean(process.stdin.isTTY)) {
  // readline echoes what is typed through its output stream; while a secret is being pasted that
  // stream drops everything, so an agent key never shows on a shared screen or a recording.
  let muted = false;
  const output = new Writable({ write(chunk, encoding, done) { if (!muted) screen.write(chunk, encoding); done(); } });
  const rl = createInterface({ input, output, terminal: isTerminal });
  const lines: Array<(line: string) => void> = [];
  rl.on("line", (line) => lines.shift()?.(line));
  return {
    ask: (question: string) => new Promise<string>((resolve) => { screen.write(question); lines.push(resolve); }),
    askSecret: (question: string) => new Promise<string>((resolve) => {
      screen.write(question);
      muted = true;
      lines.push((line) => { muted = false; screen.write("\n"); resolve(line); });
    }),
    waitForEnter: () => {
      let listener: ((line: string) => void) | undefined;
      const pressed = new Promise<void>((resolve) => { listener = () => resolve(); lines.push(listener); });
      return { pressed, cancel: () => { const index = lines.indexOf(listener!); if (index >= 0) lines.splice(index, 1); } };
    },
    close: () => rl.close(),
  };
}

async function init(args: string[]) {
  const env = loadAgentEnv();
  const interactive = Boolean(process.stdin.isTTY);
  const io = interactive ? terminal() : undefined;
  try {
    const { report } = await runInit({
      envFile: env.file,
      customEnvFile: Boolean(process.env.SETAREH_AGENT_ENV_FILE),
      key: option(args, "--key"),
      skipUsdc: flag(args, "--skip-usdc"),
      mainnet: flag(args, "--mainnet"),
      registerClaude: !flag(args, "--no-claude"),
      interactive,
    }, {
      ledger: horizonLedger(),
      claude: systemClaude(),
      out: (line) => process.stdout.write(`${line}\n`),
      ask: io?.ask ?? (async () => ""),
      askSecret: io?.askSecret,
      waitForEnter: io?.waitForEnter ?? (() => ({ pressed: new Promise<void>(() => undefined), cancel: () => undefined })),
      place: (envFile) => placeAgent({
        packageRoot: agentPackageRoot(),
        version: agentVersion(),
        home: homedir(),
        platform: process.platform,
        execPath: process.execPath,
        pathEnv: process.env.PATH ?? process.env.Path,
        shell: process.env.SHELL,
        zdotdir: process.env.ZDOTDIR,
        envFile,
        updatePath: !flag(args, "--no-path"),
      }),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    });
    // Same exit code as `check`: the last lines already say what is missing and what to run next.
    return report.ok ? 0 : 1;
  } finally {
    io?.close();
  }
}

async function check(args: string[]) {
  const env = loadAgentEnv();
  let report = await checkSetup(env);
  // Only from the installed package: a clone registers through the repository's .mcp.json instead.
  // Without ~/.claude.json there is no Claude Code to check; the other lines already say what to do.
  const registration = agentPackageRoot() ? registrationStatus({ home: homedir(), configDir: process.env.CLAUDE_CONFIG_DIR, name: MCP_SERVER_NAME }) : undefined;
  if (registration) {
    const line = registrationCheck(registration);
    report = { ...report, ok: report.ok && line.ok, checks: [...report.checks, line] };
  }
  if (flag(args, "--json")) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else {
    process.stdout.write(`Setareh · agente comprador ${agentVersion()} · ${env.file}\n\n`);
    for (const line of formatReport(report, [env.secret, env.agentKey])) process.stdout.write(`${line}\n`);
  }
  return report.ok ? 0 : 1;
}

export async function main(args: string[]): Promise<number> {
  const [command, ...rest] = args;
  try {
    switch (command) {
      case "init": return await init(rest);
      case "check": return await check(rest);
      case "mcp": await startAgentMcp(); return 0;
      case "--version": case "-v": process.stdout.write(`${agentVersion()}\n`); return 0;
      case undefined: case "help": case "--help": case "-h": process.stdout.write(`${USAGE()}\n`); return 0;
      default: process.stderr.write(`Comando desconocido: ${command}\n\n${USAGE()}\n`); return 2;
    }
  } catch (error) {
    const env = loadAgentEnv();
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Error: ${redactSecret(redactSecret(message, env.secret), env.agentKey)}\n`);
    return 1;
  }
}
