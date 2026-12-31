import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getAgentsBinPath } from './cli-entry.js';

export interface AgentsBinaryShadow {
  path: string;
  version?: string;
}

function safeRealpath(p: string): string {
  try { return fs.realpathSync(p); }
  catch { return p; }
}

export function sameFile(a: string, b: string): boolean {
  try {
    const aStat = fs.statSync(a);
    const bStat = fs.statSync(b);
    if (aStat.dev === bStat.dev && aStat.ino === bStat.ino) return true;
  } catch {  }

  const aReal = safeRealpath(a);
  const bReal = safeRealpath(b);
  return process.platform === 'win32'
    ? aReal.toLowerCase() === bReal.toLowerCase()
    : aReal === bReal;
}

export function detectAgentsBinaryShadows(
  currentBin: string = getAgentsBinPath(),
  extraDirs: readonly string[] = defaultWellKnownDirs(),
): AgentsBinaryShadow[] {
  const currentReal = safeRealpath(currentBin);
  const runsThroughLauncher = path.basename(path.dirname(currentReal)) === 'bin'
    && path.basename(path.dirname(path.dirname(currentReal))) === 'dist';
  const dist = runsThroughLauncher ? path.dirname(path.dirname(currentReal)) : path.dirname(currentReal);
  const ours = [currentReal, path.join(dist, 'index.js'), path.join(dist, 'bin', 'agents')];
  const isOurs = (candidate: string) => ours.some((own) => sameFile(candidate, own));

  const seen = new Set<string>();
  const shadows: AgentsBinaryShadow[] = [];

  function addIfShadow(candidate: string): void {
    if (seen.has(candidate)) return;
    seen.add(candidate);
    if (isOurs(candidate) || ours.some((own) => scriptRunsEntry(candidate, own))) return;
    let version: string | undefined;
    try {
      version = execFileSync(candidate, ['--version'], { encoding: 'utf-8', env: process.env })
        .trim()
        .split('\n')[0];
    } catch {  }
    shadows.push({ path: candidate, version });
  }

  try {
    const resolver = process.platform === 'win32' ? 'where' : 'which';
    const pathAgents = execFileSync(resolver, ['agents'], { encoding: 'utf-8', env: process.env })
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)[0];
    if (pathAgents && !isOurs(pathAgents)) {
      addIfShadow(pathAgents);
    }
  } catch {  }

  for (const dir of extraDirs) {
    for (const name of agentBinaryNames()) {
      const candidate = path.join(dir, name);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        addIfShadow(candidate);
      } catch {  }
    }
  }

  return shadows;
}

const MAX_WRAPPER_BYTES = 64 * 1024;

function scriptRunsEntry(candidate: string, entry: string): boolean {
  let text: string;
  try {
    if (fs.statSync(candidate).size > MAX_WRAPPER_BYTES) return false;
    text = fs.readFileSync(candidate, 'utf-8');
  } catch {
    return false;
  }
  if (!text.startsWith('#!')) return false;
  const home = os.homedir();
  const code = text.split(/\r?\n/).slice(1).filter((line) => !/^\s*(#|$)/.test(line));
  const runLines = code.filter((line) => /\bexec\b|agents|\$[@*]/.test(line));
  if (runLines.length !== 1) return false;
  const words = runLines[0].trim().split(/\s+/);
  if (words[0] !== 'exec' || words[words.length - 1] !== '"$@"') return false;
  let args = words.slice(1, -1);
  if (/^(node|bun)$/.test(path.basename(args[0] ?? ''))) {
    args = args.slice(1);
    while (args[0]?.startsWith('-')) args = args.slice(1);
  }
  if (args.length !== 1) return false;
  const entryArg = args[0].replace(/^(["'])(.*)\1$/, '$2')
    .replace(/^(\$\{HOME\}|\$HOME\b|~(?=\/))/, home);
  return path.isAbsolute(entryArg) && !/[$`{}*?]/.test(entryArg) && sameFile(entryArg, entry);
}

function agentBinaryNames(): string[] {
  return process.platform === 'win32' ? ['agents.exe', 'agents.cmd', 'agents'] : ['agents'];
}

function defaultWellKnownDirs(): string[] {
  const home = os.homedir();
  if (process.platform === 'win32') {
    const programFiles = process.env.ProgramFiles ?? 'C:\\Program Files';
    return [
      path.join(home, 'AppData', 'Roaming', 'npm'),
      path.join(programFiles, 'nodejs'),
      path.dirname(process.execPath),
    ];
  }
  return [
    path.join(home, '.local', 'bin'),
    '/usr/local/bin',
    '/opt/homebrew/bin',
    path.join(home, '.npm-global', 'bin'),
    path.join(home, '.bun', 'bin'),
    path.dirname(process.execPath),
  ];
}
