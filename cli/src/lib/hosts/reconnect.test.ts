import { describe, expect, test } from 'vitest';
import { execFileSync } from 'node:child_process';
import type { Host } from './types.js';
import {
  reconnectStep,
  refillsBudget,
  backoffMs,
  reconnectNotice,
  waitingNotice,
  waitingStatus,
  shouldCheckNow,
  networkFingerprint,
  unstableNotice,
  remoteExitNotice,
  connectionEndedNotice,
  connectionStartedNotice,
  startConnectionTarget,
  afterInteractiveRemoteExit,
  reconnectInteractiveSession,
  reattachRemoteCommand,
  pickReconnectTarget,
  recoveryHint,
  type ReconnectTarget,
  wrapRemoteExitCode,
  initialReconnectState,
  SSH_CONN_FAILURE,
  FAST_PHASE_MS,
  WAITING_CHECK_MS,
  MAX_FLAPS,
  formatDuration,
  interruptedNotice,
  type ReconnectState,
  MIN_HOLD_MS,
  REMOTE_EXIT_255_REMAPPED,
  type ReconnectOutcome,
} from './reconnect.js';

const HOST = { name: 'zion' } as Host;
const SID = '94c75686-145c-465d-b3f8-a9c0d3a0387c';
const SESSION_TARGET: ReconnectTarget = { kind: 'session', id: SID };
const LAUNCH_ID = 'dcf80180-4679-46ad-ba2f-8ebb83f5b2af';

const heldThenDropped = (): ReconnectOutcome => ({ code: SSH_CONN_FAILURE, connected: true, heldMs: MIN_HOLD_MS });
const unreachable = (): ReconnectOutcome => ({ code: SSH_CONN_FAILURE, connected: false, heldMs: 0 });
const flapped = (): ReconnectOutcome => ({ code: SSH_CONN_FAILURE, connected: true, heldMs: MIN_HOLD_MS - 1 });

