// Packs the agent, installs the tarball into an empty temporary folder (as npx would) and runs
// `check` there with no configuration. It must fail on the missing agent.env with a readable
// message; an import error or a crash means the tarball is missing a file or a dependency.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const windows = process.platform === "win32";
// On Windows npm is a .cmd shim that only starts through a shell, which takes one command string.
const quote = (arg) => (/[\s"]/.test(arg) ? `"${arg}"` : arg);
const npm = (args, cwd) => (windows
  ? execFileSync(["npm", ...args].map(quote).join(" "), { cwd, encoding: "utf8", shell: true })
  : execFileSync("npm", args, { cwd, encoding: "utf8" }));

const [{ filename, files }] = JSON.parse(npm(["pack", "--json", "--pack-destination", tmpdir()], root));
const tarball = join(tmpdir(), filename);
console.log(`packed ${filename}:\n${files.map((file) => `  ${file.path}`).join("\n")}`);

const directory = mkdtempSync(join(tmpdir(), "setareh-agent-smoke-"));
try {
  writeFileSync(join(directory, "package.json"), "{\"private\":true}\n");
  npm(["install", "--no-audit", "--no-fund", tarball], directory);
  const bin = join(directory, "node_modules", ".bin", windows ? "setareh-agent.cmd" : "setareh-agent");
  const env = { ...process.env, SETAREH_AGENT_ENV_FILE: join(directory, "no-existe.env"), SETAREH_API_URL: "http://127.0.0.1:9" };
  const run = spawnSync(windows ? `"${bin}" check` : bin, windows ? [] : ["check"], { cwd: directory, env, encoding: "utf8", shell: windows, timeout: 120_000 });
  process.stdout.write(run.stdout);
  process.stderr.write(run.stderr);
  if (run.status !== 1 || !run.stdout.includes("[falta] Archivo de configuración") || run.stderr.trim() !== "") {
    console.error(`check from the installed tarball should exit 1 on the missing agent.env only; got exit ${run.status}`);
    process.exit(1);
  }
  console.log("smoke: the installed tarball runs and reports the missing configuration.");
} finally {
  rmSync(directory, { recursive: true, force: true });
  rmSync(tarball, { force: true });
}
