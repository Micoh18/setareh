import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, delimiter, join, relative, resolve, isAbsolute } from "node:path";
import { AGENT_COMMAND_NAME, AGENT_PACKAGE_NAME, npxCommand } from "./agent-package.js";

/**
 * Where the buyer agent lives once `init` has run, so that neither Claude Code nor a new terminal
 * depends on where npx happened to unpack it.
 *
 * `npx -y setareh-agent@<v> init` runs the package from npm's cache (`~/.npm/_npx/<hash>/…`, or
 * `%LocalAppData%\npm-cache\_npx\…` on Windows). Registering that path in Claude Code breaks as soon
 * as the cache is cleaned. And `process.execPath` on a Mac with Homebrew is a versioned folder
 * (`/opt/homebrew/Cellar/node/<v>/bin/node`) that `brew upgrade node` deletes. Both fail silently:
 * Claude Code just reports that the server did not connect.
 *
 * So init copies the package (with npm-shrinkwrap its dependencies sit inside it) to
 * `~/.setareh/agent/<version>`, starts it with a Node path that survives upgrades, and writes a
 * `setareh-agent` command into `~/.local/bin`, the same folder Claude Code's native installer uses.
 */

export const LAUNCHER_NAME = AGENT_COMMAND_NAME;
const PATH_MARKER = "# Añadido por setareh-agent";

export function stableRoot(home: string) {
  return join(home, ".setareh", "agent");
}

export function binDirectory(home: string) {
  return join(home, ".local", "bin");
}

function inside(parent: string, child: string) {
  const path = relative(parent, child);
  return path !== "" && !path.startsWith("..") && !isAbsolute(path);
}

function samePath(a: string, b: string, platform: NodeJS.Platform) {
  const normalize = (value: string) => {
    const trimmed = resolve(value).replace(/[\\/]+$/, "");
    return platform === "win32" || platform === "darwin" ? trimmed.toLowerCase() : trimmed;
  };
  return normalize(a) === normalize(b);
}

