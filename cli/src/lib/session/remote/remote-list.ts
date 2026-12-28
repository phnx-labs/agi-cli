import { spawn, spawnSync } from 'child_process';
import chalk from 'chalk';
import {
  SSH_OPTS,
  controlOpts,
  sshExec,
  assertValidSshTarget,
  shellQuote,
  SSH_CONN_FAILURE_CODE,
  SSH_CONNECT_TIMEOUT_MS,
  saveLocalTerminal,
  restoreLocalTerminal,
  REMOTE_STDOUT_MAX_BYTES,
  RemoteUtf8Accumulator,
} from '../../ssh-exec.js';
import { connectionEndedNotice, MIN_HOLD_MS } from '../../hosts/reconnect.js';
import { recordRemoteAttach, endRemoteAttach, markRemoteAttachReconnecting } from '../../hosts/session-index.js';
import { sshTargetFor } from '../../devices/connect.js';
import { resolveDeviceProfile } from '../../devices/resolve-profile.js';
import { loadDevices, type DeviceProfile } from '../../devices/registry.js';
import { remoteShellFor, buildWindowsAgentsCommand, stripClixml } from '../../hosts/remote-cmd.js';
import { gatherRemoteAgentsJson, remoteAgentsJsonCommand, type RemoteAgentsJsonParseResult } from '../../remote-agents-json.js';
import type { RemoteToolBin } from '../../hosts/remote-cmd.js';
import { normalizeHost } from '../sync/config.js';
import { NO_FANOUT_ENV } from '../remote-active.js';
import { terminalWidth } from '../../text/width.js';
import { sanitizeForTerminal } from '../../redact.js';
import type { SessionMeta } from '@phnx-labs/sessions-cli/reader';
import { PEER_HOP_ENV } from '../../types.js';
import { markAgentStarted } from '../../launch-log.js';

export function remoteListCommand(forwardedArgs: string[], os?: string): string {
  if (remoteShellFor(os) === 'powershell') {
    return buildWindowsAgentsCommand({
      args: forwardedArgs,
      env: { [NO_FANOUT_ENV]: '1' },
    });
  }
  const inner = [`${NO_FANOUT_ENV}=1`, 'agents', ...forwardedArgs].map((t, i) =>
    i === 0 ? t : shellQuote(t),
  ).join(' ');
  return `bash -lc ${shellQuote(inner)}`;
}

const SAFE_RESOLVER_KEYS = new Set([
  'id', 'shortId', 'agent', 'origin', 'timestamp', 'lastActivity', 'project',
  'version', 'harness', 'mode', 'label', 'topic', 'machine',
]);

function isSafeResolverRow(value: Record<string, unknown>): boolean {
  if (typeof value.id !== 'string' || typeof value.shortId !== 'string'
    || typeof value.agent !== 'string' || typeof value.timestamp !== 'string') return false;
  return Object.entries(value).every(([key, field]) => SAFE_RESOLVER_KEYS.has(key)
    && (field === null || typeof field === 'string'));
}

function cleanResolverRow(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).map(([key, field]) => [key, typeof field === 'string' ? sanitizeForTerminal(field) : field]));
}

export function parseRemoteListPayload(stdout: string, machine: string, safeResolver = false): {
  items: SessionMeta[];
  valid: boolean;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripClixml(stdout));
  } catch {
    return { items: [], valid: false };
  }
  if (!Array.isArray(parsed)) return { items: [], valid: false };
  const out: SessionMeta[] = [];
  for (const x of parsed) {
    if (!x || typeof x !== 'object' || Array.isArray(x)) return { items: [], valid: false };
    if (safeResolver && !isSafeResolverRow(x as Record<string, unknown>)) {
      return { items: [], valid: false };
    }
    const row = safeResolver ? cleanResolverRow(x as Record<string, unknown>) : x;
    out.push({ ...(row as SessionMeta), machine, _remote: true });
  }
  return { items: out, valid: true };
}

