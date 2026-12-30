import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Identity of the published buyer agent (`packages/agent`). This module imports nothing beyond
 * Node built-ins: the CLI entry point reads MIN_NODE_MAJOR from here before it loads the Stellar
 * SDK, so an old Node gets a clear message instead of a syntax or import error.
 */

export const AGENT_PACKAGE_NAME = "@micoh18/setareh-agent";
/** The command the package installs. It stays unscoped whatever npm account publishes the package. */
export const AGENT_COMMAND_NAME = "setareh-agent";
export const MIN_NODE_MAJOR = 22;

type PackageJson = { name?: string; version?: string };

const here = dirname(fileURLToPath(import.meta.url));

function readPackage(path: string): PackageJson | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as PackageJson;
  } catch {
    return undefined;
  }
}

/**
 * Where the package manifest sits relative to this file: next to `dist/` once published, or under
 * `packages/agent/` when running from `backend/src` (tsx) or `backend/dist` in a clone of the repo.
 */
const CANDIDATES = [resolve(here, "../package.json"), resolve(here, "../../packages/agent/package.json")];

let cached: { version: string; published: boolean } | undefined;

function identity() {
  if (cached) return cached;
  const published = readPackage(CANDIDATES[0]!)?.name === AGENT_PACKAGE_NAME;
  const manifest = CANDIDATES.map(readPackage).find((candidate) => candidate?.name === AGENT_PACKAGE_NAME);
  cached = { version: manifest?.version ?? "0.0.0", published };
  return cached;
}

/** The version every user-facing string pins to: the MCP server, the Claude Code registration, `init`'s output. */
export function agentVersion() {
  return identity().version;
}

/** True when running from the installed npm package rather than from a clone of the repository. */
export function runningFromPackage() {
  return identity().published;
}

/**
 * Absolute path of the installed CLI (`dist/agent-cli.js`) when running from the npm package, so
 * Claude Code can start the server with `node <path>` instead of looking up `npx` on the PATH.
 * Undefined in a clone of the repository, where the source is TypeScript.
 */
export function agentEntryPoint() {
  return runningFromPackage() ? resolve(here, "agent-cli.js") : undefined;
}

/** The installed package's folder (the one holding package.json, dist/ and node_modules/), or undefined in a clone. */
export function agentPackageRoot() {
  return runningFromPackage() ? resolve(here, "..") : undefined;
}

/**
 * The command a person types, pinned to this exact version. On Windows it says `npx.cmd`: in
 * PowerShell a bare `npx` runs npx.ps1, which the default script policy blocks. The name goes in
 * quotes there because PowerShell gives a leading @ its own meaning.
 */
export function npxCommand(subcommand: string, platform: NodeJS.Platform = process.platform) {
  const spec = `${AGENT_PACKAGE_NAME}@${agentVersion()}`;
  return platform === "win32" ? `npx.cmd -y "${spec}" ${subcommand}` : `npx -y ${spec} ${subcommand}`;
}
