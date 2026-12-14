import { describe, it, expect } from 'vitest';
import { buildBackgroundArgv, parkReason, resolveDetachTarget, resolveOne, BACKGROUND_NUDGE } from './detach-core.js';
import { localLiveSelectorMatches, shouldSkipRemoteSweep } from './go.js';
import type { ActiveSession } from '../lib/session/active.js';

function session(sessionId: string): ActiveSession {
  return { context: 'terminal', kind: 'claude', sessionId, status: 'running' } as ActiveSession;
}

describe('buildBackgroundArgv', () => {
  it('resumes the session headless with the nudge, agent-agnostic', () => {
    expect(buildBackgroundArgv('codex', 'sess-123', '/repo')).toEqual([
      'run',
      'codex',
      BACKGROUND_NUDGE,
      '--resume',
      'sess-123',
      '--headless',
      '--cwd',
      '/repo',
    ]);
  });

  it('omits --cwd when the session has none', () => {
    expect(buildBackgroundArgv('claude', 'sess-9')).toEqual([
      'run',
      'claude',
      BACKGROUND_NUDGE,
      '--resume',
      'sess-9',
      '--headless',
    ]);
  });

  it('the nudge tells the agent it is unattended and not to ask', () => {
    expect(BACKGROUND_NUDGE).toMatch(/background/i);
    expect(BACKGROUND_NUDGE).toMatch(/don'?t ask/i);
  });
});

describe('parkReason', () => {
  it('parks an agent whose last word was its own reply, never a quiet one mid-turn', () => {
    expect(parkReason({ status: 'idle', turnEnded: true })).toBe('turn-finished');
    expect(parkReason({ status: 'idle' })).toBeUndefined();
    expect(parkReason({ status: 'unknown' })).toBeUndefined();
    expect(parkReason({ status: 'running', turnEnded: true })).toBeUndefined();
  });

  it('parks an agent waiting on the user: a headless nudge cannot answer its question', () => {
    expect(parkReason({ status: 'input_required' })).toBe('waiting-on-you');
    expect(parkReason({ status: 'input_required', turnEnded: true })).toBe('waiting-on-you');
  });
});

describe('resolveOne', () => {
  const map = new Map<string, ActiveSession>([
    ['1', session('abc12345-aaaa')],
    ['2', session('abc99999-bbbb')],
    ['3', session('def00000-cccc')],
  ]);

  it('resolves a unique prefix to that session', () => {
    const r = resolveOne(map, 'def');
    expect('error' in r).toBe(false);
    expect((r as ActiveSession).sessionId).toBe('def00000-cccc');
  });

  it('is case-insensitive', () => {
    const r = resolveOne(map, 'DEF0');
    expect((r as ActiveSession).sessionId).toBe('def00000-cccc');
  });

  it('errors (ambiguous) when a prefix matches more than one', () => {
    const r = resolveOne(map, 'abc');
    expect('error' in r && r.error).toMatch(/ambiguous/i);
  });

  it('errors (none) when nothing matches', () => {
    const r = resolveOne(map, 'zzz');
    expect('error' in r && r.error).toMatch(/no live session/i);
  });
});

describe('PHNX-3298 — detach resolves a unique local live id without a fleet wait', () => {
  it('unique full UUID: skip fleet, then resolveOne hits that row', () => {
    const sid = 'c1a0de70-3298-4000-8000-000000003298';
    const row = session(sid);
    const matches = localLiveSelectorMatches([row], sid);
    expect(shouldSkipRemoteSweep(matches, sid)).toBe(true);
    const map = new Map([[sid, row]]);
    const r = resolveOne(map, sid);
    expect('error' in r).toBe(false);
    expect((r as ActiveSession).sessionId).toBe(sid);
  });

  it('unique 8-hex: skip fleet, resolveOne hits the one local live row', () => {
    const sid = 'c1a0de70-3298-4000-8000-000000003298';
    const row = session(sid);
    const matches = localLiveSelectorMatches([row, session('dddddddd-0000-4000-8000-000000000000')], 'c1a0de70');
    expect(matches).toHaveLength(1);
    expect(shouldSkipRemoteSweep(matches, 'c1a0de70')).toBe(true);
    const map = new Map([[sid, row]]);
    expect((resolveOne(map, 'c1a0de70') as ActiveSession).sessionId).toBe(sid);
  });

  it('two local 8-hex collisions fail closed (ambiguous) without racing the fleet', () => {
    const a = session('aaaaaaaa-1111-4000-8000-000000000001');
    const b = session('aaaaaaaa-2222-4000-8000-000000000002');
    const matches = localLiveSelectorMatches([a, b], 'aaaaaaaa');
    expect(shouldSkipRemoteSweep(matches, 'aaaaaaaa')).toBe(true);
    const map = new Map([[a.sessionId!, a], [b.sessionId!, b]]);
    const r = resolveOne(map, 'aaaaaaaa');
    expect('error' in r && r.error).toMatch(/ambiguous/i);
  });
});

describe('resolveDetachTarget', () => {
  it('detaches a local session (same machine) locally', () => {
    const s = { context: 'terminal', kind: 'claude', sessionId: 'abc-1', machine: 'zion' } as ActiveSession;
    expect(resolveDetachTarget(s, 'zion')).toEqual({ kind: 'local', sessionId: 'abc-1' });
  });

  it('treats a session with no machine as local', () => {
    const s = { context: 'terminal', kind: 'claude', sessionId: 'abc-2' } as ActiveSession;
    expect(resolveDetachTarget(s, 'zion')).toEqual({ kind: 'local', sessionId: 'abc-2' });
  });

  it('delegates a session on another host to that host over SSH', () => {
    const s = { context: 'terminal', kind: 'claude', sessionId: 'abc-3', machine: 'yosemite-s0' } as ActiveSession;
    expect(resolveDetachTarget(s, 'zion')).toEqual({
      kind: 'remote',
      machine: 'yosemite-s0',
      sessionId: 'abc-3',
    });
  });

  it('sends a relayed session to its execution host, not the box holding the relay', () => {
    const s = {
      context: 'terminal',
      kind: 'claude',
      sessionId: 'abc-6',
      machine: 'yosemite-s0',
      offloadedFrom: 'zion',
    } as ActiveSession;
    expect(resolveDetachTarget(s, 'zion')).toEqual({ kind: 'remote', machine: 'yosemite-s0', sessionId: 'abc-6' });
  });

  it('sends a relayed session seen from a third box to the execution host, not the launcher', () => {
    const s = {
      context: 'terminal',
      kind: 'claude',
      sessionId: 'abc-7',
      machine: 'yosemite-m6',
      offloadedFrom: 'yosemite-s1',
    } as ActiveSession;
    expect(resolveDetachTarget(s, 'zion')).toEqual({ kind: 'remote', machine: 'yosemite-m6', sessionId: 'abc-7' });
  });

  it('refuses cloud sessions (they run remotely with their own lifecycle)', () => {
    const s = { context: 'cloud', kind: 'claude', sessionId: 'abc-4' } as ActiveSession;
    const t = resolveDetachTarget(s, 'zion');
    expect(t.kind).toBe('refuse');
    expect(t.kind === 'refuse' && t.reason).toMatch(/cloud/i);
  });

  it('refuses team sessions so it can\'t bypass the team stop path', () => {
    const s = { context: 'teams', kind: 'claude', sessionId: 'abc-5', pid: 4321 } as ActiveSession;
    const t = resolveDetachTarget(s, 'zion');
    expect(t.kind).toBe('refuse');
    expect(t.kind === 'refuse' && t.reason).toMatch(/team/i);
  });

  it('refuses a session with no id to resume', () => {
    const s = { context: 'terminal', kind: 'claude', sessionId: '' } as ActiveSession;
    const t = resolveDetachTarget(s, 'zion');
    expect(t.kind).toBe('refuse');
    expect(t.kind === 'refuse' && t.reason).toMatch(/no id/i);
  });
});
