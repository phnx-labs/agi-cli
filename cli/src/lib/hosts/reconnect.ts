import * as os from 'node:os';
import { sshExec, sshStream, shellQuote, SSH_CONN_FAILURE_CODE } from '../ssh-exec.js';
import { hostIdentityArgs, sshTargetFor, type Host } from './types.js';
import { RUN_AUTO_KEYWORD } from '../types.js';
import { remoteRunShellPrelude } from './dispatch.js';

export const SSH_CONN_FAILURE = SSH_CONN_FAILURE_CODE;

export const REMOTE_EXIT_255_REMAPPED = 254;


// While the host does not answer, the loop never gives up: an outage is the user's VPN or
// a closed laptop, and the agent keeps running remotely. It backs off fast for FAST_PHASE_MS,
// then checks every WAITING_CHECK_MS, and a wake or network change checks at once.
// Only a link that connects and drops again within MIN_HOLD_MS, MAX_FLAPS times in a row, stops.
export const FAST_PHASE_MS = 2 * 60_000;
export const WAITING_CHECK_MS = 60_000;

const BASE_BACKOFF_MS = 2_000;
const MAX_BACKOFF_MS = 30_000;

export const MIN_HOLD_MS = 10_000;
export const MAX_FLAPS = 10;

export interface ReconnectState {
  attempt: number;
  downMs: number;
  flaps: number;
}

export interface ReconnectOutcome {
  code: number;
  connected: boolean;
  heldMs: number;
}

export type ReconnectPhase = 'fast' | 'waiting';

type ReconnectDecision =
  | { action: 'stop'; code: number }
  | { action: 'retry'; waitMs: number; phase: ReconnectPhase; state: ReconnectState };

export function initialReconnectState(): ReconnectState {
  return { attempt: 0, downMs: 0, flaps: 0 };
}

export function backoffMs(attempt: number): number {
  return Math.min(BASE_BACKOFF_MS * 2 ** attempt, MAX_BACKOFF_MS);
}

export function refillsBudget(outcome: ReconnectOutcome): boolean {

  return outcome.connected && outcome.heldMs >= MIN_HOLD_MS;
}

export function reconnectStep(state: ReconnectState, outcome: ReconnectOutcome): ReconnectDecision {
  if (outcome.code !== SSH_CONN_FAILURE) return { action: 'stop', code: outcome.code };
  const productive = refillsBudget(outcome);
  let next = productive ? initialReconnectState() : state;
  if (outcome.connected && !productive) {
    const flaps = state.flaps + 1;
    if (flaps >= MAX_FLAPS) return { action: 'stop', code: SSH_CONN_FAILURE };
    next = { ...state, flaps };
  } else if (!outcome.connected) {
    next = { ...next, flaps: 0 };
  }
  const phase: ReconnectPhase = next.downMs < FAST_PHASE_MS ? 'fast' : 'waiting';
  const waitMs = phase === 'fast' ? backoffMs(next.attempt) : WAITING_CHECK_MS;
  return {
    action: 'retry',
    waitMs,
    phase,
    state: { attempt: next.attempt + 1, downMs: next.downMs + (productive ? 0 : outcome.heldMs) + waitMs, flaps: next.flaps },
  };
}

export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  if (total >= 3600) return `${Math.floor(total / 3600)}h${String(Math.floor((total % 3600) / 60)).padStart(2, '0')}m`;
  const m = Math.floor(total / 60);
  const sec = total % 60;
  return m > 0 ? `${m}m${String(sec).padStart(2, '0')}s` : `${sec}s`;
}

export function reconnectNotice(target: ReconnectTarget, host: string, attempt: number, waitMs: number): string {
  const secs = Math.round(waitMs / 1000);
  const when = secs <= 1 ? 'now' : `in ${secs}s`;
  return `\nConnection to ${host} dropped — reconnecting to ${targetLabel(target)}.`
    + `\n  Reconnecting ${when} · attempt ${attempt} · Ctrl-C to stop\n`;
}

export function waitingNotice(target: ReconnectTarget, host: string): string {
  return `\n${host} is unreachable. Waiting for the network; this tab reattaches to ${targetLabel(target)} on its own.\n`;
}

// Rewritten in place: one line, not one per check, for an outage that lasts hours.
export function waitingStatus(downForMs: number, waitMs: number): string {
  return `\r\x1b[2K  Unreachable ${formatDuration(downForMs)} · next check ${Math.round(waitMs / 1000)}s (sooner on wake) · Ctrl-C to stop`;
}

