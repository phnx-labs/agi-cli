import { describe, expect, it } from 'vitest';
import { SessionProjection } from './projection.js';
import { toSessionWatchRow, type SessionWatchEnvelope, type SessionWatchRow } from './remote/watch.js';

const row = (scope: string, extra: Partial<SessionWatchRow> = {}) => ({ ...toSessionWatchRow(scope, { context: 'terminal', kind: 'codex', sessionId: 'exact-id', status: 'running', machine: 'worker' }), ...extra });
const reset = (scope: string, rows: SessionWatchRow[]): SessionWatchEnvelope => ({ version: 1, type: 'reset', streamId: scope, sequence: 1, capturedAt: 1, scope, rows });
const update = (scope: string, r: SessionWatchRow): SessionWatchEnvelope => ({ ...reset(scope, []), type: 'upsert', rowKey: r.rowKey, row: r });
function client() {
  const projection = new SessionProjection();
  const rows = new Map<string, SessionWatchRow>();
  const take = (events: SessionWatchEnvelope[]) => {
    for (const e of events) {
      if (e.type === 'reset') { for (const [key, r] of rows) if (r.sourceDevice === e.scope) rows.delete(key); for (const r of e.rows) rows.set(r.rowKey, r); }
      if (e.type === 'upsert') rows.set(e.rowKey, e.row);
      if (e.type === 'remove') rows.delete(e.rowKey);
    }
    return [...rows.values()];
  };
  return {
    rows,
    apply: (event: SessionWatchEnvelope) => take(projection.apply(event)),
    tabs: (self: string, tabs: Parameters<SessionProjection['setTabConnections']>[1]) => take(projection.setTabConnections(self, tabs, 2)),
  };
}

