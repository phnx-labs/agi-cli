import * as fs from 'fs';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { machineId } from './machine-id.js';

type ShellHarness = 'opencode' | 'claude' | 'codex';

export const HARNESS_SESSION_VARS: Readonly<Record<ShellHarness, readonly string[]>> = {
  opencode: ['OPENCODE_SESSION_ID'],
  claude: ['CLAUDE_CODE_SESSION_ID', 'CLAUDE_SESSION_ID'],
  codex: ['CODEX_THREAD_ID'],
};

export interface ProcessInfo {
  ppid?: number;
  comm?: string;
}

export interface ProcessProbe {
  startPid?: number;
  readProcess?: (pid: number) => ProcessInfo | undefined;
}

export interface AgentSession {
  sessionId: string;
  agent?: string;
  harness?: ShellHarness;
  source: 'launch' | 'harness';
}

export function currentAgentSession(env: NodeJS.ProcessEnv = process.env, probe: ProcessProbe = {}): AgentSession | undefined {
  const shells = (Object.keys(HARNESS_SESSION_VARS) as ShellHarness[]).flatMap((harness) => {
    const sessionId = HARNESS_SESSION_VARS[harness].map((key) => env[key]?.trim()).find(Boolean);
    return sessionId ? [{ harness, sessionId }] : [];
  });
  const innermost = shells.length > 1 ? nearestShell(shells, env, probe) : shells[0];
  const launched = env.AGENT_SESSION_ID?.trim() || env.AGENTS_SESSION_ID?.trim();
  const launchedAgent = env.AGENTS_AGENT_NAME?.trim() || undefined;
  const launchIsInnermost = !innermost
    || (innermost.harness !== 'opencode' && (!launchedAgent || launchedAgent === innermost.harness));
  if (launched && launchIsInnermost) {
    return { sessionId: launched, agent: launchedAgent, harness: innermost?.harness, source: 'launch' };
  }
  return innermost && { ...innermost, agent: innermost.harness, source: 'harness' };
}

const nearestShellMemo = new Map<string, ShellHarness | null>();

function nearestShell<T extends { harness: ShellHarness }>(shells: T[], env: NodeJS.ProcessEnv, probe: ProcessProbe): T | undefined {
  const claudePid = Number(env.CLAUDE_PID) || undefined;
  const memoKey = probe.readProcess || probe.startPid ? undefined : `${claudePid}:${shells.map((s) => s.harness).join(',')}`;
  const memo = memoKey ? nearestShellMemo.get(memoKey) : undefined;
  if (memo !== undefined) return shells.find((s) => s.harness === memo);
  const read = probe.readProcess ?? readProcessInfo;
  let found: ShellHarness | undefined;
  let pid: number | undefined = probe.startPid ?? process.pid;
  const seen = new Set<number>();
  for (let hops = 0; !found && pid && pid > 1 && !seen.has(pid) && hops < 32; hops++) {
    seen.add(pid);
    const info = read(pid);
    const kind = pid === claudePid ? 'claude' : harnessOfComm(info?.comm);
    if (kind && shells.some((s) => s.harness === kind)) found = kind;
    pid = info?.ppid;
  }
  const nearest = shells.find((s) => s.harness === found) ?? shells[0];
  if (memoKey) nearestShellMemo.set(memoKey, nearest.harness);
  return nearest;
}

function harnessOfComm(comm: string | undefined): ShellHarness | undefined {
  if (!comm) return undefined;
  const name = path.basename(comm.trim()).replace(/\.exe$/i, '').toLowerCase();
  return Object.hasOwn(HARNESS_SESSION_VARS, name) ? name as ShellHarness : undefined;
}

export function readProcessInfo(pid: number): ProcessInfo | undefined {
  if (!Number.isInteger(pid) || pid <= 1) return undefined;
  if (process.platform === 'linux') {
    try {
      const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
      const ppid = Number(status.match(/^PPid:\s*(\d+)/m)?.[1]);
      return { ppid: ppid > 0 ? ppid : undefined, comm: status.match(/^Name:\s*(.+)$/m)?.[1] };
    } catch {
      return undefined;
    }
  }
  processTable ??= parseProcessTable(spawnSync('ps', ['-A', '-o', 'pid=,ppid=,comm='], { encoding: 'utf8', timeout: 2000 }).stdout ?? '');
  return processTable.get(pid);
}

let processTable: Map<number, ProcessInfo> | undefined;

export function parseProcessTable(psOutput: string): Map<number, ProcessInfo> {
  const table = new Map<number, ProcessInfo>();
  for (const line of psOutput.split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/);
    if (m) table.set(Number(m[1]), { ppid: Number(m[2]) > 0 ? Number(m[2]) : undefined, comm: m[3] });
  }
  return table;
}

export function launchIdentityEnv(env: NodeJS.ProcessEnv = process.env, probe: ProcessProbe = {}): Record<string, string> {
  const result: Record<string, string> = {};
  const terminal = env.AGENT_TERMINAL_ID?.trim();
  const nested = env.AGENTS_RUNTIME === 'terminal' || env.AGENTS_RUNTIME === 'headless' || env.AGENTS_RUNTIME === 'teams';
  if (terminal && !nested) result.AGENT_TERMINAL_ID = terminal;
  const inheritedTerminal = env.AGENTS_ORIGIN_TERMINAL_ID?.trim();
  const originTerminal = inheritedTerminal || terminal;
  if (originTerminal) {
    result.AGENTS_ORIGIN_TERMINAL_ID = originTerminal;
    result.AGENTS_ORIGIN_DEVICE = (inheritedTerminal && env.AGENTS_ORIGIN_DEVICE?.trim()) || machineId();
  }
  const parentLaunch = nested ? env.AGENT_LAUNCH_ID : env.AGENTS_PARENT_LAUNCH_ID;
  const parentSession = nested
    ? currentAgentSession(env, probe)?.sessionId
    : env.AGENTS_PARENT_SESSION_ID;
  if (parentLaunch) result.AGENTS_PARENT_LAUNCH_ID = parentLaunch;
  if (parentSession) result.AGENTS_PARENT_SESSION_ID = parentSession;
  return result;
}

export interface LaunchOrigin {
  device: string;
  terminalId: string;
}

export function launchOrigin(identity: Record<string, string> = launchIdentityEnv()): LaunchOrigin | undefined {
  const device = identity.AGENTS_ORIGIN_DEVICE;
  const terminalId = identity.AGENTS_ORIGIN_TERMINAL_ID;
  return device && terminalId && identity.AGENT_TERMINAL_ID ? { device, terminalId } : undefined;
}

export const LAUNCH_IDENTITY_KEYS = [
  'AGENT_TERMINAL_ID', 'AGENT_SESSION_ID', 'AGENTS_SESSION_ID', 'AGENTS_MAILBOX_DIR',
  'AGENT_LAUNCH_ID', 'AGENTS_PARENT_SESSION_ID', 'AGENTS_PARENT_LAUNCH_ID', 'AGENTS_ORIGIN_TERMINAL_ID',
  'AGENTS_ORIGIN_DEVICE',
] as const;
