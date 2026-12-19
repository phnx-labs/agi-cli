import { afterAll, describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { HostTask } from './tasks.js';

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-cli-hostsession-'));
process.env.HOME = TEST_HOME;

const { hostSessionMeta, registerHostSession, registerInteractiveHostSession, captureRemoteSessionId, recordRelayedLaunch } =
  await import('./session-index.js');
const { readPidSessionEntry } = await import('../session/pid-registry.js');
const { findSessionsById, querySessions, closeDB } = await import('../session/db.js');
const { saveTask, loadTask, localLogPath, hostsCacheDir } = await import('./tasks.js');
const { sessionIdMarkerLine } = await import('./session-marker.js');

afterAll(() => {
  closeDB();
  fs.rmSync(TEST_HOME, { recursive: true, force: true });
});

function task(overrides: Partial<HostTask> = {}): HostTask {
  return {
    id: 'deadbeef',
    host: 'box',
    target: 'user@box',
    agent: 'claude',
    prompt: 'first line\nsecond line',
    sessionId: '11111111-2222-3333-4444-555555555555',
    remoteLog: '/r/deadbeef.log',
    remoteExit: '/r/deadbeef.exit',
    status: 'running',
    createdAt: '2026-07-04T00:00:00.000Z',
    ...overrides,
  };
}

describe('hostSessionMeta', () => {
  it('builds a session row with an empty file_path (remote transcript) and a host label', () => {
    const meta = hostSessionMeta(task(), { cwd: '/home/me/proj', prompt: 'first line\nsecond line' });
    expect(meta).not.toBeNull();
    expect(meta!.id).toBe('11111111-2222-3333-4444-555555555555');
    expect(meta!.shortId).toBe('11111111');
    expect(meta!.agent).toBe('claude');
    expect(meta!.cwd).toBe('/home/me/proj');
    expect(meta!.filePath).toBe('');
    expect(meta!.machine).toBe('box');
    expect(meta!.label).toBe('[host/box]');
    expect(meta!.topic).toBe('first line');
  });

  it('seeds the label with the run --name when present (falls back to the host tag)', () => {
    const meta = hostSessionMeta(task({ name: 'remote-audit' }), { cwd: '/x', prompt: 'p' });
    expect(meta!.label).toBe('remote-audit');
  });

  it('normalizes the dispatch host as the origin machine', () => {
    const meta = hostSessionMeta(task({ host: 'BOX.tail.ts.net' }), { cwd: '/x', prompt: 'p' });
    expect(meta!.machine).toBe('box');
  });

  it('returns null when the run captured no session id (nothing to key on)', () => {
    expect(hostSessionMeta(task({ sessionId: undefined }), { cwd: '/x', prompt: 'p' })).toBeNull();
  });

  it('returns null for an agent that is not a known session agent', () => {
    expect(hostSessionMeta(task({ agent: 'nonsense' }), { cwd: '/x', prompt: 'p' })).toBeNull();
  });
});

describe('registerInteractiveHostSession', () => {
  it('registers an interactive host run so it is resolvable by id', () => {
    registerInteractiveHostSession({
      cwd: '/home/me/proj',
      host: 'yosemite-s0',
      agent: 'claude',
      sessionId: 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff',
      name: 'remote-claude',
    });

    const byId = findSessionsById('bbbbbbbb-cccc-dddd-eeee-ffffffffffff');
    expect(byId).toHaveLength(1);
    expect(byId[0].agent).toBe('claude');
    expect(byId[0].label).toBe('remote-claude');
    expect(byId[0].filePath).toBe('');
    expect(byId[0].machine).toBe('yosemite-s0');
  });

  it('is a no-op for agents that are not session-tracked', () => {
    registerInteractiveHostSession({
      cwd: '/x',
      host: 'box',
      agent: 'nonsense',
      sessionId: 'cccccccc-dddd-eeee-ffff-000000000000',
    });

    expect(findSessionsById('cccccccc-dddd-eeee-ffff-000000000000')).toHaveLength(0);
  });
});

describe('registerHostSession', () => {
  it('registers a host run that is then resolvable by id despite having no local transcript', () => {
    const t = task({ id: 'cafe0001', sessionId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' });
    registerHostSession(t, { cwd: '/home/me/proj', prompt: 'do the work' });

    const byId = findSessionsById('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
    expect(byId).toHaveLength(1);
    expect(byId[0].label).toBe('[host/box]');
    expect(byId[0].filePath).toBe('');
    expect(byId[0].machine).toBe('box');

    const all = querySessions({ idPrefix: 'aaaaaaaa' });
    expect(all).toHaveLength(1);
  });
});

describe('captureRemoteSessionId', () => {
  function writeLog(id: string, marker: string): void {
    fs.mkdirSync(hostsCacheDir(), { recursive: true });
    fs.writeFileSync(localLogPath(id), `booting codex...\ndid the work\n${marker}exited 0\n`);
  }

  it('captures the remote-coined id from the followed log and stamps it on the task', () => {
    const t = task({ id: 'feed0001', agent: 'codex', sessionId: undefined });
    saveTask(t);
    writeLog('feed0001', sessionIdMarkerLine('codex-real-9f3a'));

    const updated = captureRemoteSessionId(t);
    expect(updated).not.toBeNull();
    expect(updated!.sessionId).toBe('codex-real-9f3a');
    expect(loadTask('feed0001')!.sessionId).toBe('codex-real-9f3a');

    registerHostSession(updated!, { cwd: '/home/me/proj', prompt: 'do it' });
    expect(findSessionsById('codex-real-9f3a')).toHaveLength(1);
  });

  it('is a no-op when the task already carries a forced id (never overwrites Claude/resume)', () => {
    const t = task({ id: 'feed0002', agent: 'claude', sessionId: 'forced-claude-id' });
    saveTask(t);
    writeLog('feed0002', sessionIdMarkerLine('should-be-ignored'));
    expect(captureRemoteSessionId(t)).toBeNull();
    expect(loadTask('feed0002')!.sessionId).toBe('forced-claude-id');
  });

  it('returns null when the log carries no marker (hookless remote agent)', () => {
    const t = task({ id: 'feed0003', agent: 'codex', sessionId: undefined });
    saveTask(t);
    fs.mkdirSync(hostsCacheDir(), { recursive: true });
    fs.writeFileSync(localLogPath('feed0003'), 'ran, but printed no session marker\n');
    expect(captureRemoteSessionId(t)).toBeNull();
    expect(loadTask('feed0003')!.sessionId).toBeUndefined();
  });
});

describe('remote attach ledger: which remote sessions lost their tab (PHNX-4685)', async () => {
  const { recordRemoteAttach, endRemoteAttach, forgetRemoteAttach, droppedRemoteSessions, markRemoteAttachReconnecting, remoteTabConnections } = await import('./session-index.js');
  const { getSystemAgentsDir } = await import('../state.js');
  const { spawnSync } = await import('child_process');
  const dir = () => path.join(getSystemAgentsDir(), 'remote-attach');

  function deadTab(sessionId: string, attachedAtMs = Date.now()): void {
    const pid = spawnSync('true').pid!;
    fs.mkdirSync(dir(), { recursive: true });
    fs.writeFileSync(path.join(dir(), `${sessionId}.${pid}.json`), JSON.stringify({
      sessionId, host: 'box', agent: 'claude', cwd: '/w', pid, pidStartTime: null, attachedAtMs,
    }));
  }
  const ids = () => droppedRemoteSessions().map((d) => d.sessionId);

  it('a tab whose process died (shutdown, closed editor) is dropped; the attaching process itself is not', () => {
    deadTab('a0000000-0000-4000-8000-000000000001');
    recordRemoteAttach({ sessionId: 'a0000000-0000-4000-8000-000000000002', host: 'box', agent: 'claude', cwd: '/w' });
    expect(ids()).toContain('a0000000-0000-4000-8000-000000000001');
    expect(ids()).not.toContain('a0000000-0000-4000-8000-000000000002');
  });

  it('a clean end forgets the attach; a drop, a remote-side end or Ctrl-C keeps it for --dropped', () => {
    const id = 'a0000000-0000-4000-8000-000000000003';
    for (const code of [255, 254, 130]) {
      recordRemoteAttach({ sessionId: id, host: 'box', cwd: '/w' });
      endRemoteAttach(id, code);
      expect(fs.readdirSync(dir()).some((n) => n.startsWith(id))).toBe(true);
    }
    endRemoteAttach(id, 0);
    expect(fs.readdirSync(dir()).some((n) => n.startsWith(id))).toBe(false);
  });

  it('a clean exit in a later tab forgets the dead tab that dropped the same session', () => {
    const id = 'a0000000-0000-4000-8000-000000000006';
    deadTab(id);
    recordRemoteAttach({ sessionId: id, host: 'box', cwd: '/w' });
    endRemoteAttach(id, 0);
    expect(ids()).not.toContain(id);
    expect(fs.readdirSync(dir()).some((n) => n.startsWith(id))).toBe(false);
  });

  it('a session reattached in another live tab is not offered again', () => {
    const id = 'a0000000-0000-4000-8000-000000000004';
    deadTab(id);
    expect(ids()).toContain(id);
    recordRemoteAttach({ sessionId: id, host: 'box', cwd: '/w' });
    expect(ids()).not.toContain(id);
    forgetRemoteAttach(id);
    expect(ids()).not.toContain(id);
  });

  it('a month-old drop is not offered, and the stream\'s read deletes it', () => {
    deadTab('a0000000-0000-4000-8000-000000000005', Date.now() - 31 * 24 * 3_600_000);
    expect(ids()).not.toContain('a0000000-0000-4000-8000-000000000005');
    remoteTabConnections();
    expect(fs.readdirSync(dir()).some((n) => n.startsWith('a0000000-0000-4000-8000-000000000005'))).toBe(false);
  });

  it('the session stream reads each tab as reconnecting while its link is down, and gone once its process died', () => {
    const live = 'a0000000-0000-4000-8000-000000000007';
    const gone = 'a0000000-0000-4000-8000-000000000008';
    recordRemoteAttach({ sessionId: live, host: 'yosemite-s1', cwd: '/w' });
    expect(remoteTabConnections().has(live)).toBe(false);
    markRemoteAttachReconnecting(live, 1_000);
    expect(remoteTabConnections().get(live)).toEqual({ state: 'reconnecting', host: 'yosemite-s1', sinceMs: 1_000 });
    markRemoteAttachReconnecting(live, null);
    expect(remoteTabConnections().has(live)).toBe(false);
    deadTab(gone);
    expect(remoteTabConnections().get(gone)).toEqual({ state: 'dropped', host: 'box' });
    forgetRemoteAttach(live);
  });

  it('a tab that ended on a drop records when, so the card can say how long ago', () => {
    const id = 'a0000000-0000-4000-8000-000000000009';
    recordRemoteAttach({ sessionId: id, host: 'box', cwd: '/w' });
    markRemoteAttachReconnecting(id, 1_000);
    const before = Date.now();
    endRemoteAttach(id, 255);
    const rec = JSON.parse(fs.readFileSync(path.join(dir(), `${id}.${process.pid}.json`), 'utf8'));
    expect(rec.endedAtMs).toBeGreaterThanOrEqual(before);
    expect(rec.reconnectingSinceMs).toBeUndefined();
    forgetRemoteAttach(id);
  });
});

describe('recordRelayedLaunch', () => {
  it('registers this agents run process as a launch another machine runs, with its tab and launch ids', () => {
    // A tab's own shell: not inside another agents run (this suite may run inside one).
    const runtime = process.env.AGENTS_RUNTIME;
    delete process.env.AGENTS_RUNTIME;
    process.env.AGENT_TERMINAL_ID = 'oc-test-1';
    try {
      recordRelayedLaunch({ host: 'yosemite-s1', agent: 'opencode', cwd: '/home/me/proj', launchId: 'L-relay-1' });
      expect(readPidSessionEntry(process.pid)).toMatchObject({ pid: process.pid, agent: 'opencode', cwd: '/home/me/proj', launchId: 'L-relay-1', terminalId: 'oc-test-1', machine: 'yosemite-s1' });
      expect(readPidSessionEntry(process.pid)?.sessionId).toBeUndefined();
    } finally {
      delete process.env.AGENT_TERMINAL_ID;
      if (runtime !== undefined) process.env.AGENTS_RUNTIME = runtime;
    }
  });
});