describe('execution-owned session projection', () => {
  it.each([true, false])('converges regardless of launcher-first=%s without borrowing launcher state', launcherFirst => {
    const c = client();
    const launcher = reset('desktop', [row('desktop', { terminalId: 'tab', viewingIn: 'VSCodium', status: 'idle' })]);
    const owner = reset('worker', [row('worker', { attachments: [{ path: '/uploads/diagram.png', name: 'diagram.png', type: 'image' }] as SessionWatchRow['attachments'], preview: 'real progress', firstUserMessage: 'real request', status: 'running' })]);
    c.apply(launcherFirst ? launcher : owner);
    const rows = c.apply(launcherFirst ? owner : launcher);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ sourceDevice: 'worker', machine: 'worker', status: 'running', preview: 'real progress', firstUserMessage: 'real request', observerTerminals: expect.arrayContaining([expect.objectContaining({ device: 'desktop', terminalId: 'tab' })]) });
    expect(rows[0].terminalId).toBeUndefined();
    expect(rows[0].attachments).toEqual([{ path: '/uploads/diagram.png', name: 'diagram.png', type: 'image' }]);
  });

  it('an observer tab names the workspace its window has open, so the editor can say which window holds it', () => {
    const c = client();
    c.apply(reset('worker', [row('worker')]));
    const rows = c.apply(reset('desktop', [row('desktop', { terminalId: 'tab', viewingIn: 'VSCodium', workspaceDir: '/Users/me/src/agents-cli' })]));
    expect(rows[0].observerTerminals).toEqual([expect.objectContaining({ device: 'desktop', terminalId: 'tab', workspaceDir: '/Users/me/src/agents-cli' })]);
  });

  it('a desktop tab with no transcript of its own folds into the device that has it, even when the tab claims the desktop', () => {
    const c = client();
    c.apply(reset('desktop', [row('desktop', { terminalId: 'tab', machine: 'desktop', status: 'unknown', sessionFile: undefined })]));
    const rows = c.apply(reset('worker', [row('worker', { sessionFile: '/w/s.jsonl', status: 'idle' })]));
    expect(rows.filter(r => r.sessionId === 'exact-id')).toHaveLength(1);
    expect(rows[0]).toMatchObject({ machine: 'worker', status: 'idle', observerTerminals: [expect.objectContaining({ device: 'desktop', terminalId: 'tab' })] });
  });

  it('retains owner on disconnect, replaces on reconnect, and refuses stale launcher resurrection', () => {
    const c = client();
    c.apply(reset('desktop', [row('desktop')]));
    const owned = row('worker', { preview: 'owner', status: 'waiting' });
    c.apply(reset('worker', [owned]));
    expect(c.apply({ ...reset('worker', []), type: 'scope', status: 'unavailable' })[0].status).toBe('waiting');
    expect(c.apply(update('desktop', row('desktop', { preview: 'stale' })))[0].preview).toBe('owner');
    expect(c.apply(reset('worker', []))).toEqual([]);
    expect(c.apply(update('desktop', row('desktop', { preview: 'still stale' })))).toEqual([]);
    expect(c.apply(reset('worker', [owned]))).toHaveLength(1);
    expect(c.apply({ ...reset('worker', []), type: 'remove', rowKey: owned.rowKey })).toEqual([]);
  });

  it('lets genuine live owner beat history and stale richer launcher, then displays owner history', () => {
    const c = client();
    c.apply(reset('desktop', [row('desktop', { preview: 'stale', lastActivityMs: 999 })]));
    const history = row('worker', { previous: true, rowKey: 'history', preview: 'old', lastActivityMs: 99 });
    const live = row('worker', { preview: '', lastActivityMs: 1 });
    expect(c.apply(reset('worker', [history, live]))[0].preview).toBe('');
    expect(c.apply({ ...reset('worker', []), type: 'remove', rowKey: live.rowKey })[0]).toMatchObject({ previous: true, preview: 'old' });
  });

  it('binds a remote run to the desktop tab that dispatched it, once, from the owner row alone (PHNX-4263)', () => {
    const c = client();
    const origin = { device: 'zion', terminalId: 'cx-tab' };
    const [only] = c.apply(reset('worker', [row('worker', { launchId: 'launch', terminalId: 'cx-tab', originTerminal: origin })]));
    const onZion = (r: SessionWatchRow) => r.observerTerminals!.filter(item => item.device === 'zion');
    expect(onZion(only)).toEqual([{ device: 'zion', terminalId: 'cx-tab', launchId: 'launch', viewingIn: null }]);
    const [merged] = c.apply(reset('zion', [row('zion', { launchId: 'launch', terminalId: 'cx-tab', viewingIn: 'VSCodium' })]));
    expect(onZion(merged)).toEqual([expect.objectContaining({ terminalId: 'cx-tab', viewingIn: 'VSCodium' })]);
  });

  it('leaves a row without a foreign origin unchanged', () => {
    expect(client().apply(reset('worker', [row('worker')]))[0].observerTerminals).toEqual([]);
    const local = row('worker', { terminalId: 'tab', originTerminal: { device: 'worker', terminalId: 'tab' } });
    expect(client().apply(reset('worker', [local]))[0].observerTerminals).toEqual([expect.objectContaining({ device: 'worker', terminalId: 'tab' })]);
  });

  it('retires an id-less placeholder only through unambiguous exact launch identity', () => {
    const c = client();
    c.apply(reset('desktop', [row('desktop', { sessionId: undefined, launchId: 'launch', terminalId: 'tab' })]));
    const rows = c.apply(reset('worker', [row('worker', { launchId: 'launch', preview: 'actual' })]));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ sessionId: 'exact-id', preview: 'actual', observerTerminals: expect.arrayContaining([expect.objectContaining({ device: 'desktop', terminalId: 'tab' })]) });
  });

  it('does not join different exact ids, harnesses, or execution owners', () => {
    const c = client();
    expect(c.apply(reset('worker', [row('worker'), row('worker', { rowKey: 'two', sessionId: 'exact-id-2' }), row('worker', { rowKey: 'three', kind: 'claude' })]))).toHaveLength(3);
    expect(c.apply(reset('peer', [row('peer', { machine: 'peer' })]))).toHaveLength(4);
  });

  describe("this machine's tab onto a remote session (PHNX-4685)", () => {
    it('a reconnecting tab marks the desktop entry on the worker row, and clears when the link is back', () => {
      const c = client();
      c.apply(reset('worker', [row('worker')]));
      c.apply(reset('desktop', [row('desktop', { terminalId: 'tab', viewingIn: 'VSCodium' })]));
      const down = c.tabs('desktop', new Map([['exact-id', { state: 'reconnecting', host: 'worker', sinceMs: 1_000 }]]));
      expect(down[0].observerTerminals).toEqual([expect.objectContaining({ device: 'desktop', terminalId: 'tab', connection: { state: 'reconnecting', sinceMs: 1_000 } })]);
      const back = c.tabs('desktop', new Map());
      expect(back[0].observerTerminals?.[0].connection).toBeUndefined();
    });

    it('a dead tab whose agent still runs gets a desktop entry with no terminal, so the card can offer to reopen it', () => {
      const c = client();
      const rows = c.apply(reset('worker', [row('worker')]));
      expect(rows[0].observerTerminals).toEqual([]);
      const gone = c.tabs('desktop', new Map([['exact-id', { state: 'dropped', host: 'worker' }]]));
      expect(gone[0].observerTerminals).toEqual([{ device: 'desktop', viewingIn: null, connection: { state: 'dropped' } }]);
    });

    it('says nothing for an ended session, or when the ledger names a different machine than the one running it', () => {
      const c = client();
      c.apply(reset('worker', [row('worker', { previous: true })]));
      expect(c.tabs('desktop', new Map([['exact-id', { state: 'dropped', host: 'worker' }]]))[0].observerTerminals).toEqual([]);
      const d = client();
      d.apply(reset('worker', [row('worker')]));
      expect(d.tabs('desktop', new Map([['exact-id', { state: 'dropped', host: 'other-box' }]]))[0].observerTerminals).toEqual([]);
    });
  });
});
