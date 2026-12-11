import { describe, it, expect, afterAll, afterEach } from 'vitest';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'detach-store-'));
const savedHome = process.env.HOME;
process.env.HOME = TMP;

const {
  writeDetachRecord,
  readDetachRecord,
  clearDetachRecord,
  isHeadlessAlive,
  presenceFromStore,
} = await import('./detached.js');
const { captureProcessStartTime } = await import('../platform/process.js');
const { getSystemAgentsDir } = await import('../state.js');

const children: ChildProcess[] = [];
function longRunningChild(): ChildProcess {
  const child = spawn('sleep', ['30'], { stdio: 'ignore' });
  children.push(child);
  return child;
}

afterEach(() => {
  fs.rmSync(path.join(getSystemAgentsDir(), 'detached'), { recursive: true, force: true });
});
afterAll(() => {
  for (const c of children) {
    try {
      if (c.pid) process.kill(c.pid, 'SIGKILL');
    } catch {
    }
  }
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  fs.rmSync(TMP, { recursive: true, force: true });
});

describe('detach store', () => {
  it('write → read round-trips a record', () => {
    const rec = {
      sessionId: 'sess-aaa',
      agent: 'claude',
      cwd: '/tmp/work',
      headlessPid: 424242,
      headlessStartTime: 'fingerprint',
      detachedAtMs: 1000,
    };
    writeDetachRecord(rec);
    expect(readDetachRecord('sess-aaa')).toEqual(rec);
  });

  it('clear removes the record; read returns undefined', () => {
    writeDetachRecord({ sessionId: 'sess-bbb', agent: 'codex', headlessPid: 1, headlessStartTime: null, detachedAtMs: 0 });
    clearDetachRecord('sess-bbb');
    expect(readDetachRecord('sess-bbb')).toBeUndefined();
  });

  it('read on an unknown id is undefined, not a throw', () => {
    expect(readDetachRecord('never')).toBeUndefined();
  });
});

describe('isHeadlessAlive', () => {
  it('is true for a live pid whose start-time still matches', () => {
    const child = longRunningChild();
    const rec = {
      sessionId: 'live',
      agent: 'claude',
      headlessPid: child.pid!,
      headlessStartTime: captureProcessStartTime(child.pid!),
      detachedAtMs: Date.now(),
    };
    expect(isHeadlessAlive(rec)).toBe(true);
  });

  it('is false once the process has exited (awaits reap)', async () => {
    const child = longRunningChild();
    const pid = child.pid!;
    const start = captureProcessStartTime(pid);
    await new Promise<void>((resolve) => {
      child.once('exit', () => resolve());
      child.kill('SIGKILL');
    });
    expect(isHeadlessAlive({ sessionId: 'dead', agent: 'claude', headlessPid: pid, headlessStartTime: start, detachedAtMs: 0 })).toBe(false);
  });

  it('is false when the start-time fingerprint no longer matches (PID reuse)', () => {
    const child = longRunningChild();
    expect(
      isHeadlessAlive({ sessionId: 'reused', agent: 'claude', headlessPid: child.pid!, headlessStartTime: 'stale-fingerprint', detachedAtMs: 0 }),
    ).toBe(false);
  });

  it('is false for a bogus pid', () => {
    expect(isHeadlessAlive({ sessionId: 'x', agent: 'claude', headlessPid: 0, headlessStartTime: null, detachedAtMs: 0 })).toBe(false);
  });
});

describe('presenceFromStore', () => {
  it('undefined when there is no record', () => {
    expect(presenceFromStore('absent')).toBeUndefined();
  });

  it('background while the headless continuation is alive', () => {
    const child = longRunningChild();
    writeDetachRecord({
      sessionId: 'bg',
      agent: 'claude',
      headlessPid: child.pid!,
      headlessStartTime: captureProcessStartTime(child.pid!),
      detachedAtMs: Date.now(),
    });
    expect(presenceFromStore('bg')).toBe('background');
  });

  it('parked once the headless continuation has exited', () => {
    writeDetachRecord({ sessionId: 'pk', agent: 'claude', headlessPid: 0, headlessStartTime: null, detachedAtMs: 0 });
    expect(presenceFromStore('pk')).toBe('parked');
  });
});

describe('foldPresence', () => {
  it('a parked session that a new process resumed reads attached and loses its park', async () => {
    const { foldPresence } = await import('./active.js');
    writeDetachRecord({ sessionId: 'resumed', agent: 'claude', headlessPid: 0, headlessStartTime: null, detachedAtMs: 0 });
    const live = { context: 'terminal', kind: 'claude', sessionId: 'resumed', status: 'running', pid: process.pid, pidAlive: true } as never;
    foldPresence([live]);
    expect((live as { presence?: string }).presence).toBe('attached');
    expect(readDetachRecord('resumed')).toBeUndefined();
  });

  it('the process being detached, still exiting, does not clear the park', async () => {
    const { foldPresence } = await import('./active.js');
    writeDetachRecord({ sessionId: 'exiting', agent: 'claude', headlessPid: 0, headlessStartTime: null, detachedAtMs: Date.now() });
    const dying = { context: 'terminal', kind: 'claude', sessionId: 'exiting', status: 'idle', pid: process.pid, pidAlive: true } as never;
    foldPresence([dying]);
    expect((dying as { presence?: string }).presence).toBe('parked');
    expect(readDetachRecord('exiting')).toBeDefined();
  });
});
