#!/usr/bin/env node
import { MIN_NODE_MAJOR } from "./agent-package.js";

/**
 * Entry point of the published `setareh-agent` command. It checks the Node version before loading
 * anything else: the Stellar SDK and the MCP server need Node 22, and on an older one the person
 * would otherwise see an import error instead of what to install.
 */
const major = Number(process.versions.node.split(".")[0]);
if (major < MIN_NODE_MAJOR) {
  process.stderr.write(`Este agente necesita Node.js ${MIN_NODE_MAJOR} o superior y este computador tiene ${process.versions.node}.\nInstala la versión LTS desde https://nodejs.org, cierra esta terminal, abre una nueva y vuelve a correr el comando.\n`);
  process.exit(1);
}

const { main } = await import("./agent-commands.js");
process.exitCode = await main(process.argv.slice(2));