describe('reconnectStep — the pure retry decision', () => {
  const st = (attempt: number, downMs = 0, flaps = 0): ReconnectState => ({ attempt, downMs, flaps });

  test('a clean detach (exit 0) stops and surfaces 0 — never reconnects', () => {
    expect(reconnectStep(initialReconnectState(), { code: 0, connected: true, heldMs: MIN_HOLD_MS })).toEqual({
      action: 'stop',
      code: 0,
    });
  });

  test('a real remote exit code (agent ended, non-255) stops and surfaces it', () => {
    expect(reconnectStep(st(0), { code: 1, connected: true, heldMs: MIN_HOLD_MS })).toEqual({ action: 'stop', code: 1 });
    expect(reconnectStep(st(3), { code: 130, connected: false, heldMs: 0 })).toEqual({ action: 'stop', code: 130 });
  });

  test('a 255 drop from an attempt that reconnected AND HELD retries fast and resets the streak', () => {
    expect(reconnectStep(st(0), heldThenDropped())).toMatchObject({ action: 'retry', phase: 'fast', waitMs: 2_000, state: { attempt: 1, downMs: 2_000, flaps: 0 } });
    expect(reconnectStep(st(9, 3 * 3_600_000, 4), heldThenDropped())).toMatchObject({ action: 'retry', phase: 'fast', waitMs: 2_000, state: { attempt: 1, downMs: 2_000, flaps: 0 } });
  });

  test('an unreachable host backs off fast (2s doubling to 30s) for the first two minutes', () => {
    expect(reconnectStep(st(0), unreachable())).toMatchObject({ phase: 'fast', waitMs: 2_000, state: { attempt: 1, downMs: 2_000 } });
    expect(reconnectStep(st(1, 2_000), unreachable())).toMatchObject({ phase: 'fast', waitMs: 4_000, state: { attempt: 2, downMs: 6_000 } });
    expect(reconnectStep(st(4, 30_000), unreachable())).toMatchObject({ phase: 'fast', waitMs: 30_000 });
    expect(reconnectStep(st(7, FAST_PHASE_MS - 1), unreachable())).toMatchObject({ phase: 'fast' });
  });

  test('after two minutes it waits for the network, checking every minute, with no deadline', () => {
    expect(reconnectStep(st(8, FAST_PHASE_MS), unreachable())).toMatchObject({ action: 'retry', phase: 'waiting', waitMs: WAITING_CHECK_MS });
    expect(reconnectStep(st(500, 72 * 3_600_000), unreachable())).toMatchObject({ action: 'retry', phase: 'waiting', waitMs: WAITING_CHECK_MS });
  });

  test('an unreachable check never counts as a flap, and breaks a flap streak', () => {
    expect(reconnectStep(st(3, 14_000, MAX_FLAPS - 1), unreachable())).toMatchObject({ action: 'retry', state: { flaps: 0 } });
  });

  test('agents-cli#1884: an attach that CONNECTED but died inside MIN_HOLD_MS does NOT refill, and MAX_FLAPS in a row stop', () => {
    expect(refillsBudget(flapped())).toBe(false);
    expect(reconnectStep(st(1, 2_000), flapped())).toMatchObject({ action: 'retry', waitMs: 4_000, state: { attempt: 2, flaps: 1 } });
    expect(reconnectStep(st(1, 2_000, MAX_FLAPS - 2), flapped())).toMatchObject({ action: 'retry' });
    expect(reconnectStep(st(1, 2_000, MAX_FLAPS - 1), flapped())).toEqual({ action: 'stop', code: SSH_CONN_FAILURE });
  });

  test('the time a failed attach itself burned counts toward the fast phase', () => {
    const slowFail: ReconnectOutcome = { code: SSH_CONN_FAILURE, connected: true, heldMs: 5_000 };
    expect(reconnectStep(st(1, 10_000), slowFail)).toMatchObject({ state: { downMs: 10_000 + 5_000 + 4_000 } });
  });

  test('MIN_HOLD_MS is the boundary: exactly at the floor refills, one ms under does not', () => {
    expect(refillsBudget({ code: SSH_CONN_FAILURE, connected: true, heldMs: MIN_HOLD_MS })).toBe(true);
    expect(refillsBudget({ code: SSH_CONN_FAILURE, connected: true, heldMs: MIN_HOLD_MS - 1 })).toBe(false);
    expect(refillsBudget({ code: SSH_CONN_FAILURE, connected: false, heldMs: MIN_HOLD_MS * 10 })).toBe(false);
  });
});

describe('shouldCheckNow — a wake or a network change ends the wait early', () => {
  test('a wall-clock jump past the poll interval means the machine slept and woke', () => {
    expect(shouldCheckNow({ sinceLastTickMs: 2_000, fingerprintBefore: 'a', fingerprintNow: 'a' })).toBe(false);
    expect(shouldCheckNow({ sinceLastTickMs: 9_000, fingerprintBefore: 'a', fingerprintNow: 'a' })).toBe(false);
    expect(shouldCheckNow({ sinceLastTickMs: 8 * 3_600_000, fingerprintBefore: 'a', fingerprintNow: 'a' })).toBe(true);
  });

  test('a changed set of interface addresses (VPN up, new Wi-Fi) checks now', () => {
    expect(shouldCheckNow({ sinceLastTickMs: 2_000, fingerprintBefore: 'en0/10.0.0.4', fingerprintNow: 'en0/10.0.0.4,utun4/100.64.0.2' })).toBe(true);
  });

  test('networkFingerprint ignores loopback and is order-independent', () => {
    const v4 = (address: string, internal = false) => ({ address, internal, family: 'IPv4', netmask: '255.255.255.0', mac: '00:00:00:00:00:00', cidr: null }) as import('node:os').NetworkInterfaceInfo;
    const a = networkFingerprint({ lo: [v4('127.0.0.1', true)], en0: [v4('10.0.0.4')], utun4: [v4('100.64.0.2')] });
    const b = networkFingerprint({ utun4: [v4('100.64.0.2')], en0: [v4('10.0.0.4')] });
    expect(a).toBe(b);
    expect(a).not.toContain('127.0.0.1');
    expect(networkFingerprint({ en0: [v4('10.0.0.4')] })).not.toBe(a);
  });
});