export const CLEAR_STATUS_LINE = '\r\x1b[2K';

export function unstableNotice(target: ReconnectTarget, host: string): string {
  const secs = Math.round(MIN_HOLD_MS / 1000);
  return `\nGave up reconnecting to ${host}: it kept dropping again within ${secs} seconds of getting back in, ${MAX_FLAPS} times in a row. The agent may still be running there; reconnect once the link is stable:\n${recoveryHint(target, host)}`;
}

export function remoteExitNotice(target: ReconnectTarget, host: string): string {
  return `\nReattach to ${targetLabel(target)} on ${host} ended (not a network drop) — get back in, or check whether it's still live:\n${recoveryHint(target, host)}`;
}

export function interruptedNotice(target: ReconnectTarget, host: string): string {
  return `\nStopped reconnecting to ${targetLabel(target)} on ${host}. Recover it when the link is stable:\n${recoveryHint(target, host)}`;
}

export function wrapRemoteExitCode(cmd: string): string {
  const guarded = `${cmd}; rc=$?; [ "$rc" = "${SSH_CONN_FAILURE}" ] && rc=${REMOTE_EXIT_255_REMAPPED}; exit "$rc"`;
  return `bash -lc ${shellQuote(guarded)}`;
}

export type ReconnectTarget =
  | { kind: 'session'; id: string }
  | { kind: 'launch'; id: string };

function targetLabel(target: ReconnectTarget): string {
  return target.id.slice(0, 8);
}

export function recoveryHint(target: ReconnectTarget, host: string): string {
  if (target.kind === 'session') {
    return `  Session ${target.id}\n  Resume:  agents run auto --resume ${target.id}\n`;
  }
  return `  Launch ${target.id}\n  agents ssh ${host} 'agents ps focus --launch-id ${target.id} --local'\n`
    + `  or pick it:  agents ps\n`;
}

export function connectionEndedNotice(
  target: ReconnectTarget,
  host: string,
  opts: { dropped?: boolean } = {},
): string {
  const verb = opts.dropped ? 'dropped' : 'closed';
  return `\nConnection to ${host} ${verb}.\n${recoveryHint(target, host)}`;
}

export function connectionStartedNotice(target: ReconnectTarget, host: string): string | undefined {
  if (target.kind !== 'session') return undefined;
  return `Session ${target.id} on ${host}\n  Resume later:  agents run auto --resume ${target.id}\n`;
}

export function startConnectionTarget(opts: {
  agent: string;
  hostSessionId?: string;
  resumeId?: string;
}): ReconnectTarget | undefined {
  if (opts.agent === RUN_AUTO_KEYWORD) return undefined;
  const id = opts.hostSessionId ?? opts.resumeId;
  return id ? { kind: 'session', id } : undefined;
}

export function afterInteractiveRemoteExit(opts: {
  target?: ReconnectTarget;
  host: string;
  exitCode: number;
  willReconnect: boolean;
}): { reconnect: boolean; notice: string | undefined } {
  if (!opts.target) return { reconnect: false, notice: undefined };
  if (opts.willReconnect) return { reconnect: true, notice: undefined };
  return {
    reconnect: false,
    notice: connectionEndedNotice(opts.target, opts.host, {
      dropped: opts.exitCode === SSH_CONN_FAILURE,
    }),
  };
}

interface ReconnectTargetInputs {
  agent: string;
  sessionId?: string;
  resolvedId?: string;
  resumeId?: string;
  launchId?: string;
}

export function pickReconnectTarget(inputs: ReconnectTargetInputs): ReconnectTarget | undefined {

  const { agent, sessionId, resolvedId, resumeId, launchId } = inputs;
  const preferred = agent === RUN_AUTO_KEYWORD
    ? resolvedId ?? sessionId
    : sessionId ?? resolvedId;
  const id = preferred ?? resumeId;
  if (id) return { kind: 'session', id };
  return launchId ? { kind: 'launch', id: launchId } : undefined;
}

export function reattachRemoteCommand(target: ReconnectTarget, agent: string): string {
  const selector = target.kind === 'launch'
    ? ['--launch-id', target.id]
    : [target.id];
  const inner = ['agents', 'ps', 'focus', ...selector, '--local', '--reconnect-reattach']
    .map(shellQuote)
    .join(' ');
  return wrapRemoteExitCode(`${remoteRunShellPrelude(agent)}${inner}`);
}

