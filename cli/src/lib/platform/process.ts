import { execFileSync } from 'child_process';
import { readdirSync, readFileSync } from 'fs';
import * as os from 'os';
import { sleepSync } from '../fs-atomic.js';

export function killTree(pid: number): void {

  if (!pid || pid <= 0) return;
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true });
    } catch {  }
  } else {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {  }
  }
}

export function processTree(pid: number): number[] {
  const tree = [pid];
  if (process.platform === 'win32') return tree;
  const children = new Map<number, number[]>();
  for (const [child, parent] of parentPairs()) {
    const siblings = children.get(parent);
    if (siblings) siblings.push(child);
    else children.set(parent, [child]);
  }
  for (let i = 0; i < tree.length; i++) tree.push(...(children.get(tree[i]) ?? []));
  return tree;
}

function parentPairs(): Array<[number, number]> {
  if (process.platform !== 'linux') {
    return execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf-8' })
      .split('\n')
      .map((line) => line.trim().split(/\s+/).map(Number) as [number, number])
      .filter(([child, parent]) => child > 0 && parent >= 0);
  }
  const pairs: Array<[number, number]> = [];
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    let stat: string;
    try {
      stat = readFileSync(`/proc/${entry}/stat`, 'utf-8');
    } catch {
      continue;
    }
    pairs.push([Number(entry), Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1])]);
  }
  return pairs;
}

export function signalProcesses(pids: number[], signal: NodeJS.Signals): void {
  for (const pid of pids) {
    try {
      process.kill(pid, signal);
    } catch {  }
  }
}

export function backgroundSpawnOptions(
  opts: { cwd?: string; fdStdio?: boolean; platform?: NodeJS.Platform } = {},
): { cwd: string; detached: boolean; windowsHide: boolean } {
  const platform = opts.platform ?? process.platform;
  const cwd = opts.cwd ?? os.homedir();
  if (platform === 'win32') {

    return opts.fdStdio
      ? { cwd, detached: true, windowsHide: true }
      : { cwd, detached: false, windowsHide: true };
  }
  return { cwd, detached: true, windowsHide: false };
}

export function childExitCode(status: number | null, signal: NodeJS.Signals | null): number {
  if (status != null) return status;
  return signal ? 128 + (os.constants.signals[signal] ?? 0) : 1;
}

const EXIT_POLL_MS = 50;

export function hasExited(pid: number): boolean {
  if (!isAlive(pid)) return true;
  if (process.platform === 'win32') return false;
  try {
    const state = execFileSync('ps', ['-o', 'state=', '-p', String(pid)], { encoding: 'utf-8' }).trim();
    return state.startsWith('Z');
  } catch (err: any) {
    if (err?.code === 'ENOENT' && err?.syscall === 'spawnSync ps') return false;
    const out = String(err?.stdout ?? '').trim();
    const errOut = String(err?.stderr ?? '').trim();
    if (err?.status === 1 && out === '' && errOut === '') return true;
    return false;
  }
}

export function waitForExit(pid: number, timeoutMs: number): boolean {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (hasExited(pid)) return true;
    if (Date.now() >= deadline) return false;
    sleepSync(EXIT_POLL_MS);
  }
}

export function isAlive(pid: number): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const startTimeByPid = new Map<number, string | null>();

export function captureProcessStartTime(pid: number, opts: { fresh?: boolean } = {}): string | null {

  if (!Number.isInteger(pid) || pid <= 0) return null;
  const cached = startTimeByPid.get(pid);
  if (!opts.fresh && cached !== undefined) return cached;
  const value = readProcessStartTime(pid);
  startTimeByPid.set(pid, value);
  return value;
}

function readProcessStartTime(pid: number): string | null {
  try {
    if (process.platform === 'win32') {
      const out = execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CreationDate.ToFileTimeUtc()`,
        ],
        { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 5000 },
      );
      const trimmed = out.trim();
      return trimmed.length > 0 ? trimmed : null;
    }
    if (process.platform === 'linux') {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf-8');
      const lastParen = stat.lastIndexOf(')');
      if (lastParen < 0) return null;
      const fields = stat.slice(lastParen + 2).split(' ');
      return fields[19] || null;
    }
    const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    });
    const trimmed = out.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}
