// Compiles the buyer agent from backend/src, the only copy of its code, into dist/. tsc follows the
// imports of agent-cli.ts, so dist/ holds exactly what the agent needs; the allowlist below makes a
// stray import of the service (database, Shopify, commerce) fail the build instead of shipping.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const tsc = join(root, "../../backend/node_modules/typescript/bin/tsc");
const ALLOWED = ["agent-cli.js", "agent-commands.js", "agent-install.js", "agent-mcp.js", "agent-package.js", "agent-setup.js", "agent-wallet.js", "log.js", "mcp-tools.js", "networks.js"];

if (!existsSync(tsc)) {
  console.error("Falta TypeScript del backend: corre `npm ci` en backend/ antes de construir el paquete.");
  process.exit(1);
}

rmSync(join(root, "dist"), { recursive: true, force: true });
// stdout stays clean: `npm pack --json` runs this as prepack and its JSON must be the only output.
execFileSync(process.execPath, [tsc, "--project", join(root, "tsconfig.json")], { stdio: ["ignore", process.stderr, "inherit"] });

const built = readdirSync(join(root, "dist")).sort();
const unexpected = built.filter((file) => !ALLOWED.includes(file));
const missing = ALLOWED.filter((file) => !built.includes(file));
if (unexpected.length > 0 || missing.length > 0) {
  console.error(`dist/ does not match the buyer-side allowlist.\n  unexpected: ${unexpected.join(", ") || "none"}\n  missing: ${missing.join(", ") || "none"}`);
  process.exit(1);
}
console.error(`dist/: ${built.join(", ")}`);