export function sshCapture(
  target: string,
  remoteCmd: string,
  timeoutMs: number,
  options: { multiplex?: boolean; port?: number; hostKeyOpts?: string[] } = {},
): Promise<{ code: number | null; stdout: string }> {
  assertValidSshTarget(target);
  return new Promise((resolve) => {
    const args = [
      ...(options.hostKeyOpts ?? []),
      ...SSH_OPTS,
      ...(options.multiplex === false ? [] : controlOpts()),
      ...(options.port === undefined ? [] : ['-p', String(options.port)]),
      target,
      remoteCmd,
    ];
    const child = spawn('ssh', args, { stdio: ['ignore', 'pipe', 'ignore'] });
    const decoded = new RemoteUtf8Accumulator();
    let stdoutBytes = 0;
    let settled = false;
    const done = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = code === null ? decoded.current() : decoded.end();
      resolve({ code, stdout });
    };
    const timer = setTimeout(() => { child.kill('SIGKILL'); done(null); }, timeoutMs);
    child.stdout.on('data', (d: Buffer) => {
      if (stdoutBytes + d.byteLength > REMOTE_STDOUT_MAX_BYTES) {
        child.kill('SIGKILL');
        done(null);
        return;
      }
      stdoutBytes += d.byteLength;
      decoded.write(d);
    });
    child.on('error', () => done(null));
    child.on('close', (code) => done(code));
  });
}

interface RemoteListResult {
  sessions: SessionMeta[];
  deviceCount: number;
  unreachable: string[];
}

interface GatherRemoteListOptions {
  isDefinitive?: (session: SessionMeta, machine: string) => boolean;
  timeoutMs?: number;
  bin?: RemoteToolBin;
}

export async function gatherRemoteList(
  forwardedArgs: string[],
  hosts?: string[],
  opts?: GatherRemoteListOptions,
): Promise<RemoteListResult> {
  const safeResolver = forwardedArgs[0] === 'ps' && forwardedArgs[1] === 'resolve';
  const result = await gatherRemoteAgentsJson<SessionMeta>({
    args: forwardedArgs,
    bin: opts?.bin,
    noFanoutEnv: NO_FANOUT_ENV,
    hosts,
    timeoutMs: opts?.timeoutMs,
    earlyExit: opts?.isDefinitive ? { isDefinitive: opts.isDefinitive } : undefined,
    parse: (stdout, machine): RemoteAgentsJsonParseResult<SessionMeta> =>
      parseRemoteListPayload(stdout, machine, safeResolver),
  });
  return {
    sessions: result.items,
    deviceCount: result.deviceCount,
    unreachable: [
      ...(result.discoveryFailed ? ['device registry'] : []),
      ...result.skipped,
      ...result.parseFailed,
    ],
  };
}

export async function resolvePeerTarget(machine: string): Promise<{ target: string; os?: string } | undefined> {
  let reg: Record<string, DeviceProfile>;
  try {
    reg = await loadDevices();
  } catch {
    return undefined;
  }
  for (const d of Object.values(reg)) {
    if (normalizeHost(d.name) !== machine) continue;
    try {
      return { target: sshTargetFor(d), os: resolveDeviceProfile(d).platform };
    } catch {
      return undefined;
    }
  }
  return undefined;
}

const PEER_PREVIEW_TIMEOUT_MS = 15_000;

export type PeerSessionsJson =
  | { ok: true; value: unknown }
  | { ok: false; reason: 'no-target' | 'no-answer' | 'invalid-json' };

async function peerSessionsJson(args: string[], machine: string, timeoutMs: number): Promise<PeerSessionsJson> {
  const peer = await resolvePeerTarget(machine);
  if (!peer) return { ok: false, reason: 'no-target' };
  const capture = await sshCapture(peer.target, remoteAgentsJsonCommand(args, NO_FANOUT_ENV, peer.os, 'sessions'), timeoutMs);
  if (capture.code !== 0) return { ok: false, reason: 'no-answer' };
  try {
    return { ok: true, value: JSON.parse(stripClixml(capture.stdout)) };
  } catch {
    return { ok: false, reason: 'invalid-json' };
  }
}

function plainObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export async function fetchPeerPreviewDigest(
  sessionId: string,
  machine: string,
  timeoutMs = PEER_PREVIEW_TIMEOUT_MS,
): Promise<Record<string, unknown> | undefined> {
  const read = await peerSessionsJson(['preview', sessionId, '--local', '--json'], machine, timeoutMs);
  return read.ok ? plainObject(read.value) : undefined;
}

export async function fetchPeerSessionRow(
  sessionId: string,
  machine: string,
  timeoutMs = PEER_PREVIEW_TIMEOUT_MS,
): Promise<Record<string, unknown> | undefined> {
  const read = await peerSessionsJson([sessionId, '--json', '--local'], machine, timeoutMs);
  if (!read.ok || !Array.isArray(read.value)) return undefined;
  return read.value.map(plainObject).find((row) => row?.id === sessionId);
}

const PEER_PROBE_TIMEOUT_MS = 15_000;

export type PeerHopOutcome = 'ok' | 'unreachable' | 'failed';

export function peerHopOutcome(code: number | null, hostAnswers: () => boolean, oneShot = false): PeerHopOutcome {
  if (code === null) return 'unreachable';
  if (code === 0) return 'ok';
  if (code !== SSH_CONN_FAILURE_CODE) return oneShot ? 'failed' : 'ok';
  if (!hostAnswers()) return 'unreachable';
  return oneShot ? 'failed' : 'ok';
}

export function peerAnswers(target: string): boolean {
  return sshExec(target, 'true', { multiplex: false, timeoutMs: PEER_PROBE_TIMEOUT_MS }).code === 0;
}

export function peerHopCloseNotice(
  opts: { tty?: boolean; sessionId?: string },
  machine: string,
  code: number | null,
): string | undefined {
  if (!opts.tty || !opts.sessionId) return undefined;
  return connectionEndedNotice(
    { kind: 'session', id: opts.sessionId },
    machine,
    { dropped: code === SSH_CONN_FAILURE_CODE },
  );
}


export function quietLoginShell(inner: string): string {
  const log = '"$HOME/.agents/.cache/logs/peer-login.log"';
  const login = [
    'mkdir -p "$HOME/.agents/.cache/logs"',
    `exec 3>&1 4>&2 >>${log} 2>&1`,
    '[ -r /etc/profile ] && . /etc/profile',
    'for f in "$HOME/.bash_profile" "$HOME/.bash_login" "$HOME/.profile"; do if [ -r "$f" ]; then . "$f"; break; fi; done',
    'exec 1>&3 2>&4 3>&- 4>&-',
  ].join('; ');
  return `bash -c ${shellQuote(`${login}; ${inner}`)}`;
}

export function hopOutlastedConnect(heldMs: number): boolean {
  return heldMs >= SSH_CONNECT_TIMEOUT_MS + MIN_HOLD_MS;
}

async function withRestoredTerminal(hop: () => Promise<number | null>): Promise<number | null> {
  const saved = saveLocalTerminal();
  const code = await hop();
  restoreLocalTerminal(saved, { drainStdin: code === null || code === SSH_CONN_FAILURE_CODE });
  return code;
}

function spawnHop(sshArgs: string[]): Promise<number | null> {
  return new Promise((resolve) => {
    const child = spawn('ssh', sshArgs, { stdio: 'inherit' });
    child.on('error', () => resolve(null));
    child.on('close', (code) => resolve(code));
  });
}