describe('formatDuration — a waiting human reads this, not a machine', () => {
  test('minutes and seconds, zero-padded', () => {
    expect(formatDuration(15 * 60_000)).toBe('15m00s');
    expect(formatDuration(14 * 60_000 + 51_000)).toBe('14m51s');
    expect(formatDuration(51_000)).toBe('51s');
    expect(formatDuration(0)).toBe('0s');
    expect(formatDuration(-5)).toBe('0s');
  });

  test('an outage of an hour or more reads in hours and minutes', () => {
    expect(formatDuration(3_600_000)).toBe('1h00m');
    expect(formatDuration(8 * 3_600_000 + 7 * 60_000 + 30_000)).toBe('8h07m');
  });
});

describe('backoffMs — capped exponential', () => {
  test('doubles then caps at 30s', () => {
    expect(backoffMs(0)).toBe(2_000);
    expect(backoffMs(1)).toBe(4_000);
    expect(backoffMs(2)).toBe(8_000);
    expect(backoffMs(3)).toBe(16_000);
    expect(backoffMs(4)).toBe(30_000);
    expect(backoffMs(10)).toBe(30_000);
  });
});

describe('wrapRemoteExitCode — the root-cause fix, exercised with a REAL shell (no mock)', () => {
  const runsBash = process.platform !== 'win32';

  function realBashExitCode(cmd: string): number | undefined {
    try {
      execFileSync('bash', ['-c', wrapRemoteExitCode(cmd)]);
      return 0;
    } catch (e) {
      return (e as { status?: number }).status;
    }
  }

  test.skipIf(!runsBash)('exit codes other than 255 pass through unchanged (0, 1, 42)', () => {
    for (const code of [0, 1, 42]) {
      expect(realBashExitCode(`(exit ${code})`)).toBe(code);
    }
  });

  test.skipIf(!runsBash)('a 255 exit is remapped to REMOTE_EXIT_255_REMAPPED (254), verified via real bash exit status — this is the exact mechanism that let the "attempt 1/6 forever" bug loop', () => {
    expect(realBashExitCode('(exit 255)')).toBe(REMOTE_EXIT_255_REMAPPED);
    expect(REMOTE_EXIT_255_REMAPPED).not.toBe(SSH_CONN_FAILURE);
  });

  test('wraps in bash -lc, matching buildRemoteAgentsInvocation\'s pattern for every other remote dispatch', () => {
    expect(wrapRemoteExitCode('true')).toBe(`bash -lc 'true; rc=$?; [ "$rc" = "255" ] && rc=254; exit "$rc"'`);
  });
});

