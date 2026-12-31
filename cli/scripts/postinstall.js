#!/usr/bin/env node
// Runs after npm install -g @phnx-labs/agents-cli.

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as readline from 'readline';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';

const HOME = os.homedir();
const USER_DIR = path.join(HOME, '.agents');
const SHIMS_DIR = path.join(USER_DIR, '.cache', 'shims');
const SYSTEM_DIR = path.join(USER_DIR, '.system');
const AGENTS_JS_ENTRYPOINT = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const AGENTS_BIN = fileURLToPath(new URL('../dist/bin/agents', import.meta.url));
const AGENTS_LAUNCHER = fileURLToPath(new URL('./agents-launcher.sh', import.meta.url));
const PACKAGE_ROOT = path.dirname(path.dirname(AGENTS_JS_ENTRYPOINT));
const PACKAGE_DIRS = [PACKAGE_ROOT, realpathOr(PACKAGE_ROOT)].map((dir) => dir + path.sep);
const inPackage = (file) => PACKAGE_DIRS.some((dir) => file.startsWith(dir));
const MANAGER_BIN_DIRS = [
  path.resolve(PACKAGE_ROOT, '..', '..', '..', '..', 'bin'),
  path.resolve(PACKAGE_ROOT, '..', '..', '..', '..', '..', 'bin'),
];
const TYPESCRIPT_ONLY = path.join(USER_DIR, '.cache', 'typescript-only');
const BLOOD_TARGETS = { 'darwin-arm64': 'macos-arm64', 'linux-x64': 'linux-x64', 'linux-arm64': 'linux-arm64' };

process.on('uncaughtException', (err) => {
  console.warn(`  warning: agents-cli setup stopped early (${err.message}); 'agents' still runs the TypeScript CLI.`);
  process.exit(0);
});

if (process.platform !== 'win32') installAgentsBin();

function bloodBinary() {
  const target = BLOOD_TARGETS[`${process.platform}-${process.arch}`];
  if (!target || fs.existsSync(TYPESCRIPT_ONLY)) return null;
  const built = fileURLToPath(new URL(`../dist/bin/agents-${target}`, import.meta.url));
  if (!fs.existsSync(built)) return null;
  const probe = spawnSync(built, ['--version'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 15000,
    encoding: 'utf-8',
  });
  const version = getVersion();
  if (probe.status === 0 && probe.stdout.trim() === version) return built;
  const why = probe.error ? probe.error.message
    : probe.status !== 0 ? `exit status ${probe.status}${probe.stderr ? `: ${probe.stderr.trim().split('\n')[0]}` : ''}`
    : `it printed '${probe.stdout.trim()}', not ${version}`;
  console.warn(`  warning: the agents binary at ${built} failed to run (${why}).`);
  console.warn(`  'agents' runs the TypeScript CLI instead.`);
  return null;
}

function installAgentsBin() {
  const source = bloodBinary() ?? AGENTS_LAUNCHER;
  const staged = `${AGENTS_BIN}.${process.pid}`;
  try {
    fs.copyFileSync(source, staged);
    fs.chmodSync(staged, 0o755);
    fs.renameSync(staged, AGENTS_BIN);
  } catch (err) {
    fs.rmSync(staged, { force: true });
    console.warn(`  warning: could not install ${AGENTS_BIN} (${err.message}); 'agents' runs the TypeScript CLI.`);
  }
}

function managerLink() {
  for (const binDir of MANAGER_BIN_DIRS) {
    const link = path.join(binDir, 'agents');
    if (inPackage(realpathOr(link))) return link;
  }
  return AGENTS_JS_ENTRYPOINT;
}