export function reattachRemoteSession(host: Host, target: ReconnectTarget, agent: string): ReconnectOutcome {
  const sshTarget = sshTargetFor(host);
  const extraSshArgs = hostIdentityArgs(host);
  const probe = sshExec(sshTarget, 'true', { multiplex: false, extraSshArgs });
  if (probe.code !== 0) return { code: SSH_CONN_FAILURE, connected: false, heldMs: 0 };
  const startedAt = Date.now();
  const code = sshStream(sshTarget, reattachRemoteCommand(target, agent), { tty: true, extraSshArgs });
  return { code, connected: true, heldMs: Date.now() - startedAt };
}

export function networkFingerprint(ifaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces()): string {
  return Object.entries(ifaces)
    .flatMap(([name, list]) => (list ?? []).filter((a) => !a.internal).map((a) => `${name}/${a.address}`))
    .sort()
    .join(',');
}

const WAKE_POLL_MS = 2_000;
const WAKE_SKEW_MS = 10_000;

// Monotonic timers stop while a laptop sleeps; the wall clock does not. A tick that sees the
// wall clock jump past the poll interval means the machine just woke.
export function shouldCheckNow(opts: { sinceLastTickMs: number; fingerprintBefore: string; fingerprintNow: string }): boolean {
  return opts.sinceLastTickMs > WAKE_POLL_MS + WAKE_SKEW_MS || opts.fingerprintBefore !== opts.fingerprintNow;
}

async function waitOrInterrupt(ms: number): Promise<'elapsed' | 'interrupted'> {
  return new Promise((resolve) => {
    let done = false;
    let lastTick = Date.now();
    const fingerprint = networkFingerprint();
    const finish = (how: 'elapsed' | 'interrupted') => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearInterval(poll);
      process.removeListener('SIGINT', onSigint);
      resolve(how);
    };
    const onSigint = () => finish('interrupted');
    const timer = setTimeout(() => finish('elapsed'), ms);
    const poll = setInterval(() => {
      const now = Date.now();
      if (shouldCheckNow({ sinceLastTickMs: now - lastTick, fingerprintBefore: fingerprint, fingerprintNow: networkFingerprint() })) {
        finish('elapsed');
      }
      lastTick = now;
    }, WAKE_POLL_MS);
    process.on('SIGINT', onSigint);
  });
}

interface ReconnectLoopOpts {
  hostName: string;
  target: ReconnectTarget;
  initialExit: number;
  reattach: () => ReconnectOutcome;
  wait?: (ms: number) => Promise<'elapsed' | 'interrupted'>;
  write?: (s: string) => void;
  now?: () => number;
}

export async function reconnectInteractiveSession(opts: ReconnectLoopOpts): Promise<number> {
  const write = opts.write ?? ((s: string) => process.stderr.write(s));
  const wait = opts.wait ?? waitOrInterrupt;
  const now = opts.now ?? Date.now;

  let state = initialReconnectState();
  let outcome: ReconnectOutcome = { code: opts.initialExit, connected: true, heldMs: MIN_HOLD_MS };
  let droppedAt = now();
  let waitingShown = false;
  let statusPending = false;
  const clearStatus = () => {
    if (statusPending) write(CLEAR_STATUS_LINE);
    statusPending = false;
  };
  for (;;) {
    if (refillsBudget(outcome)) {
      droppedAt = now();
      waitingShown = false;
    }
    const decision = reconnectStep(state, outcome);
    if (decision.action === 'stop') {
      clearStatus();
      if (decision.code === SSH_CONN_FAILURE) {
        write(unstableNotice(opts.target, opts.hostName));
      } else if (decision.code === REMOTE_EXIT_255_REMAPPED) {
        write(remoteExitNotice(opts.target, opts.hostName));
      } else {
        write(connectionEndedNotice(opts.target, opts.hostName));
      }
      return decision.code;
    }
    if (decision.phase === 'fast') {
      write(reconnectNotice(opts.target, opts.hostName, decision.state.attempt, decision.waitMs));
    } else {
      if (!waitingShown) write(waitingNotice(opts.target, opts.hostName));
      waitingShown = true;
      write(waitingStatus(now() - droppedAt, decision.waitMs));
      statusPending = true;
    }
    if (await wait(decision.waitMs) === 'interrupted') {
      clearStatus();
      write(interruptedNotice(opts.target, opts.hostName));
      return 130;
    }
    clearStatus();
    state = decision.state;
    outcome = opts.reattach();
  }
}
