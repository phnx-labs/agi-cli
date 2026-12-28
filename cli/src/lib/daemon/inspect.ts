import * as fs from 'fs';
import * as path from 'path';
import { findSurvivingStateDirDaemons, getDaemonStatus, isDaemonAutostartCircuitOpen } from './daemon.js';
import { listDaemonRunProcesses } from './leaked-daemons.js';
import { isDaemonEnabled } from '../device-config.js';
import { readSubsystemHealth, SUBSYSTEM_DAEMON_START, type SubsystemHealth } from '../daemon-health.js';

export interface DaemonProcess {
  pid: number;
  entry: string | null;
  version: string | null;
  entryMissing: boolean | null;
  uid: number | null;
}

function entryAbsent(p: string): boolean | null {
  try {
    return fs.statSync(p, { throwIfNoEntry: false }) === undefined;
  } catch {
    return null;
  }
}

export function entryIsGone(p: DaemonProcess): boolean {
  return p.entry !== null && path.isAbsolute(p.entry) && p.entryMissing === true;
}

export function staleDaemons(
  processes: DaemonProcess[],
  ownerPid: number | null,
  registered: Set<number>,
): { actionable: DaemonProcess[]; visible: DaemonProcess[] } {
  const isOurs = (p: DaemonProcess) => p.pid === ownerPid || registered.has(p.pid);
  const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
  const gone = processes.filter(entryIsGone);
  return {
    actionable: gone.filter(isOurs),
    visible: gone.filter((p) => isOurs(p) || (myUid !== null && p.uid === myUid)),
  };
}

function processCwd(pid: number): string | null {
  try { return fs.realpathSync(`/proc/${pid}/cwd`); } catch { return null; }
}

function resolveVersionNear(entryPath: string, pid: number): string | null {
  let resolved = entryPath;
  if (!path.isAbsolute(resolved)) {
    const cwd = processCwd(pid);
    if (!cwd) return null;
    resolved = path.join(cwd, resolved);
  }
  try { resolved = fs.realpathSync(resolved); } catch {  }
  let dir = path.dirname(resolved);
  for (let i = 0; i < 6; i++) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf-8'));
      if (typeof pkg.version === 'string') return pkg.version;
    } catch {  }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

export function scanDaemonProcesses(): DaemonProcess[] {
  return listDaemonRunProcesses().map((p) => {
    const entry = p.tokens.length >= 2 ? p.tokens[p.tokens.length - 2] : null;
    return {
      pid: p.pid,
      entry,
      version: entry ? resolveVersionNear(entry, p.pid) : null,
      entryMissing: entry ? entryAbsent(entry) : false,
      uid: p.uid,
    };
  });
}

export function registryScopedDuplicates(processes: DaemonProcess[], ownerPid: number | null): DaemonProcess[] {
  const exclude = new Set<number>();
  if (ownerPid) exclude.add(ownerPid);
  const registered = new Set(findSurvivingStateDirDaemons(exclude));
  return processes.filter((p) => registered.has(p.pid));
}

export interface SecretsBrokerHealth {
  reachable: boolean;
  fileBacked: boolean;
  socketPath: string | null;
  heldBundles: number | null;
  record: SubsystemHealth | null;
}

export async function probeSecretsBroker(): Promise<SecretsBrokerHealth> {
  const { agentPing, agentStatus, keychainUsesFileFallback } = await import('../secrets-client.js');
  try {
    const ping = await agentPing();
    if (ping.reachable) {
      const entries = await agentStatus();
      return { reachable: true, fileBacked: false, socketPath: null, heldBundles: entries.length, record: null };
    }
  } catch {  }
  let fileBacked = false;
  try { fileBacked = await keychainUsesFileFallback(); } catch {  }
  return { reachable: false, fileBacked, socketPath: null, heldBundles: null, record: null };
}

export interface DaemonProblem {
  message: string;
  remediation: string;
}

export async function collectDaemonProblems(): Promise<DaemonProblem[]> {
  const status = getDaemonStatus();
  const problems: DaemonProblem[] = [];

  if (!status.running && isDaemonEnabled()) {
    problems.push({ message: 'agents daemon is not running', remediation: 'agents daemon start' });
  }

  const startHealth = readSubsystemHealth(SUBSYSTEM_DAEMON_START);
  if (isDaemonAutostartCircuitOpen()) {
    problems.push({
      message: `daemon auto-start is off after ${startHealth?.consecutiveFailures ?? 0} consecutive starts that never reported healthy: ${startHealth?.lastError ?? 'no reason recorded'}`,
      remediation: 'fix the cause, then agents daemon start',
    });
  } else if (!status.running && startHealth && startHealth.consecutiveFailures > 0) {
    problems.push({
      message: `daemon start has ${startHealth.consecutiveFailures} consecutive failure(s): ${startHealth.lastError}`,
      remediation: 'agents daemon logs --level error',
    });
  }

  const processes = scanDaemonProcesses();
  const duplicates = registryScopedDuplicates(processes, status.pid);
  if (duplicates.length > 0) {
    problems.push({
      message: `${duplicates.length} duplicate daemon process(es) running: ${duplicates.map((d) => d.pid).join(', ')}`,
      remediation: `kill ${duplicates.map((d) => d.pid).join(' ')}`,
    });
  }

  for (const p of staleDaemons(processes, status.pid, new Set(findSurvivingStateDirDaemons(new Set()))).actionable) {
    const own = status.pid !== null && p.pid === status.pid;
    problems.push({
      message: `daemon pid ${p.pid} runs code deleted from disk (${p.entry})`,
      remediation: own ? 'agents daemon restart' : `kill ${p.pid}`,
    });
  }

  const secrets = await probeSecretsBroker();
  if (!secrets.reachable && !secrets.fileBacked) {
    problems.push({ message: 'secrets broker is unreachable', remediation: 'secrets start' });
  }
  return problems;
}