describe('reattachRemoteCommand — the real remote invocation, exercised through a REAL shell with an argv-echoing "agents" shim (no mock)', () => {
  const runsBash = process.platform !== 'win32';
  const argvShim = `agents() { for a in "$@"; do printf '%s\\n' "$a"; done; }; export -f agents; `;
  const exit255Shim = `agents() { return 255; }; export -f agents; `;

  const INJECTION_SID = "a'b; touch /tmp/PWNED-reconnect-test; #";

  test.skipIf(!runsBash)('argv round-trips through bash -lc even for a session id needing quoting — no injection', () => {
    const res = execFileSync('bash', ['-c', argvShim + reattachRemoteCommand({ kind: 'session', id: INJECTION_SID }, 'claude')], { encoding: 'utf8' });
    expect(res.trimEnd().split('\n')).toEqual(['ps', 'focus', INJECTION_SID, '--local', '--reconnect-reattach']);
  });

  test.skipIf(!runsBash)('a 255 from the wrapped `agents` command comes back as REMOTE_EXIT_255_REMAPPED (254) — exercised end-to-end through reattachRemoteCommand, not just the wrapRemoteExitCode primitive', () => {
    let status: number | undefined;
    try {
      execFileSync('bash', ['-c', exit255Shim + reattachRemoteCommand(SESSION_TARGET, 'claude')]);
      status = 0;
    } catch (e) {
      status = (e as { status?: number }).status;
    }
    expect(status).toBe(REMOTE_EXIT_255_REMAPPED);
    expect(REMOTE_EXIT_255_REMAPPED).not.toBe(SSH_CONN_FAILURE);
    expect(
      reconnectStep(initialReconnectState(), { code: REMOTE_EXIT_255_REMAPPED, connected: true, heldMs: MIN_HOLD_MS }),
    ).toEqual({
      action: 'stop',
      code: REMOTE_EXIT_255_REMAPPED,
    });
  });

  test("the plain string: bash -lc around the peer's own recovery verb (attach-else-resume, no --attach-only)", () => {
    const cmd = reattachRemoteCommand(SESSION_TARGET, 'claude');
    expect(cmd.startsWith("bash -lc '")).toBe(true);
    expect(cmd).toContain(`agents ps focus ${SID} --local --reconnect-reattach; rc=$?; [ "$rc" = "255" ] && rc=254; exit "$rc"'`);
  });

  test.skipIf(!runsBash)('the reattached session keeps the tab it was launched from: the same identity a fresh launch exports', () => {
    const saved = { ...process.env };
    try {
      process.env.AGENT_TERMINAL_ID = 'cl-1792195106138-18';
      delete process.env.AGENTS_ORIGIN_TERMINAL_ID;
      delete process.env.AGENTS_RUNTIME;
      const envShim = `agents() { printf '%s|%s|%s\\n' "$AGENT_TERMINAL_ID" "$AGENTS_ORIGIN_TERMINAL_ID" "$AGENTS_ORIGIN_DEVICE"; }; export -f agents; `;
      const out = execFileSync('bash', ['-c', envShim + reattachRemoteCommand(SESSION_TARGET, 'claude')], { encoding: 'utf8' }).trim();
      const [terminal, origin, device] = out.split('|');
      expect(terminal).toBe('cl-1792195106138-18');
      expect(origin).toBe('cl-1792195106138-18');
      expect(device).toBeTruthy();
    } finally {
      process.env = saved;
    }
  });
});

describe('pickReconnectTarget — what we go back for, and why a launch id is the fallback (RUSH-3125)', () => {
  const RESOLVED = '11111111-2222-3333-4444-555555555555';
  const RESUME = '99999999-8888-7777-6666-555555555555';

  test('a forced session id wins for a named harness — Claude mints one before the connection exists', () => {
    expect(pickReconnectTarget({ agent: 'claude', sessionId: SID, resolvedId: RESOLVED, launchId: LAUNCH_ID }))
      .toEqual({ kind: 'session', id: SID });
  });

  test('`run auto` prefers the id read back from the peer — the launcher\'s --session-id names a harness the remote may not have picked', () => {
    expect(pickReconnectTarget({ agent: 'auto', sessionId: SID, resolvedId: RESOLVED, launchId: LAUNCH_ID }))
      .toEqual({ kind: 'session', id: RESOLVED });
  });

  test('a resumed run falls back to the session it was continuing', () => {
    expect(pickReconnectTarget({ agent: 'codex', resumeId: RESUME, launchId: LAUNCH_ID }))
      .toEqual({ kind: 'session', id: RESUME });
  });

  test('a non-Claude harness whose id could not be read back still reconnects, by launch id', () => {
    expect(pickReconnectTarget({ agent: 'grok', launchId: LAUNCH_ID }))
      .toEqual({ kind: 'launch', id: LAUNCH_ID });
  });

  test('only a run with no handle at all is unreconnectable', () => {
    expect(pickReconnectTarget({ agent: 'grok' })).toBeUndefined();
  });
});

describe('reattachRemoteCommand — a launch target resolves on the PEER, needing no network from this side', () => {
  const runsBash = process.platform !== 'win32';
  const argvShim = `agents() { for a in "$@"; do printf '%s\\n' "$a"; done; }; export -f agents; `;

  test.skipIf(!runsBash)('sends --launch-id, so the box holding the hook records does the lookup', () => {
    const cmd = reattachRemoteCommand({ kind: 'launch', id: LAUNCH_ID });
    const res = execFileSync('bash', ['-c', argvShim + cmd], { encoding: 'utf8' });
    expect(res.trimEnd().split('\n')).toEqual(['ps', 'focus', '--launch-id', LAUNCH_ID, '--local', '--reconnect-reattach']);
  });

  test.skipIf(!runsBash)('a launch id needing shell quoting still round-trips intact — no injection', () => {
    const nasty = "a'b; touch /tmp/PWNED-launchid-test; #";
    const res = execFileSync('bash', ['-c', argvShim + reattachRemoteCommand({ kind: 'launch', id: nasty })], { encoding: 'utf8' });
    expect(res.trimEnd().split('\n')).toEqual(['ps', 'focus', '--launch-id', nasty, '--local', '--reconnect-reattach']);
  });
});