export async function runOnPeer(
  args: string[],
  machine: string,
  opts: { tty?: boolean; env?: Record<string, string>; sessionId?: string; agent?: string } = {},
): Promise<PeerHopOutcome | 'no-target'> {
  const peer = await resolvePeerTarget(machine);
  if (!peer) return 'no-target';
  assertValidSshTarget(peer.target);

  const cols = terminalWidth();
  const env: Record<string, string> = {
    ...(cols > 0 ? { COLUMNS: String(cols) } : {}),
    [PEER_HOP_ENV]: '1',
    ...opts.env,
  };
  const assignments = Object.entries(env).map(([k, v]) => `${k}=${shellQuote(v)}`);
  const invocation = assignments.concat(['agents', ...args].map(shellQuote)).join(' ');
  const remoteCmd = remoteShellFor(peer.os) === 'powershell'
    ? buildWindowsAgentsCommand({ args, env: assignments.length ? env : undefined, remapExit255: true })
    : quietLoginShell(`${invocation}; agents_rc=$?; if [ "$agents_rc" -eq 255 ]; then exit 254; fi; exit "$agents_rc"`);

  const sshArgs = [...SSH_OPTS, ...(opts.tty ? [] : controlOpts())];
  if (opts.tty) sshArgs.push('-tt');
  sshArgs.push(peer.target, remoteCmd);

  if (opts.tty) markAgentStarted();
  if (opts.tty && opts.sessionId) recordRemoteAttach({ sessionId: opts.sessionId, host: machine, agent: opts.agent, cwd: process.cwd() });
  const hopStartedAt = Date.now();
  const code = opts.tty ? await withRestoredTerminal(() => spawnHop(sshArgs)) : await spawnHop(sshArgs);
  const hopHeldMs = Date.now() - hopStartedAt;
  if (code === null) {
    process.stderr.write(chalk.red(`Failed to reach ${machine}: ssh failed to launch\n`));
    return 'unreachable';
  }
  if (code === SSH_CONN_FAILURE_CODE && opts.tty && opts.sessionId
    && (hopOutlastedConnect(hopHeldMs) || peerAnswers(peer.target))) {
    const { reconnectInteractiveSession } = await import('../../hosts/reconnect.js');
    const rc = await reconnectInteractiveSession({
      hostName: machine,
      target: { kind: 'session', id: opts.sessionId },
      initialExit: code,
      onReconnecting: (sinceMs) => markRemoteAttachReconnecting(opts.sessionId!, sinceMs),
      reattach: (onConnected) => {
        if (!peerAnswers(peer.target)) return { code: SSH_CONN_FAILURE_CODE, connected: false, heldMs: 0 };
        onConnected();
        const startedAt = Date.now();
        const saved = saveLocalTerminal();
        const res = spawnSync('ssh', sshArgs, { stdio: 'inherit' });
        const status = res.status ?? SSH_CONN_FAILURE_CODE;
        restoreLocalTerminal(saved, { drainStdin: status === SSH_CONN_FAILURE_CODE });
        return { code: status, connected: true, heldMs: Date.now() - startedAt };
      },
    });
    endRemoteAttach(opts.sessionId, rc);
    return rc === SSH_CONN_FAILURE_CODE && !peerAnswers(peer.target) ? 'unreachable' : 'ok';
  }
  if (opts.tty && opts.sessionId) endRemoteAttach(opts.sessionId, code);
  const notice = peerHopCloseNotice(opts, machine, code);
  if (notice) process.stderr.write(notice);
  return peerHopOutcome(code, () => peerAnswers(peer.target), !opts.tty);
}

export function hostToken(h: string): string {
  return normalizeHost(h.split('@').pop() || h);
}

export function shouldIncludeLocal(hosts: string[] | undefined, self: string): boolean {
  if (!hosts || hosts.length === 0) return true;
  return hosts.some(h => hostToken(h) === self);
}

export function remoteHostsToDial(hosts: string[] | undefined, self: string): string[] | undefined {
  if (!hosts || hosts.length === 0) return undefined;
  return hosts.filter(h => hostToken(h) !== self);
}