function realpath(path: string) {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

/** Folders whose `node` is a link a package manager keeps pointing at the current version. */
const STABLE_BIN_DIRECTORIES = ["/opt/homebrew/bin", "/usr/local/bin", "/home/linuxbrew/.linuxbrew/bin", "/usr/bin", "/bin"];

/**
 * The Node binary Claude Code should start. On macOS and Linux the running binary is often a
 * versioned path behind a symlink (Homebrew's Cellar, a distribution's alternatives). A `node` in a
 * well-known bin folder on the PATH that resolves to the same file is the stable name for it: after
 * an upgrade the symlink moves to the new version instead of pointing nowhere. Only those folders
 * count: fnm puts a per-terminal symlink on the PATH (`fnm_multishells/<pid>/bin`) that resolves to
 * the same file and stops existing with the session. With a version manager (nvm, fnm, volta, asdf)
 * the running binary is kept; removing that Node version is what `check` then reports.
 * On Windows the installer's path (`C:\Program Files\nodejs\node.exe`) is already stable.
 */
export function stableNodePath(execPath: string, pathEnv: string | undefined, platform: NodeJS.Platform = process.platform) {
  if (platform === "win32" || !pathEnv) return execPath;
  const target = realpath(execPath);
  if (!target) return execPath;
  for (const directory of pathEnv.split(delimiter)) {
    if (!STABLE_BIN_DIRECTORIES.includes(directory.replace(/\/+$/, ""))) continue;
    const candidate = join(directory, "node");
    if (candidate === execPath) return execPath;
    if (realpath(candidate) === target) return candidate;
  }
  return execPath;
}

export type InstallResult =
  | { ok: true; script: string; directory: string; copied: boolean }
  | { ok: false; reason: string };

type Runner = (node: string, args: string[]) => { status: number | null; stdout: string };

const runNode: Runner = (node, args) => {
  const result = spawnSync(node, args, { encoding: "utf8", timeout: 60_000 });
  return { status: result.status, stdout: result.stdout ?? "" };
};

/**
 * What to copy so the copy runs on its own. npm may nest the dependencies inside the package
 * (npx with npm-shrinkwrap does) or hoist them next to it (installing a tarball into a project). When
 * the package sits in an install of its own, like npx's `_npx/<hash>/` whose package.json depends
 * only on setareh-agent, that whole folder is copied; otherwise only the package.
 */
export function copySource(packageRoot: string) {
  // A scoped package sits one level deeper: node_modules/@scope/name.
  const parent = resolve(packageRoot, AGENT_PACKAGE_NAME.includes("/") ? "../.." : "..");
  if (basename(parent) === "node_modules") {
    const installRoot = resolve(parent, "..");
    try {
      const manifest = JSON.parse(readFileSync(join(installRoot, "package.json"), "utf8")) as { dependencies?: Record<string, string> };
      const dependencies = Object.keys(manifest.dependencies ?? {});
      if (dependencies.length === 1 && dependencies[0] === AGENT_PACKAGE_NAME) return { source: installRoot, script: join("node_modules", AGENT_PACKAGE_NAME, "dist", "agent-cli.js") };
    } catch {
      // No manifest there: a shared node_modules, such as a global install.
    }
  }
  return { source: packageRoot, script: join("dist", "agent-cli.js") };
}

const SCRIPT_LAYOUTS = [join("node_modules", AGENT_PACKAGE_NAME, "dist", "agent-cli.js"), join("dist", "agent-cli.js")];

/**
 * Copies the running package to `~/.setareh/agent/<version>` unless it already runs from there or
 * a working copy of that version is in place. The copy is made under a temporary name and renamed
 * only after `--version` answers from it, so an interrupted or incomplete copy is never registered.
 */
export function installStableCopy(options: { packageRoot: string; version: string; home: string; node: string; run?: Runner }): InstallResult {
  const run = options.run ?? runNode;
  const root = stableRoot(options.home);
  const target = join(root, options.version);
  const answers = (script: string) => {
    if (!existsSync(script)) return false;
    const result = run(options.node, [script, "--version"]);
    return result.status === 0 && result.stdout.trim() === options.version;
  };

  if (inside(root, options.packageRoot)) {
    return { ok: true, script: join(options.packageRoot, "dist", "agent-cli.js"), directory: options.packageRoot, copied: false };
  }
  const existing = SCRIPT_LAYOUTS.map((layout) => join(target, layout)).find(answers);
  if (existing) return { ok: true, script: existing, directory: target, copied: false };

  const { source, script } = copySource(options.packageRoot);
  const staging = `${target}.tmp-${process.pid}`;
  try {
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(root, { recursive: true });
    // verbatimSymlinks keeps node_modules/.bin links relative to the copy, not to npm's cache.
    cpSync(source, staging, { recursive: true, verbatimSymlinks: true });
    if (!answers(join(staging, script))) throw new Error("la copia no arrancó");
    rmSync(target, { recursive: true, force: true });
    renameSync(staging, target);
    return { ok: true, script: join(target, script), directory: target, copied: true };
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Removes the other versions under ~/.setareh/agent. Called only once Claude Code points at the
 * new one: if registering failed, the old registration still has its files. A version still in use
 * (an open Claude Code session on Windows) may refuse; the next init removes it.
 */
export function removeOtherVersions(home: string, keep: string) {
  const root = stableRoot(home);
  const removed: string[] = [];
  if (!existsSync(root)) return removed;
  for (const entry of readdirSync(root)) {
    if (entry === keep) continue;
    try {
      rmSync(join(root, entry), { recursive: true, force: true });
      removed.push(entry);
    } catch {
      // Left for the next init.
    }
  }
  return removed;
}

// ---------------------------------------------------------------------------------------------
// The `setareh-agent` command

function shellQuote(value: string) {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** The launcher's text: a POSIX shell script, or a .cmd file on Windows. */
export function launcherScript(options: { node: string; script: string; envFile?: string; platform: NodeJS.Platform }) {
  if (options.platform === "win32") {
    return [
      "@echo off",
      "setlocal",
      ...(options.envFile ? [`set "SETAREH_AGENT_ENV_FILE=${options.envFile}"`] : []),
      `"${options.node}" "${options.script}" %*`,
      "",
    ].join("\r\n");
  }
  return [
    "#!/bin/sh",
    "# Creado por setareh-agent init: arranca el agente comprador instalado en ~/.setareh/agent.",
    ...(options.envFile ? [`SETAREH_AGENT_ENV_FILE=${shellQuote(options.envFile)}`, "export SETAREH_AGENT_ENV_FILE"] : []),
    `exec ${shellQuote(options.node)} ${shellQuote(options.script)} "$@"`,
    "",
  ].join("\n");
}

export function writeLauncher(options: { home: string; node: string; script: string; envFile?: string; platform: NodeJS.Platform }) {
  const directory = binDirectory(options.home);
  const file = join(directory, options.platform === "win32" ? `${LAUNCHER_NAME}.cmd` : LAUNCHER_NAME);
  mkdirSync(directory, { recursive: true });
  writeFileSync(file, launcherScript(options));
  if (options.platform !== "win32") chmodSync(file, 0o755);
  return file;
}

export function onPath(directory: string, pathEnv: string | undefined, platform: NodeJS.Platform) {
  return (pathEnv ?? "").split(platform === "win32" ? ";" : ":").some((entry) => entry && samePath(entry, directory, platform));
}

/**
 * The startup file a new terminal reads for the person's shell. zsh reads ~/.zshrc (or $ZDOTDIR).
 * bash reads ~/.bashrc on Linux; on macOS terminals open login shells, where bash reads only the
 * first of ~/.bash_profile, ~/.bash_login and ~/.profile. The one that exists is used: creating
 * ~/.bash_profile next to an existing ~/.profile would make bash stop reading the person's file.
 * fish and others get the line to add by hand.
 */
export function shellProfile(options: { shell?: string; home: string; platform: NodeJS.Platform; zdotdir?: string; exists?: (path: string) => boolean }) {
  const exists = options.exists ?? existsSync;
  const name = basename(options.shell ?? "");
  if (name === "zsh") return join(options.zdotdir || options.home, ".zshrc");
  if (name === "bash" && options.platform === "darwin") {
    const login = [".bash_profile", ".bash_login", ".profile"].map((file) => join(options.home, file));
    return login.find(exists) ?? login[0];
  }
  if (name === "bash") return join(options.home, ".bashrc");
  if (name === "sh" || name === "dash" || name === "ksh") return join(options.home, ".profile");
  return undefined;
}

export type PathOutcome =
  | { status: "present" }
  | { status: "added"; where: string }
  | { status: "manual"; instruction: string };

const POSIX_LINE = 'export PATH="$PATH:$HOME/.local/bin"';

/**
 * Appends ~/.local/bin to the PATH in the shell's startup file, once. Earlier entries keep priority.
 * A file that cannot be written (dotfiles managed by another tool) ends in the line to add by hand.
 */
export function addToPosixPath(options: { home: string; platform: NodeJS.Platform; shell?: string; zdotdir?: string }): PathOutcome {
  const profile = shellProfile(options);
  if (!profile) return { status: "manual", instruction: `Agrega ~/.local/bin a tu PATH (en bash o zsh: ${POSIX_LINE}).` };
  const current = existsSync(profile) ? readFileSync(profile, "utf8") : "";
  // Already there, by an earlier init or by Claude Code's installer: this terminal just predates it.
  if (current.includes(PATH_MARKER) || /^[^#\n]*\bPATH\b[^#\n]*\.local\/bin/m.test(current)) return { status: "added", where: profile };
  const separator = current === "" || current.endsWith("\n") ? "" : "\n";
  try {
    appendFileSync(profile, `${separator}\n${PATH_MARKER}: comandos de ~/.local/bin (setareh-agent, claude)\n${POSIX_LINE}\n`);
  } catch {
    return { status: "manual", instruction: `No pude escribir en ${profile}. Para usar el comando desde cualquier carpeta, agrega esta línea a ese archivo: ${POSIX_LINE}` };
  }
  return { status: "added", where: profile };
}

/**
 * Adds %USERPROFILE%\.local\bin to the user's PATH in the registry. The value is read unexpanded and
 * written back as REG_EXPAND_SZ, so entries such as %USERPROFILE%\… keep working. Setting a throwaway
 * user variable afterwards makes Windows tell Explorer, so terminals opened from then on see it.
 * The directory travels in an environment variable, not inside the script, to avoid any quoting.
 */
export const WINDOWS_PATH_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$dir = $env:SETAREH_BIN_DIR.TrimEnd('\\')",
  "$key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')",
  "$raw = [string]$key.GetValue('Path', '', 'DoNotExpandEnvironmentNames')",
  "$parts = @($raw -split ';' | Where-Object { $_ -ne '' })",
  "if ($parts | Where-Object { [Environment]::ExpandEnvironmentVariables($_).TrimEnd('\\') -ieq $dir }) { 'present'; exit 0 }",
  "$key.SetValue('Path', (($parts + $dir) -join ';'), [Microsoft.Win32.RegistryValueKind]::ExpandString)",
  "[Environment]::SetEnvironmentVariable('SETAREH_PATH_REFRESH', '1', 'User')",
  "[Environment]::SetEnvironmentVariable('SETAREH_PATH_REFRESH', $null, 'User')",
  "'added'",
].join("; ");

export function addToWindowsPath(options: { directory: string; systemRoot?: string; run?: (command: string, args: string[], env: NodeJS.ProcessEnv) => { status: number | null; stdout: string } }): PathOutcome {
  const manual: PathOutcome = { status: "manual", instruction: `Agrega ${options.directory} a la variable Path de tu usuario (Configuración › Variables de entorno).` };
  // By absolute path: this step exists because the PATH cannot be trusted.
  const powershell = join(options.systemRoot ?? process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const run = options.run ?? ((command, args, env) => {
    const result = spawnSync(command, args, { encoding: "utf8", env, timeout: 60_000 });
    return { status: result.status, stdout: result.stdout ?? "" };
  });
  const result = run(powershell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", WINDOWS_PATH_SCRIPT], { ...process.env, SETAREH_BIN_DIR: options.directory });
  const answer = result.stdout.trim().split(/\r?\n/).at(-1);
  if (result.status !== 0 || (answer !== "added" && answer !== "present")) return manual;
  return answer === "present" ? { status: "present" } : { status: "added", where: "la variable Path de tu usuario" };
}

// ---------------------------------------------------------------------------------------------
// What Claude Code has registered

export type RegistrationStatus =
  | { status: "missing" }
  | { status: "ok"; command: string; args: string[] }
  | { status: "broken"; command: string; args: string[]; missing: string[] };

/**
 * Reads the user-scope `setareh` server from Claude Code's ~/.claude.json and checks that every
 * absolute path it starts still exists. An npx registration has no paths to check.
 */
export function registrationStatus(options: { home: string; configDir?: string; name: string; exists?: (path: string) => boolean }): RegistrationStatus | undefined {
  const exists = options.exists ?? existsSync;
  const files = [options.configDir && join(options.configDir, ".claude.json"), join(options.home, ".claude.json")].filter((file): file is string => Boolean(file));
  let config: { mcpServers?: Record<string, { command?: string; args?: string[] }> } | undefined;
  for (const file of files) {
    try {
      config = JSON.parse(readFileSync(file, "utf8"));
      break;
    } catch {
      // Not there or not readable: try the next place.
    }
  }
  if (!config) return undefined;
  const server = config.mcpServers?.[options.name];
  if (!server?.command) return { status: "missing" };
  const args = server.args ?? [];
  const missing = [server.command, ...args].filter((value) => (isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value)) && !exists(value));
  return missing.length > 0 ? { status: "broken", command: server.command, args, missing } : { status: "ok", command: server.command, args };
}

// ---------------------------------------------------------------------------------------------
// The whole step, as init runs it

export type Placement = {
  /** How Claude Code should start the server; undefined keeps the default (npx in a clone). */
  launch?: { node: string; script: string };
  lines: string[];
  /** Run once Claude Code points at this copy: removes the versions nothing uses any more. */
  commit(): void;
};

export type PlacementOptions = {
  packageRoot: string | undefined;
  version: string;
  home: string;
  platform: NodeJS.Platform;
  execPath: string;
  pathEnv: string | undefined;
  shell?: string;
  zdotdir?: string;
  envFile?: string;
  /** false: write the command but leave the PATH alone (`--no-path`). */
  updatePath: boolean;
  run?: Runner;
  windowsPath?: (directory: string) => PathOutcome;
};

function tilde(path: string, home: string) {
  return inside(home, path) ? `~/${relative(home, path).replaceAll("\\", "/")}` : path;
}

export function placeAgent(options: PlacementOptions): Placement {
  const lines: string[] = [];
  const nothing = () => undefined;
  if (!options.packageRoot) return { lines, commit: nothing };

  const node = stableNodePath(options.execPath, options.pathEnv, options.platform);
  const installed = installStableCopy({ packageRoot: options.packageRoot, version: options.version, home: options.home, node, run: options.run });
  let script: string;
  if (installed.ok) {
    script = installed.script;
    lines.push(installed.copied
      ? `  Agente copiado a ${tilde(installed.directory, options.home)}: Claude Code ya no depende de la caché de npx.`
      : `  El agente ya está instalado en ${tilde(installed.directory, options.home)}.`);
  } else {
    script = join(options.packageRoot, "dist", "agent-cli.js");
    lines.push(`  Aviso: no pude copiar el agente a ${tilde(stableRoot(options.home), options.home)} (${installed.reason}).`);
    lines.push("  Claude Code lo arrancará desde la caché de npm. Si un día no conecta, vuelve a correr init.");
  }

  const binDir = binDirectory(options.home);
  try {
    const file = writeLauncher({ home: options.home, node, script, envFile: options.envFile, platform: options.platform });
    lines.push(`  Comando ${LAUNCHER_NAME} creado en ${tilde(file, options.home)}.`);
    const path: PathOutcome = onPath(binDir, options.pathEnv, options.platform)
      ? { status: "present" }
      : !options.updatePath
        ? { status: "manual", instruction: `Para usarlo desde cualquier carpeta, agrega ${binDir} a tu PATH.` }
        : options.platform === "win32"
          ? (options.windowsPath ?? ((directory) => addToWindowsPath({ directory })))(binDir)
          : addToPosixPath({ home: options.home, platform: options.platform, shell: options.shell, zdotdir: options.zdotdir });
    if (path.status === "present") lines.push(`  En cualquier terminal puedes escribir: ${LAUNCHER_NAME} check`);
    else if (path.status === "added") {
      lines.push(`  ${tilde(binDir, options.home)} queda en el PATH por ${tilde(path.where, options.home)}.`);
      lines.push(`  En una terminal nueva puedes escribir: ${LAUNCHER_NAME} check`);
    } else lines.push(`  ${path.instruction}`);
  } catch (error) {
    lines.push(`  Aviso: no pude crear el comando ${LAUNCHER_NAME} (${error instanceof Error ? error.message : String(error)}). Sigue funcionando con npx.`);
  }

  return {
    launch: { node, script },
    lines,
    commit: () => { if (installed.ok) removeOtherVersions(options.home, options.version); },
  };
}

/** The `check` line for the registration: [falta] when Claude Code would start something that is gone. */
export function registrationCheck(status: RegistrationStatus) {
  const fix = `Corre de nuevo ${npxCommand("init")}`;
  if (status.status === "missing") return { name: "claude", ok: false, detail: `Claude Code no tiene registrado el agente. ${fix}` };
  if (status.status === "broken") return { name: "claude", ok: false, detail: `Claude Code arranca el agente desde ${status.missing.join(" y ")}, que ya no existe. ${fix}` };
  return { name: "claude", ok: true, detail: `${[status.command, ...status.args].join(" ")}` };
}