function shellQuote(value) {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

const ALIASES = ['teams'];

const RETIRED_ALIASES = ['secrets', 'sessions', 'pty', 'browser'];

function removeRetiredAliasShims() {
  for (const name of RETIRED_ALIASES) {
    for (const file of [path.join(SHIMS_DIR, name), path.join(SHIMS_DIR, name + '.cmd')]) {
      let content;
      try {
        content = fs.readFileSync(file, 'utf8');
      } catch {
        continue;
      }
      if (content.includes('# Alias shim:')) continue;
      if (!content.includes(`${name} "$@"`) && !content.includes(`${name} %*`)) continue;
      fs.rmSync(file, { force: true });
    }
  }
}

function writeAliasShims() {
  removeRetiredAliasShims();
  const written = [];
  const agents = process.platform === 'win32' ? AGENTS_JS_ENTRYPOINT : managerLink();
  for (const name of ALIASES) {
    const target = path.join(SHIMS_DIR, name);
    const script = `#!/bin/sh\nAGENTS_BIN=${shellQuote(agents)}\nif [ -z "$AGENTS_BIN" ] || [ ! -x "$AGENTS_BIN" ]; then\n  echo "agents: agents-cli entrypoint missing or not executable: $AGENTS_BIN" >&2\n  exit 127\nfi\nexec "$AGENTS_BIN" ${name} "$@"\n`;
    fs.writeFileSync(target, script, { mode: 0o755 });
    if (process.platform === 'win32') {
      fs.writeFileSync(target + '.cmd', `@echo off\r\nnode "${agents}" ${name} %*\r\n`);
    }
    written.push(name);
  }
  return written;
}

if (process.env.AGENTS_POSTINSTALL_SHIMS_ONLY === '1') {
  fs.mkdirSync(SHIMS_DIR, { recursive: true });
  writeAliasShims();
  if (process.platform !== 'win32' && !process.env.CI) pointLaunchersAtAgentsBin();
  process.exit(0);
}

const isGlobalInstall = process.env.npm_config_global || process.argv.includes('-g');
if (!isGlobalInstall) {
  fs.mkdirSync(USER_DIR, { recursive: true, mode: 0o700 });
  console.log(`
agents-cli installed locally.
To complete setup, run: npx agents setup
`);
  process.exit(0);
}

fs.mkdirSync(USER_DIR, { recursive: true, mode: 0o700 });
fs.mkdirSync(SHIMS_DIR, { recursive: true });

const shellName = path.basename(process.env.SHELL || '/bin/bash');

function getShellRc() {
  switch (shellName) {
    case 'zsh':
      return path.join(HOME, '.zshrc');
    case 'fish':
      return path.join(HOME, '.config', 'fish', 'config.fish');
    case 'bash':
      const bashProfile = path.join(HOME, '.bash_profile');
      if (fs.existsSync(bashProfile)) {
        return bashProfile;
      }
      return path.join(HOME, '.bashrc');
    default:
      return path.join(HOME, '.profile');
  }
}

const exportLine = shellName === 'fish'
  ? `fish_add_path ${SHIMS_DIR}`
  : `export PATH="${SHIMS_DIR}:$PATH"`;

function getVersion() {
  const pkgPath = new URL('../package.json', import.meta.url).pathname;
  try {
    return JSON.parse(fs.readFileSync(pkgPath, 'utf-8')).version;
  } catch { return null; }
}

function getChangelogSection(version) {
  const changelogPath = new URL('../CHANGELOG.md', import.meta.url).pathname;
  if (!fs.existsSync(changelogPath)) return null;
  const lines = fs.readFileSync(changelogPath, 'utf-8').split('\n');
  let inSection = false;
  const section = [];
  for (const line of lines) {
    if (line.startsWith(`## ${version}`)) { inSection = true; continue; }
    if (inSection && line.startsWith('## ')) break;
    if (inSection) section.push(line);
  }
  return section.length ? section.join('\n').trim() : null;
}

function ask(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

function isAlreadyConfigured(rcFile) {
  if (!fs.existsSync(rcFile)) return false;
  const content = fs.readFileSync(rcFile, 'utf-8');
  return content.includes('.agents/.cache/shims') || content.includes('.agents-system/shims');
}

async function main() {
  if (process.platform === 'win32') {
    console.log(`\nagents-cli installed.`);
    const written = writeAliasShims();
    console.log(`  Installed shorthands: ${written.join(', ')}`);

    try {
      const { prependToWindowsUserPath, getEffectiveExecutionPolicy, blocksLocalScripts, npmGlobalBinFromEntry } =
        await import('../dist/lib/platform/winpath.js');

      const npmBinDir = npmGlobalBinFromEntry(AGENTS_BIN);
      const pathResult = prependToWindowsUserPath(npmBinDir);
      if (pathResult.success && !pathResult.alreadyPresent) {
        console.log(`  Added npm's global bin to your user PATH so 'agents' resolves:\n    ${npmBinDir}`);
      } else if (!pathResult.success) {
        console.log(`  Could not update PATH automatically. Add this to your user PATH manually:\n    ${npmBinDir}`);
      }

      const policy = getEffectiveExecutionPolicy();
      if (blocksLocalScripts(policy)) {
        console.log(`\n  PowerShell execution policy is '${policy}', which blocks the 'agents' launcher (a .ps1).`);
        console.log(`  Allow local scripts for your user:`);
        console.log(`    Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`);
      }
    } catch {
    }

    console.log(`\nNext: open a new terminal, then run  agents setup`);
    console.log(`(adds the shims dir so bare ${ALIASES.join(', ')} and versioned aliases work).`);
  }
  else if (process.env.AGENTS_INIT_SHELL === '1') {
    const rcFile = getShellRc();
    if (!isAlreadyConfigured(rcFile)) {
      const addition = `\n# agents-cli: version switching for AI coding agents\n${exportLine}\n`;
      fs.mkdirSync(path.dirname(rcFile), { recursive: true });
      fs.appendFileSync(rcFile, addition);
      console.log(`\n  Added ${SHIMS_DIR} to PATH in ${path.basename(rcFile)}`);
      console.log(`  Restart your shell to enable version switching\n`);
    }
    writeAliasShims();
    console.log(`  Installed bare-command aliases: ${ALIASES.join(', ')}\n`);
  } else {
    const rcFile = getShellRc();

    console.log(`\nagents-cli installed.`);

    if (!isAlreadyConfigured(rcFile) && process.stdin.isTTY && process.stdout.isTTY) {
      const answer = await ask(`\nAdd shims to PATH in ~/${path.basename(rcFile)}? [Y/n] `);
      if (answer === '' || answer.toLowerCase() === 'y' || answer.toLowerCase() === 'yes') {
        const addition = `\n# agents-cli: version switching for AI coding agents\n${exportLine}\n`;
        fs.mkdirSync(path.dirname(rcFile), { recursive: true });
        fs.appendFileSync(rcFile, addition);
        console.log(`\n  Added ${SHIMS_DIR} to PATH in ${path.basename(rcFile)}`);
        console.log(`  Restart your shell or run: source ~/${path.basename(rcFile)}\n`);
      } else {
        console.log(`
To enable version-aware shims, add this to your shell config:

  ${exportLine}
`);
      }
    } else if (!isAlreadyConfigured(rcFile)) {
      console.log(`
To enable version-aware shims, add this to your shell config:

  ${exportLine}
`);
    }

    const written = writeAliasShims();
    console.log(`  Installed shorthands: ${written.join(', ')}`);
  }

  if (process.platform !== 'win32') {
    await ensureAgentsResolvablePosix();
  }

  await healLongRunningProcesses();

  const version = getVersion();
  if (version) {
    const section = getChangelogSection(version);
    if (section) {
      console.log(`\nWhat's new in ${version}:\n`);
      console.log(section);
      console.log('');
    }
  }
}

async function ensureAgentsResolvablePosix() {
  if (process.env.CI) return;
  pointLaunchersAtAgentsBin();
  try {
    const { localBinDir, ensureLocalBinSymlink, loginShellResolves, dirOnLoginPath } =
      await import('../dist/lib/platform/posixpath.js');

    if (loginShellResolves('agents')) return;

    const binDir = localBinDir();
    const results = ['agents', 'ag']
      .filter((name) => !sameEntry(path.join(binDir, name), managerLink()))
      .map((name) => ensureLocalBinSymlink(name, managerLink(), binDir));
    if (!results.some((r) => r.created)) return;

    if (dirOnLoginPath(binDir)) {
      console.log(`\n  Linked 'agents' into ${binDir} (already on the login PATH) so 'bash -lc agents' resolves.`);
      return;
    }

    const bashRc = fs.existsSync(path.join(HOME, '.bash_profile'))
      ? path.join(HOME, '.bash_profile')
      : path.join(HOME, '.profile');
    const marker = '# agents-cli: ensure ~/.local/bin on PATH (so the agents command resolves)';
    let already = false;
    try {
      already = fs.existsSync(bashRc) && fs.readFileSync(bashRc, 'utf-8').includes(marker);
    } catch {  }
    if (!already) {
      fs.appendFileSync(bashRc, `\n${marker}\nexport PATH="${binDir}:$PATH"\n`);
    }
    console.log(`\n  Linked 'agents' into ${binDir} and added it to PATH in ${path.basename(bashRc)}.`);
    console.log(`  Restart your shell (or run: source ~/${path.basename(bashRc)}) to pick it up.`);
  } catch {
  }
}

function realpathOr(p) {
  try { return fs.realpathSync(p); } catch { return p; }
}

function sameEntry(a, b) {
  const real = (p) => path.join(realpathOr(path.dirname(p)), path.basename(p));
  return real(a) === real(b);
}

function pointLaunchersAtAgentsBin() {
  const repoint = (linkPath, target) => {
    if (sameEntry(linkPath, target) || fs.readlinkSync(linkPath) === target) return;
    const staged = `${linkPath}.${process.pid}`;
    try {
      fs.symlinkSync(target, staged);
      fs.renameSync(staged, linkPath);
    } catch (err) {
      fs.rmSync(staged, { force: true });
      throw err;
    }
    if (process.env.AGENTS_POSTINSTALL_SHIMS_ONLY !== '1') console.log(`  Pointed ${linkPath} at ${target}.`);
  };
  for (const binDir of new Set(MANAGER_BIN_DIRS)) {
    for (const name of ['agents', 'ag']) {
      const linkPath = path.join(binDir, name);
      try {
        if (fs.lstatSync(linkPath).isSymbolicLink() && inPackage(realpathOr(linkPath))) repoint(linkPath, AGENTS_BIN);
      } catch {
      }
    }
  }
  const manager = managerLink();
  for (const name of ['agents', 'ag']) {
    const linkPath = path.join(HOME, '.local', 'bin', name);
    try {
      const current = path.resolve(path.dirname(linkPath), fs.readlinkSync(linkPath));
      if (inPackage(current)) repoint(linkPath, manager);
    } catch {
    }
  }
}

async function healLongRunningProcesses() {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return;
  if (process.env.CI || process.env.AGENTS_NO_HEAL === '1') return;

  try {
    const d = await import('../dist/lib/daemon/daemon.js');
    const { isDaemonEnabled } = await import('../dist/lib/device-config.js');
    const wasRunning = Boolean(d.isDaemonRunning?.());
    const enabled = typeof isDaemonEnabled === 'function' ? isDaemonEnabled() : true;
    if (wasRunning) {
      d.stopDaemon?.();
      if (enabled) {
        d.startDaemon?.(AGENTS_JS_ENTRYPOINT);
        console.log('  Restarted the agents daemon onto this version.');
      } else {
        console.log('  Stopped the agents daemon (daemon.enabled=false — not restarted).');
      }
    } else if (enabled) {
      d.startDaemon?.(AGENTS_JS_ENTRYPOINT);
      console.log('  Started the always-on agents daemon.');
    }
  } catch {  }
}

main().catch((err) => {
  console.error(err);
  process.exit(0);
});