describe('recoveryHint — the command printed when the loop gives up must exist (F7)', () => {
  test('a session target names the live resume verb, never the deprecated `agents reconnect`', () => {
    const hint = recoveryHint(SESSION_TARGET, 'zion');
    expect(hint).toContain(`agents run auto --resume ${SID}`);
    expect(hint).not.toContain('agents reconnect');
  });

  test('a session target labels the full id on its own line, not only inside the command (RUSH-3227)', () => {
    const hint = recoveryHint(SESSION_TARGET, 'zion');
    expect(hint).toContain(`Session ${SID}`);
    expect(hint).toContain('Resume:');
  });

  test("a launch target points at the peer's own resolver — no local verb takes a launch id", () => {
    const hint = recoveryHint({ kind: 'launch', id: LAUNCH_ID }, 'yosemite-s0');
    expect(hint).toContain('agents ssh yosemite-s0');
    expect(hint).toContain(`--launch-id ${LAUNCH_ID}`);
    expect(hint).toContain(`Launch ${LAUNCH_ID}`);
    expect(hint).not.toContain('agents reconnect');
  });
});

describe('connectionEndedNotice — the id left on the shell after SSH closes (RUSH-3227)', () => {
  test('a clean close names the host, the full session id, and the resume command', () => {
    const s = connectionEndedNotice(SESSION_TARGET, 'yosemite-m2');
    expect(s).toContain('Connection to yosemite-m2 closed.');
    expect(s).toContain(`Session ${SID}`);
    expect(s).toContain(`agents run auto --resume ${SID}`);
    expect(s).not.toContain('dropped');
  });

  test('a drop (exit 255 that is not auto-reconnecting) says dropped, not closed', () => {
    const s = connectionEndedNotice(SESSION_TARGET, 'yosemite-m2', { dropped: true });
    expect(s).toContain('Connection to yosemite-m2 dropped.');
    expect(s).toContain(`Session ${SID}`);
  });

  test('a launch target still points at the peer resolver', () => {
    const s = connectionEndedNotice({ kind: 'launch', id: LAUNCH_ID }, 'yosemite-s0');
    expect(s).toContain('Connection to yosemite-s0 closed.');
    expect(s).toContain(`Launch ${LAUNCH_ID}`);
    expect(s).toContain('--launch-id');
  });
});

describe('connectionStartedNotice — id while the connection exists (RUSH-3227 B)', () => {
  test('a known session id names the host, the full id, and resume-later', () => {
    const s = connectionStartedNotice(SESSION_TARGET, 'yosemite-m2');
    expect(s).toContain(`Session ${SID} on yosemite-m2`);
    expect(s).toContain(`Resume later:  agents run auto --resume ${SID}`);
  });

  test('a launch id is not a resume handle — print nothing', () => {
    expect(connectionStartedNotice({ kind: 'launch', id: LAUNCH_ID }, 'yosemite-m2')).toBeUndefined();
  });

  test('resume uses resumeId when hostSessionId is empty (resolveHostSessionId returns undefined)', () => {
    expect(startConnectionTarget({ agent: 'claude', resumeId: SID })).toEqual({ kind: 'session', id: SID });
  });

  test('a fresh Claude id wins', () => {
    expect(startConnectionTarget({ agent: 'claude', hostSessionId: SID })).toEqual({ kind: 'session', id: SID });
  });

  test('run auto never prints — its forwarded --session-id is only real on a claude pick', () => {
    expect(startConnectionTarget({ agent: 'auto', hostSessionId: SID, resumeId: SID })).toBeUndefined();
  });

  test('a non-Claude fresh launch with no id prints nothing', () => {
    expect(startConnectionTarget({ agent: 'grok' })).toBeUndefined();
  });
});

