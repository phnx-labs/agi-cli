import { describe, expect, it } from 'vitest';
import { dedupeByMachineSession, relayedTo } from './active.js';
import { SessionProjection } from './projection.js';
import { toSessionWatchRow, type SessionWatchEnvelope, type SessionWatchRow } from './remote/watch.js';

const reset = (scope: string, rows: SessionWatchRow[]): SessionWatchEnvelope => ({ version: 1, type: 'reset', streamId: scope, sequence: 1, capturedAt: 1, scope, rows });

describe('a tab that relays its session to the owner device', () => {
  it('names the owner as the machine and this desktop as the origin', () => {
    expect(relayedTo({ machine: 'yosemite-m6' }, 'zion')).toEqual({ machine: 'yosemite-m6', offloadedFrom: 'zion' });
    expect(relayedTo({ machine: 'zion' }, 'zion')).toEqual({});
    expect(relayedTo({}, 'zion')).toEqual({});
    expect(relayedTo(undefined, 'zion')).toEqual({});
  });

  it('folds into the owner row as an observer instead of listing a second, unknown session', () => {
    const projection = new SessionProjection();
    const owner = toSessionWatchRow('yosemite-m6', { context: 'terminal', kind: 'claude', sessionId: 's1', status: 'idle', machine: 'yosemite-m6' });
    const tab = toSessionWatchRow('zion', { context: 'terminal', kind: 'claude', sessionId: 's1', status: 'unknown', terminalId: 'cl-1', workspaceDir: '/Users/me/src/agents', ...relayedTo({ machine: 'yosemite-m6' }, 'zion') });
    projection.apply(reset('yosemite-m6', [owner]));
    const out = projection.apply(reset('zion', [tab]));
    const rows = new Map<string, SessionWatchRow>();
    for (const e of out) {
      if (e.type === 'reset') for (const r of e.rows) rows.set(r.rowKey, r);
      if (e.type === 'upsert') rows.set(e.rowKey, e.row);
    }
    const s1 = [...rows.values()].filter((r) => r.sessionId === 's1');
    expect(s1).toHaveLength(1);
    expect(s1[0]).toMatchObject({ machine: 'yosemite-m6', status: 'idle' });
    expect(s1[0].observerTerminals).toEqual([expect.objectContaining({ device: 'zion', terminalId: 'cl-1', workspaceDir: '/Users/me/src/agents' })]);
  });

  it('a tab opened before the relay was recorded still folds into the device that has the transcript', () => {
    const projection = new SessionProjection();
    const owner = toSessionWatchRow('yosemite-m6', { context: 'terminal', kind: 'claude', sessionId: 's2', status: 'idle', machine: 'yosemite-m6', sessionFile: '/home/me/.claude/projects/x/s2.jsonl' });
    const tab = toSessionWatchRow('zion', { context: 'terminal', kind: 'claude', sessionId: 's2', status: 'unknown', terminalId: 'cl-2', machine: 'zion' });
    projection.apply(reset('zion', [tab]));
    const out = projection.apply(reset('yosemite-m6', [owner]));
    const rows = new Map<string, SessionWatchRow>();
    for (const e of out) {
      if (e.type === 'reset') for (const r of e.rows) rows.set(r.rowKey, r);
      if (e.type === 'upsert') rows.set(e.rowKey, e.row);
      if (e.type === 'remove') rows.delete(e.rowKey);
    }
    const s2 = [...rows.values()].filter((r) => r.sessionId === 's2');
    expect(s2).toHaveLength(1);
    expect(s2[0]).toMatchObject({ machine: 'yosemite-m6', status: 'idle' });
    expect(s2[0].observerTerminals?.map((o) => o.device)).toEqual(['zion']);
  });
  it('a --device tab with no session id of its own folds into the owner row that shares its launch id', () => {
    const projection = new SessionProjection();
    const owner = toSessionWatchRow('yosemite-s1', { context: 'terminal', kind: 'opencode', sessionId: 'ses_remote', launchId: 'L1', status: 'running', machine: 'yosemite-s1', sessionFile: '/h/opencode.db#ses_remote' });
    const tab = toSessionWatchRow('zion', { context: 'terminal', kind: 'opencode', launchId: 'L1', status: 'unknown', terminalId: 'oc-1', ...relayedTo({ machine: 'yosemite-s1' }, 'zion') });
    projection.apply(reset('yosemite-s1', [owner]));
    const out = projection.apply(reset('zion', [tab]));
    const rows = new Map<string, SessionWatchRow>();
    for (const e of out) {
      if (e.type === 'reset') for (const r of e.rows) rows.set(r.rowKey, r);
      if (e.type === 'upsert') rows.set(e.rowKey, e.row);
      if (e.type === 'remove') rows.delete(e.rowKey);
    }
    expect([...rows.values()]).toEqual([expect.objectContaining({ sessionId: 'ses_remote', machine: 'yosemite-s1',
      observerTerminals: [expect.objectContaining({ device: 'zion', terminalId: 'oc-1' })] })]);
  });

  it('agents ps drops a sessionless --device shim once its owner answered', () => {
    const shim = { context: 'terminal' as const, kind: 'opencode', launchId: 'L1', terminalId: 'oc-1', ...relayedTo({ machine: 'yosemite-s1' }, 'zion') };
    const owner = { context: 'terminal' as const, kind: 'opencode', sessionId: 'ses_remote', launchId: 'L1', machine: 'yosemite-s1' };
    expect(dedupeByMachineSession([shim, owner], ['yosemite-s1'])).toEqual([owner]);
    expect(dedupeByMachineSession([shim], [])).toEqual([shim]);
    // The owner answered but has no row for this launch yet (slow or failed start): the tab stays.
    expect(dedupeByMachineSession([shim], ['yosemite-s1'])).toEqual([shim]);
  });
});
