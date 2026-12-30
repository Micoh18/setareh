import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { addToPosixPath, addToWindowsPath, installStableCopy, launcherScript, onPath, placeAgent, registrationCheck, registrationStatus, removeOtherVersions, shellProfile, stableNodePath, stableRoot, WINDOWS_PATH_SCRIPT } from "./agent-install.js";

function tempDir() {
  return mkdtempSync(join(tmpdir(), "setareh-agent-install-"));
}

/** A package folder the way npx leaves it: manifest, dist/ and its own node_modules/. */
function fakePackage(parent: string, version: string) {
  const root = join(parent, "_npx", "abc123", "node_modules", "@micoh18", "setareh-agent");
  mkdirSync(join(root, "dist"), { recursive: true });
  mkdirSync(join(root, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@micoh18/setareh-agent", version }));
  writeFileSync(join(root, "dist", "agent-cli.js"), "// cli\n");
  writeFileSync(join(root, "node_modules", "dep", "index.js"), "// dep\n");
  return root;
}

/** Answers --version with the version in the package.json next to the script, like the real CLI. */
const versionRunner = (_node: string, args: string[]) => {
  const manifest = join(args[0]!, "..", "..", "package.json");
  if (!existsSync(manifest)) return { status: 1, stdout: "" };
  return { status: 0, stdout: `${JSON.parse(readFileSync(manifest, "utf8")).version}\n` };
};

test("the package is copied out of npm's cache once, and a second init reuses the copy", () => {
  const directory = tempDir();
  try {
    const home = join(directory, "home");
    const packageRoot = fakePackage(directory, "1.2.3");
    const first = installStableCopy({ packageRoot, version: "1.2.3", home, node: "node", run: versionRunner });
    assert.ok(first.ok);
    assert.equal(first.copied, true);
    assert.equal(first.script, join(stableRoot(home), "1.2.3", "dist", "agent-cli.js"));
    assert.ok(existsSync(join(stableRoot(home), "1.2.3", "node_modules", "dep", "index.js")), "dependencies travel with it");

    rmSync(join(directory, "_npx"), { recursive: true, force: true });
    assert.ok(existsSync(first.script), "cleaning npm's cache does not touch the copy");

    const second = installStableCopy({ packageRoot: join(stableRoot(home), "1.2.3"), version: "1.2.3", home, node: "node", run: versionRunner });
    assert.ok(second.ok);
    assert.equal(second.copied, false, "init run from the copy itself does not copy again");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("from npx's own folder the whole install is copied, so hoisted dependencies come along", () => {
  const directory = tempDir();
  try {
    const home = join(directory, "home");
    const packageRoot = fakePackage(directory, "1.2.3");
    const installRoot = join(directory, "_npx", "abc123");
    writeFileSync(join(installRoot, "package.json"), JSON.stringify({ dependencies: { "@micoh18/setareh-agent": "^1.2.3" } }));
    mkdirSync(join(installRoot, "node_modules", "@stellar", "stellar-sdk"), { recursive: true });
    writeFileSync(join(installRoot, "node_modules", "@stellar", "stellar-sdk", "index.js"), "// hoisted\n");
    const result = installStableCopy({ packageRoot, version: "1.2.3", home, node: "node", run: versionRunner });
    assert.ok(result.ok);
    assert.equal(result.script, join(stableRoot(home), "1.2.3", "node_modules", "@micoh18", "setareh-agent", "dist", "agent-cli.js"));
    assert.ok(existsSync(join(stableRoot(home), "1.2.3", "node_modules", "@stellar", "stellar-sdk", "index.js")));
    const again = installStableCopy({ packageRoot, version: "1.2.3", home, node: "node", run: versionRunner });
    assert.ok(again.ok && !again.copied && again.script === result.script, "found again in either layout");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a copy that does not answer --version is thrown away and never registered", () => {
  const directory = tempDir();
  try {
    const home = join(directory, "home");
    const packageRoot = fakePackage(directory, "1.2.3");
    const result = installStableCopy({ packageRoot, version: "1.2.3", home, node: "node", run: () => ({ status: 1, stdout: "" }) });
    assert.equal(result.ok, false);
    assert.deepEqual(existsSync(stableRoot(home)) ? readdirSync(stableRoot(home)) : [], [], "no half copy is left behind");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("older versions go only when asked, after the new one is registered", () => {
  const directory = tempDir();
  try {
    const home = join(directory, "home");
    installStableCopy({ packageRoot: fakePackage(join(directory, "a"), "1.0.0"), version: "1.0.0", home, node: "node", run: versionRunner });
    installStableCopy({ packageRoot: fakePackage(join(directory, "b"), "1.1.0"), version: "1.1.0", home, node: "node", run: versionRunner });
    assert.ok(existsSync(join(stableRoot(home), "1.0.0")), "installing does not remove what Claude Code may still point at");
    assert.deepEqual(removeOtherVersions(home, "1.1.0"), ["1.0.0"]);
    assert.ok(existsSync(join(stableRoot(home), "1.1.0")));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("on a Mac with Homebrew, Claude Code gets the bin symlink, not the Cellar folder an upgrade deletes", { skip: process.platform === "win32" }, () => {
  const directory = tempDir();
  try {
    const cellar = join(directory, "Cellar", "node", "26.15.0", "bin");
    const bin = join(directory, "bin");
    mkdirSync(cellar, { recursive: true });
    mkdirSync(bin);
    writeFileSync(join(cellar, "node"), "");
    symlinkSync(join(cellar, "node"), join(bin, "node"));
    const other = join(directory, "other");
    mkdirSync(other);
    writeFileSync(join(other, "node"), "");
    // Only well-known bin folders count, so a temporary folder stands in for none of them here.
    assert.equal(stableNodePath(join(cellar, "node"), [other, bin].join(":"), "darwin"), join(cellar, "node"), "a link in a folder that is not a system bin (fnm's per-terminal one) is not trusted");
    assert.equal(stableNodePath("/Users/x/.nvm/versions/node/v22.1.0/bin/node", "/Users/x/.nvm/versions/node/v22.1.0/bin:/usr/bin", "darwin"), "/Users/x/.nvm/versions/node/v22.1.0/bin/node", "a version manager's binary is kept");
    if (existsSync("/opt/homebrew/bin/node") && process.execPath.startsWith("/opt/homebrew/Cellar/")) {
      assert.equal(stableNodePath(process.execPath, "/usr/bin:/opt/homebrew/bin", "darwin"), "/opt/homebrew/bin/node", "Homebrew's link replaces the Cellar path");
    }
    assert.equal(stableNodePath("C:\\Program Files\\nodejs\\node.exe", "C:\\x", "win32"), "C:\\Program Files\\nodejs\\node.exe");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the launcher runs the copy with absolute paths, quoted for each shell", () => {
  const posix = launcherScript({ node: "/opt/homebrew/bin/node", script: "/Users/ana o'neil/.setareh/agent/1.0.0/dist/agent-cli.js", envFile: "/Users/ana/mi env", platform: "darwin" });
  assert.match(posix, /^#!\/bin\/sh\n/);
  assert.match(posix, /exec '\/opt\/homebrew\/bin\/node' '\/Users\/ana o'\\''neil\/\.setareh\/agent\/1\.0\.0\/dist\/agent-cli\.js' "\$@"\n$/);
  assert.match(posix, /SETAREH_AGENT_ENV_FILE='\/Users\/ana\/mi env'\nexport SETAREH_AGENT_ENV_FILE/);
  const windows = launcherScript({ node: "C:\\Program Files\\nodejs\\node.exe", script: "C:\\Users\\Ana Pérez\\.setareh\\agent\\1.0.0\\dist\\agent-cli.js", platform: "win32" });
  assert.equal(windows, "@echo off\r\nsetlocal\r\n\"C:\\Program Files\\nodejs\\node.exe\" \"C:\\Users\\Ana Pérez\\.setareh\\agent\\1.0.0\\dist\\agent-cli.js\" %*\r\n");
});

test("the PATH check matches folders the way each system does", () => {
  assert.equal(onPath("/Users/ana/.local/bin", "/usr/bin:/Users/ana/.local/bin/", "darwin"), true);
  assert.equal(onPath("/home/ana/.local/bin", "/usr/bin:/home/Ana/.local/bin", "linux"), false, "Linux paths are case sensitive");
  assert.equal(onPath("C:\\Users\\Ana\\.local\\bin", "C:\\Windows;c:\\users\\ana\\.local\\bin\\", "win32"), true);
});

test("the shell's startup file: zsh on any system, bash_profile on a Mac, bashrc on Linux", () => {
  assert.equal(shellProfile({ shell: "/bin/zsh", home: "/Users/ana", platform: "darwin" }), join("/Users/ana", ".zshrc"));
  assert.equal(shellProfile({ shell: "/bin/zsh", home: "/Users/ana", platform: "darwin", zdotdir: "/Users/ana/.config/zsh" }), join("/Users/ana/.config/zsh", ".zshrc"));
  assert.equal(shellProfile({ shell: "/bin/bash", home: "/Users/ana", platform: "darwin", exists: () => false }), join("/Users/ana", ".bash_profile"));
  assert.equal(shellProfile({ shell: "/bin/bash", home: "/Users/ana", platform: "darwin", exists: (path) => path.endsWith(".profile") }), join("/Users/ana", ".profile"), "an existing ~/.profile is not shadowed by a new ~/.bash_profile");
  assert.equal(shellProfile({ shell: "/usr/bin/bash", home: "/home/ana", platform: "linux" }), join("/home/ana", ".bashrc"));
  assert.equal(shellProfile({ shell: "/usr/bin/fish", home: "/home/ana", platform: "linux" }), undefined);
});

test("~/.local/bin is appended to the profile once, after what was there", () => {
  const home = tempDir();
  try {
    writeFileSync(join(home, ".zshrc"), "alias ll='ls -l'");
    assert.deepEqual(addToPosixPath({ home, platform: "darwin", shell: "/bin/zsh" }), { status: "added", where: join(home, ".zshrc") });
    addToPosixPath({ home, platform: "darwin", shell: "/bin/zsh" });
    const text = readFileSync(join(home, ".zshrc"), "utf8");
    assert.ok(text.startsWith("alias ll='ls -l'\n"), "the person's lines stay as they were");
    assert.equal(text.split('export PATH="$PATH:$HOME/.local/bin"').length - 1, 1, "a second init adds nothing");
    assert.equal(addToPosixPath({ home, platform: "linux", shell: "/usr/bin/fish" }).status, "manual");

    const claudeFirst = join(home, "claude");
    mkdirSync(claudeFirst);
    writeFileSync(join(claudeFirst, ".zshrc"), 'export PATH="$HOME/.local/bin:$PATH"\n');
    addToPosixPath({ home: claudeFirst, platform: "darwin", shell: "/bin/zsh" });
    assert.equal(readFileSync(join(claudeFirst, ".zshrc"), "utf8"), 'export PATH="$HOME/.local/bin:$PATH"\n', "a profile that already has the folder is left alone");

    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const managed = join(home, "managed");
      mkdirSync(managed);
      writeFileSync(join(managed, ".zshrc"), "# managed\n", { mode: 0o444 });
      const refused = addToPosixPath({ home: managed, platform: "darwin", shell: "/bin/zsh" });
      assert.equal(refused.status, "manual", "a read-only profile ends in the line to add by hand, not in an error");
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("on Windows the user PATH is changed through PowerShell by absolute path, with the folder outside the script", () => {
  const calls: Array<{ command: string; args: string[]; dir?: string }> = [];
  const outcome = addToWindowsPath({
    directory: "C:\\Users\\Ana Pérez\\.local\\bin",
    systemRoot: "C:\\Windows",
    run: (command, args, env) => { calls.push({ command, args, dir: env.SETAREH_BIN_DIR }); return { status: 0, stdout: "added\r\n" }; },
  });
  assert.equal(outcome.status, "added");
  assert.equal(calls[0]!.command, join("C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"));
  assert.equal(calls[0]!.dir, "C:\\Users\\Ana Pérez\\.local\\bin");
  assert.ok(!WINDOWS_PATH_SCRIPT.includes("Ana"), "the folder is not pasted into the script");
  assert.match(WINDOWS_PATH_SCRIPT, /DoNotExpandEnvironmentNames/, "entries like %USERPROFILE% are kept unexpanded");
  assert.match(WINDOWS_PATH_SCRIPT, /ExpandString/);
  assert.equal(addToWindowsPath({ directory: "C:\\x", run: () => ({ status: 1, stdout: "" }) }).status, "manual", "a refusal ends in instructions, not an error");
});

test("placeAgent: copy, launcher and PATH in one step; a clone gets nothing", () => {
  const directory = tempDir();
  try {
    const home = join(directory, "home");
    mkdirSync(home);
    const placement = placeAgent({
      packageRoot: fakePackage(directory, "2.0.0"), version: "2.0.0", home, platform: "linux",
      execPath: "/usr/bin/node", pathEnv: "/usr/bin", shell: "/bin/bash", updatePath: true, run: versionRunner,
    });
    assert.equal(placement.launch?.script, join(stableRoot(home), "2.0.0", "dist", "agent-cli.js"));
    const launcher = join(home, ".local", "bin", "setareh-agent");
    assert.ok(readFileSync(launcher, "utf8").includes(placement.launch!.script));
    assert.equal(statSync(launcher).mode & 0o111, 0o111, "executable");
    assert.match(readFileSync(join(home, ".bashrc"), "utf8"), /\.local\/bin/);
    assert.match(placement.lines.join("\n"), /queda en el PATH por ~\/\.bashrc\.\n  En una terminal nueva puedes escribir: setareh-agent check/);

    const untouched = placeAgent({ packageRoot: fakePackage(join(directory, "n"), "2.0.0"), version: "2.0.0", home: join(directory, "home2"), platform: "linux", execPath: "/usr/bin/node", pathEnv: "/usr/bin", shell: "/bin/bash", updatePath: false, run: versionRunner });
    assert.ok(!existsSync(join(directory, "home2", ".bashrc")), "--no-path leaves the profile alone");
    assert.match(untouched.lines.join("\n"), /agrega .* a tu PATH/);

    assert.deepEqual(placeAgent({ packageRoot: undefined, version: "2.0.0", home, platform: "linux", execPath: "/usr/bin/node", pathEnv: "", updatePath: true }).launch, undefined);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("check reads Claude Code's registration and flags paths that no longer exist", () => {
  const home = tempDir();
  try {
    assert.equal(registrationStatus({ home, name: "setareh" }), undefined, "no Claude Code config, nothing to say");
    const write = (servers: object) => writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: servers }));
    write({});
    assert.equal(registrationCheck(registrationStatus({ home, name: "setareh" })!).ok, false);
    write({ setareh: { command: "/opt/homebrew/Cellar/node/22.0.0/bin/node", args: ["/Users/ana/.npm/_npx/abc/node_modules/setareh-agent/dist/agent-cli.js", "mcp"] } });
    const broken = registrationCheck(registrationStatus({ home, name: "setareh", exists: (path) => path.startsWith("/opt") })!);
    assert.equal(broken.ok, false);
    assert.match(broken.detail, /_npx.*ya no existe\. Corre de nuevo npx/);
    write({ setareh: { command: "npx", args: ["-y", "setareh-agent@1.0.0", "mcp"] } });
    assert.equal(registrationCheck(registrationStatus({ home, name: "setareh", exists: () => false })!).ok, true, "npx has no path to check");
    write({ setareh: { command: "C:\\Program Files\\nodejs\\node.exe", args: ["C:\\Users\\ana\\.setareh\\agent\\1.0.0\\dist\\agent-cli.js", "mcp"] } });
    assert.equal(registrationStatus({ home, name: "setareh", exists: () => false })?.status, "broken", "Windows drive paths are checked too");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