describe('afterInteractiveRemoteExit — reconnect vs notice (RUSH-3227)', () => {
  const host = 'yosemite-m2';

  test('tmux-hosted 255 reconnects and prints nothing — the user is not at a shell yet', () => {
    expect(afterInteractiveRemoteExit({
      target: SESSION_TARGET, host, exitCode: SSH_CONN_FAILURE, willReconnect: true,
    })).toEqual({ reconnect: true, notice: undefined });
  });

  test('--raw 255 does NOT reconnect but still prints the dropped notice (EXEC-55)', () => {
    const next = afterInteractiveRemoteExit({
      target: SESSION_TARGET, host, exitCode: SSH_CONN_FAILURE, willReconnect: false,
    });
    expect(next.reconnect).toBe(false);
    expect(next.notice).toContain('Connection to yosemite-m2 dropped.');
    expect(next.notice).toContain(`Session ${SID}`);
  });

  test('a clean detach (0) never reconnects and prints closed + the full id', () => {
    const next = afterInteractiveRemoteExit({
      target: SESSION_TARGET, host, exitCode: 0, willReconnect: false,
    });
    expect(next.reconnect).toBe(false);
    expect(next.notice).toContain('Connection to yosemite-m2 closed.');
    expect(next.notice).toContain(`Session ${SID}`);
  });

  test('no target (hookless harness) prints nothing and does not reconnect', () => {
    expect(afterInteractiveRemoteExit({
      host, exitCode: 0, willReconnect: false,
    })).toEqual({ reconnect: false, notice: undefined });
  });
});

describe('remoteExitNotice — human readable', () => {
  test('names the host and short id, and reads as "not a network drop"', () => {
    const s = remoteExitNotice(SESSION_TARGET, 'zion');
    expect(s).toContain('zion');
    expect(s).toContain('94c75686');
    expect(s).toContain('not a network drop');
  });
});

describe('notices — human readable', () => {
  test('reconnect notice names the host, the short id, the wait, and the attempt', () => {
    const s = reconnectNotice(SESSION_TARGET, 'zion', 2, 4_000);
    expect(s).toContain('zion');
    expect(s).toContain('reconnecting to 94c75686');
    expect(s).toContain('in 4s');
    expect(s).toContain('attempt 2');
    expect(s).toContain('Ctrl-C to stop');
    expect(s).not.toContain('left');
  });

  test('the waiting notice says the tab comes back by itself, and the status line rewrites in place', () => {
    expect(waitingNotice(SESSION_TARGET, 'yosemite-s1')).toContain('yosemite-s1 is unreachable. Waiting for the network; this tab reattaches to 94c75686 on its own.');
    const line = waitingStatus(23 * 60_000, WAITING_CHECK_MS);
    expect(line.startsWith('\r\x1b[2K')).toBe(true);
    expect(line).not.toContain('\n');
    expect(line).toContain('Unreachable 23m00s');
    expect(line).toContain('next check 60s (sooner on wake)');
    expect(waitingStatus(99 * 3_600_000, WAITING_CHECK_MS).replace('\r\x1b[2K', '').length).toBeLessThan(80);
  });

  test('unstable notice says the link kept dropping, not that it could not reconnect', () => {
    const s = unstableNotice(SESSION_TARGET, 'zion');
    expect(s).toContain('zion');
    expect(s).toContain('kept dropping again within 10 seconds');
    expect(s).toContain(`${MAX_FLAPS} times in a row`);
    expect(s).toContain(`agents run auto --resume ${SID}`);
    expect(s).not.toContain('agents reconnect');
    expect(s).not.toContain("Couldn't reconnect");
  });
});

