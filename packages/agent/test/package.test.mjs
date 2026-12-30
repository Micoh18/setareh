// Tests of the built package (dist/), the same files `npm pack` ships. Run `npm run build` first.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "dist/agent-cli.js");
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const TOOLS = ["check_availability", "check_setup", "create_quote", "get_order_status", "pay_and_place_order", "search_catalog", "verify_payment"];

/** An environment with no real configuration and no reachable service, so nothing leaves the machine. */
function isolatedEnv(directory) {
  return { ...process.env, SETAREH_AGENT_ENV_FILE: join(directory, "agent.env"), SETAREH_API_URL: "http://127.0.0.1:9", SETAREH_AGENT_KEY: "", AGENT_STELLAR_PRIVATE_KEY: "" };
}

/** Minimal MCP client over stdio (newline-delimited JSON-RPC), so the test needs no extra dependency. */
async function listTools(env) {
  const child = spawn(process.execPath, [cli, "mcp"], { env, stdio: ["pipe", "pipe", "ignore"] });
  const pending = new Map();
  let buffer = "";
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const message = JSON.parse(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      pending.get(message.id)?.(message);
    }
  });
  const request = (id, method, params) => new Promise((resolve) => {
    pending.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
  try {
    const initialized = await request(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "package-test", version: "1.0.0" } });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    const listed = await request(2, "tools/list", {});
    return { server: initialized.result, tools: listed.result.tools };
  } finally {
    child.kill();
  }
}

test("mcp serves the seven buyer tools, reports the package version and keeps evidence in the working folder", async () => {
  const directory = mkdtempSync(join(tmpdir(), "setareh-agent-pkg-"));
  try {
    const { server, tools } = await listTools(isolatedEnv(directory));
    assert.deepEqual(tools.map((tool) => tool.name).sort(), TOOLS);
    assert.equal(server.serverInfo.version, version, "the MCP version comes from package.json");
    assert.match(server.instructions, /\.\/evidencia/);
    assert.match(server.instructions, /mismo quoteId/);
    assert.doesNotMatch(server.instructions, /backend\/|git rev-parse/, "no clone of the repository is assumed");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("check without configuration exits non-zero with a readable reason, not an import error", () => {
  const directory = mkdtempSync(join(tmpdir(), "setareh-agent-pkg-"));
  try {
    const run = spawnSync(process.execPath, [cli, "check"], { env: isolatedEnv(directory), encoding: "utf8", timeout: 60_000 });
    assert.equal(run.status, 1);
    assert.match(run.stdout, /\[falta\] Archivo de configuración/);
    assert.ok(run.stdout.replaceAll('"', "").includes(`-y @micoh18/setareh-agent@${version} init`), "the next step names the exact version");
    assert.equal(run.stderr, "");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("--version prints the package version", () => {
  const run = spawnSync(process.execPath, [cli, "--version"], { encoding: "utf8" });
  assert.equal(run.stdout.trim(), version);
});
