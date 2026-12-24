// Builds the tarball that is published: `npm run pack:release [-- <folder>]`, then `npm publish <tarball>`.
//
// It carries its dependencies inside. npm resolves a package's dependencies again on the buyer's
// machine and ignores our `overrides`, so without them a buyer would get versions we already replaced.
// The bundling is declared in a staging copy and not in package.json because npm 11 never finishes
// `npm ci` in a package that has both `bundleDependencies` and `overrides`.
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const windows = process.platform === "win32";
const quote = (arg) => (/[\s"]/.test(arg) ? `"${arg}"` : arg);
const options = { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "inherit"] };
/** On Windows npm is a .cmd shim that only starts through a shell, which takes one command string. */
export const npm = (args, cwd) => (windows
  ? execFileSync(["npm", ...args].map(quote).join(" "), { ...options, cwd, shell: true })
  : execFileSync("npm", args, { ...options, cwd }));

/** Source maps and type declarations: over half of the files, and Node never reads them when the agent runs. */
const UNUSED_AT_RUNTIME = /\.map$|\.d\.[cm]?ts$/;

export function packRelease(destination) {
  execFileSync(process.execPath, [join(root, "scripts/build.mjs")], { stdio: ["ignore", process.stderr, "inherit"] });
  const staging = mkdtempSync(join(tmpdir(), "setareh-agent-pack-"));
  try {
    const { scripts: _scripts, overrides: _overrides, devDependencies: _dev, ...manifest } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    writeFileSync(join(staging, "package.json"), `${JSON.stringify({ ...manifest, files: ["dist"], bundleDependencies: Object.keys(manifest.dependencies) }, null, 2)}\n`);
    for (const entry of ["dist", "node_modules", "README.md"]) cpSync(join(root, entry), join(staging, entry), { recursive: true, verbatimSymlinks: true, filter: (path) => !UNUSED_AT_RUNTIME.test(path) });
    mkdirSync(destination, { recursive: true });
    const [{ filename, files }] = JSON.parse(npm(["pack", "--json", "--pack-destination", destination], staging));
    return { tarball: join(destination, filename), files: files.map((file) => file.path) };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === "--refuse-publish") {
    console.error("Publica el archivo, no la carpeta: `npm run pack:release` y después `npm publish <archivo.tgz>`.");
    process.exit(1);
  }
  console.log(packRelease(resolve(process.argv[2] ?? root)).tarball);
}