describe('reconnectInteractiveSession — the loop over the real state machine', () => {
  const noWait = async (): Promise<'elapsed'> => 'elapsed';

  test('reattaches after a drop, then returns 0 when the user detaches cleanly', async () => {
    const seq: ReconnectOutcome[] = [{ code: 0, connected: true, heldMs: MIN_HOLD_MS }];
    const writes: string[] = [];
    const rc = await reconnectInteractiveSession({
      hostName: HOST.name,
      target: SESSION_TARGET,
      initialExit: SSH_CONN_FAILURE,
      reattach: () => seq.shift()!,
      wait: noWait,
      write: (s) => writes.push(s),
    });
    expect(rc).toBe(0);
    expect(writes.some((w) => w.includes('attempt 1'))).toBe(true);
    expect(writes.some((w) => w.includes("Couldn't reconnect"))).toBe(false);
    expect(writes.some((w) => w.includes(`Session ${SID}`))).toBe(true);
    expect(writes.some((w) => w.includes('Connection to zion closed.'))).toBe(true);
  });

  test('the attach ledger hears "down since" once per outage and "back" once the host answers', async () => {
    const published: (number | null)[] = [];
    let clock = 5_000;
    let calls = 0;
    const rc = await reconnectInteractiveSession({
      hostName: HOST.name,
      target: SESSION_TARGET,
      initialExit: SSH_CONN_FAILURE,
      reattach: (onConnected) => {
        clock += 60_000;
        if (++calls < 4) return unreachable();
        onConnected();
        return { code: 0, connected: true, heldMs: MIN_HOLD_MS };
      },
      onReconnecting: (since) => published.push(since),
      wait: noWait,
      write: () => {},
      now: () => clock,
    });
    expect(rc).toBe(0);
    expect(published).toEqual([5_000, null]);
  });

  test('a three-day outage never gives up: fast backoff, then one check a minute, then reattaches', async () => {
    const waits: number[] = [];
    const writes: string[] = [];
    let calls = 0;
    const outageChecks = 3 * 24 * 60;
    const rc = await reconnectInteractiveSession({
      hostName: HOST.name,
      target: SESSION_TARGET,
      initialExit: SSH_CONN_FAILURE,
      reattach: () => (++calls <= outageChecks ? unreachable() : { code: 0, connected: true, heldMs: MIN_HOLD_MS }),
      wait: async (ms) => { waits.push(ms); return 'elapsed'; },
      write: (s) => writes.push(s),
    });
    expect(rc).toBe(0);
    expect(calls).toBe(outageChecks + 1);
    expect(waits.slice(0, 5)).toEqual([2_000, 4_000, 8_000, 16_000, 30_000]);
    expect(waits.filter((w) => w === WAITING_CHECK_MS).length).toBeGreaterThan(outageChecks - 10);
    expect(writes.filter((w) => w.includes('Waiting for the network')).length).toBe(1);
    expect(writes.some((w) => w.includes('Gave up'))).toBe(false);
    expect(writes.some((w) => w.includes("Couldn't reconnect"))).toBe(false);
  });

  test('the status line is cleared before each reattach, so the agent redraws on a clean line', async () => {
    const writes: string[] = [];
    let calls = 0;
    await reconnectInteractiveSession({
      hostName: HOST.name,
      target: SESSION_TARGET,
      initialExit: SSH_CONN_FAILURE,
      reattach: () => (++calls <= 12 ? unreachable() : { code: 0, connected: true, heldMs: MIN_HOLD_MS }),
      wait: async () => 'elapsed',
      write: (s) => writes.push(s),
    });
    const lastStatus = writes.map((w, i) => (w.includes('Unreachable ') ? i : -1)).filter((i) => i >= 0).pop()!;
    expect(lastStatus).toBeGreaterThan(-1);
    expect(writes[lastStatus + 1]).toBe('\r\x1b[2K');
  });

  test('agents-cli#1884: a link that reconnects and drops straight back out ALSO terminates', async () => {
    let calls = 0;
    const writes: string[] = [];
    const rc = await reconnectInteractiveSession({
      hostName: HOST.name,
      target: SESSION_TARGET,
      initialExit: SSH_CONN_FAILURE,
      reattach: () => {
        calls++;
        return flapped();
      },
      wait: noWait,
      write: (s) => writes.push(s),
    });
    expect(rc).toBe(SSH_CONN_FAILURE);
    expect(calls).toBe(MAX_FLAPS);
    expect(writes.some((w) => w.includes('kept dropping again within'))).toBe(true);
    expect(writes.some((w) => w.includes("Couldn't reconnect"))).toBe(false);
    expect(writes.some((w) => w.includes(`agents run auto --resume ${SID}`))).toBe(true);
  });

  test('a mixed outage — unreachable attempts, then one that reconnects and drops out — reports the drop, not "couldn\'t reconnect"', async () => {
    let calls = 0;
    const writes: string[] = [];
    const rc = await reconnectInteractiveSession({
      hostName: HOST.name,
      target: SESSION_TARGET,
      initialExit: SSH_CONN_FAILURE,
      reattach: () => (++calls <= 10 ? unreachable() : flapped()),
      wait: noWait,
      write: (s) => writes.push(s),
    });
    expect(rc).toBe(SSH_CONN_FAILURE);
    expect(calls).toBeGreaterThan(10);
    expect(writes.some((w) => w.includes('kept dropping again within'))).toBe(true);
    expect(writes.some((w) => w.includes("Couldn't reconnect"))).toBe(false);
    expect(writes.some((w) => /Reconnected to \w+ \d+ times/.test(w))).toBe(false);
  });

  test('a mid-run second drop after a genuine reconnection keeps reconnecting', async () => {
    const seq: ReconnectOutcome[] = [
      heldThenDropped(),
      { code: 0, connected: true, heldMs: MIN_HOLD_MS },
    ];
    const rc = await reconnectInteractiveSession({
      hostName: HOST.name,
      target: SESSION_TARGET,
      initialExit: SSH_CONN_FAILURE,
      reattach: () => seq.shift()!,
      wait: noWait,
      write: () => {},
    });
    expect(rc).toBe(0);
  });

  test('a few failed connects then a successful reconnection resets the budget', async () => {
    const seq: ReconnectOutcome[] = [
      unreachable(),
      unreachable(),
      unreachable(),
      { code: 0, connected: true, heldMs: MIN_HOLD_MS },
    ];
    const rc = await reconnectInteractiveSession({
      hostName: HOST.name,
      target: SESSION_TARGET,
      initialExit: SSH_CONN_FAILURE,
      reattach: () => seq.shift()!,
      wait: noWait,
      write: () => {},
    });
    expect(rc).toBe(0);
  });

  test('Ctrl-C during the wait stops the loop cleanly and says where the agent is', async () => {
    let calls = 0;
    const writes: string[] = [];
    const rc = await reconnectInteractiveSession({
      hostName: HOST.name,
      target: SESSION_TARGET,
      initialExit: SSH_CONN_FAILURE,
      reattach: () => { calls++; return unreachable(); },
      wait: async () => 'interrupted',
      write: (s) => writes.push(s),
    });
    expect(rc).toBe(130);
    expect(calls).toBe(0);
    const notice = writes.join('');
    expect(notice).toContain('Stopped reconnecting');
    expect(notice).toContain('on zion. Recover it when the link is stable');
    expect(notice).not.toContain('still running');
    expect(notice).toContain(`agents run auto --resume ${SID}`);
    expect(notice).not.toContain("Couldn't reconnect");
    expect(notice).not.toContain('Gave up');
  });

  test('the dropped-tab hint names an agent, since a bare `agents run` stops at a missing-agent error', () => {
    expect(interruptedNotice(SESSION_TARGET, 'zion')).toContain('agents run auto --resume --dropped');
    expect(unstableNotice(SESSION_TARGET, 'zion')).toContain('agents run auto --resume --dropped');
  });

  test('interruptedNotice names the agent, the host, and the way back', () => {
    const s = interruptedNotice(SESSION_TARGET, 'yosemite-s0');
    expect(s).toContain('94c75686');
    expect(s).toContain('yosemite-s0');
    expect(s).toContain(`agents run auto --resume ${SID}`);
  });

  test('the all-day-blinking session the feature exists for is still unbounded', async () => {
    const blinks = 40;
    let calls = 0;
    const rc = await reconnectInteractiveSession({
      hostName: HOST.name,
      target: SESSION_TARGET,
      initialExit: SSH_CONN_FAILURE,
      reattach: () => {
        calls++;
        return calls <= blinks ? heldThenDropped() : { code: 0, connected: true, heldMs: MIN_HOLD_MS };
      },
      wait: noWait,
      write: () => {},
    });
    expect(rc).toBe(0);
    expect(calls).toBe(blinks + 1);
  });
});
