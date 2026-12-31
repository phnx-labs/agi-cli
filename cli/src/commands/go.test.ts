import { describe, it, expect } from 'vitest';
import {
  describeWhere,
  filterLivePool,
  remoteAttachEndedNotice,
  localLiveSelectorMatches,
  shouldSkipRemoteSweep,
  isDefinitiveLiveMatch,
  matchEditorTab,
  editorTabsForSelector,
  type Where,
} from './go.js';
import { SSH_CONN_FAILURE_CODE } from '../lib/ssh-exec.js';
import { HOST_HEARTBEAT_STALE_MS } from '../lib/session/host-link.js';
import type { ActiveSession } from '../lib/session/active.js';

function s(over: Partial<ActiveSession>): ActiveSession {
  return { context: 'terminal', kind: 'claude', status: 'running', ...over } as ActiveSession;
}

describe('describeWhere — which jump path a live session takes', () => {
  const self = 'zion';

  it('local tmux → attach its tmux, label carries the pane', () => {
    const w = describeWhere(s({ machine: self, provenance: { mux: { kind: 'tmux', pane: '%3' } } as never }), self);
    expect(w.label).toContain('%3');
    expect(w.action).toBe('attach its tmux');
  });

  it('remote tmux → ssh + attach on the host', () => {
    const w = describeWhere(s({ machine: 'yosemite-s0', provenance: { mux: { kind: 'tmux', pane: '%117' } } as never }), self);
    expect(w.label).toContain('yosemite-s0');
    expect(w.action).toContain('ssh');
    expect(w.action).toContain('yosemite-s0');
  });

  it('local Ghostty (no mux) → focus its tab', () => {
    const w = describeWhere(s({ machine: self, host: 'ghostty' }), self);
    expect(w.action).toBe('focus its Ghostty tab');
  });

  it('remote non-tmux → open a shell on the host', () => {
    const w = describeWhere(s({ machine: 'yosemite-s1', host: 'bash' }), self);
    expect(w.action).toContain('shell');
    expect(w.action).toContain('yosemite-s1');
  });

  it('local, no attach rail → refuse (resume)', () => {
    const w: Where = describeWhere(s({ machine: self, host: 'terminal' }), self);
    expect(w.action).toContain('resume');
  });

  it('remote tmux beats the host check (a remote ghostty-hosted session still ssh-attaches)', () => {
    const w = describeWhere(s({ machine: 'box', host: 'ghostty', provenance: { mux: { kind: 'tmux', pane: '%9' } } as never }), self);
    expect(w.action).toContain('ssh');
  });
});

describe('PHNX-3298 — skip fleet when local already answered a live selector', () => {
  const uuid = 'c1a0de70-3298-4000-8000-000000003298';
  const other = 'c1a0de70-3298-4000-8000-00000000aaaa';
  const unrelated = 'dddddddd-0000-4000-8000-000000000000';

  it('a unique local full UUID is a skip (zero SSH)', () => {
    const local = [s({ sessionId: uuid })];
    expect(localLiveSelectorMatches(local, uuid)).toHaveLength(1);
    expect(shouldSkipRemoteSweep(localLiveSelectorMatches(local, uuid), uuid)).toBe(true);
    expect(shouldSkipRemoteSweep(localLiveSelectorMatches(local, uuid.toUpperCase()), uuid.toUpperCase())).toBe(true);
  });

  it('a unique-enough 8-hex with exactly one local live match skips the fleet', () => {
    const local = [s({ sessionId: uuid }), s({ sessionId: unrelated })];
    const matches = localLiveSelectorMatches(local, 'c1a0de70');
    expect(matches).toHaveLength(1);
    expect(shouldSkipRemoteSweep(matches, 'c1a0de70')).toBe(true);
  });

  it('a unique 4-hex local hit still races the fleet (remote may collide)', () => {
    const local = [s({ sessionId: uuid })];
    const matches = localLiveSelectorMatches(local, 'c1a0');
    expect(matches).toHaveLength(1);
    expect(shouldSkipRemoteSweep(matches, 'c1a0')).toBe(false);
  });

  it('two local matches fail closed without waiting for unanswered peers', () => {
    const local = [s({ sessionId: uuid }), s({ sessionId: other })];
    const matches = localLiveSelectorMatches(local, 'c1a0de70');
    expect(matches).toHaveLength(2);
    expect(shouldSkipRemoteSweep(matches, 'c1a0de70')).toBe(true);
  });

  it('two local 4-hex collisions fail closed without racing the fleet', () => {
    const local = [s({ sessionId: uuid }), s({ sessionId: other })];
    const matches = localLiveSelectorMatches(local, 'c1a0');
    expect(matches).toHaveLength(2);
    expect(shouldSkipRemoteSweep(matches, 'c1a0')).toBe(true);
  });

  it('a genuine miss still races the fleet', () => {
    const local = [s({ sessionId: unrelated })];
    expect(shouldSkipRemoteSweep(localLiveSelectorMatches(local, uuid), uuid)).toBe(false);
    expect(shouldSkipRemoteSweep(localLiveSelectorMatches([], 'c1a0de70'), 'c1a0de70')).toBe(false);
  });

  it('a full UUID is definitive on exact id only', () => {
    expect(isDefinitiveLiveMatch(s({ sessionId: uuid }), uuid)).toBe(true);
    expect(isDefinitiveLiveMatch(s({ sessionId: other }), uuid)).toBe(false);
    expect(isDefinitiveLiveMatch(s({ sessionId: uuid }), 'c1a0de70')).toBe(true);
    expect(isDefinitiveLiveMatch(s({ sessionId: uuid }), 'c1a0')).toBe(false);
  });
});

describe('filterLivePool — focus device + live-state scoping', () => {
  const pool = [
    s({ sessionId: 'a', machine: 'zion', status: 'orphaned' }),
    s({ sessionId: 'b', machine: 'yosemite-s0', status: 'orphaned' }),
    s({ sessionId: 'c', machine: 'yosemite-s0', status: 'running' }),
    s({ sessionId: 'd', machine: 'yosemite-s0', status: 'idle' }),
    s({ sessionId: 'e', machine: 'zion', status: 'crashed' }),
  ];
  const ids = (out: ActiveSession[]) => out.map((x) => x.sessionId);

  it('--device scopes the pool to s.machine === host', () => {
    expect(ids(filterLivePool(pool, { hosts: ['yosemite-s0'] }))).toEqual(['b', 'c', 'd']);
  });

  it('each status filter narrows to matching s.status', () => {
    expect(ids(filterLivePool(pool, { statuses: ['orphaned'] }))).toEqual(['a', 'b']);
    expect(ids(filterLivePool(pool, { statuses: ['crashed'] }))).toEqual(['e']);
    expect(ids(filterLivePool(pool, { statuses: ['idle'] }))).toEqual(['d']);
    expect(ids(filterLivePool(pool, { statuses: ['working'] }))).toEqual(['c']);
  });

  it('several status filters compose as a union', () => {
    expect(ids(filterLivePool(pool, { statuses: ['orphaned', 'crashed'] }))).toEqual(['a', 'b', 'e']);
  });

  it('device + status compose (only that host, only that status)', () => {
    expect(ids(filterLivePool(pool, { hosts: ['yosemite-s0'], statuses: ['orphaned'] }))).toEqual(['b']);
  });

  it('no filters returns the pool untouched (bare focus / focus --local unchanged)', () => {
    expect(filterLivePool(pool, {})).toBe(pool);
    expect(ids(filterLivePool(pool, {}))).toEqual(['a', 'b', 'c', 'd', 'e']);
  });
});

describe('remoteAttachEndedNotice — ControlMaster close leaves the session id (RUSH-3227)', () => {
  const SID = '26d69286-a323-45a0-9a63-d75b90a66730';

  it('a clean detach prints closed + the full id + resume', () => {
    const s = remoteAttachEndedNotice(SID, 'yosemite-m2', 0);
    expect(s).toContain('Connection to yosemite-m2 closed.');
    expect(s).toContain(`Session ${SID}`);
    expect(s).toContain(`agents run auto --resume ${SID}`);
  });

  it('a 255 drop prints dropped, not closed', () => {
    const s = remoteAttachEndedNotice(SID, 'yosemite-m2', SSH_CONN_FAILURE_CODE);
    expect(s).toContain('Connection to yosemite-m2 dropped.');
    expect(s).toContain(`Session ${SID}`);
  });

  it('no session id prints nothing (nothing copyable to hand back)', () => {
    expect(remoteAttachEndedNotice(undefined, 'yosemite-m2', 0)).toBeUndefined();
    expect(remoteAttachEndedNotice('', 'yosemite-m2', 0)).toBeUndefined();
  });
});

describe('matchEditorTab — the VSCodium tab that holds a session on this machine', () => {
  const self = 'zion';
  const tab = (over: Partial<ActiveSession>): ActiveSession =>
    s({ host: 'codium', terminalId: 'cl-1791445191278-7', workspaceDir: '/Users/me/src/agents', pidAlive: true, windowHeartbeatMs: Date.now(), machine: self, ...over });

  it('finds the tab whose session id is the target', () => {
    const target = s({ sessionId: '7e333b52-67e8', machine: self });
    const found = matchEditorTab(target, self, [tab({ sessionId: 'other' }), tab({ sessionId: '7e333b52-67e8', terminalId: 'cl-9' })]);
    expect(found?.terminalId).toBe('cl-9');
  });

  it('finds the local tab that launched a session running on another device', () => {
    const remote = s({ sessionId: '7e333b52-67e8', machine: 'yosemite-m6', originTerminal: { device: self, terminalId: 'cl-1791445191278-7' } });
    expect(matchEditorTab(remote, self, [tab({ sessionId: undefined })])?.terminalId).toBe('cl-1791445191278-7');
  });

  it('ignores an origin tab recorded on a different desktop', () => {
    const remote = s({ sessionId: 'x', machine: 'yosemite-m6', originTerminal: { device: 'mac-mini', terminalId: 'cl-1791445191278-7' } });
    expect(matchEditorTab(remote, self, [tab({ sessionId: undefined })])).toBeUndefined();
  });

  it('skips a dead tab, a tab in a non-editor terminal, and a tab whose window stopped publishing', () => {
    const target = s({ sessionId: 'abc', machine: self });
    expect(matchEditorTab(target, self, [tab({ sessionId: 'abc', pidAlive: false })])).toBeUndefined();
    expect(matchEditorTab(target, self, [tab({ sessionId: 'abc', host: 'ghostty' })])).toBeUndefined();
    const hung = tab({ sessionId: 'abc', windowHeartbeatMs: Date.now() - HOST_HEARTBEAT_STALE_MS - 1 });
    expect(matchEditorTab(target, self, [hung])).toBeUndefined();
  });

  // A card's ▶ opens a tab running `agents ps focus <id>` and files that tab under the session (its pid is ps focus
  // itself): matching it focused the tab and exited, so nothing was recovered (mac-mini, 2026-12-30, PHNX-4867).
  it('never picks the tab it runs in, which AGI EXT filed under the session it opened it to recover', () => {
    const target = s({ sessionId: 'b0f9cd33-38b6', machine: self });
    const recovering = tab({ sessionId: 'b0f9cd33-38b6', terminalId: 'cl-1798683296306-2' });
    expect(matchEditorTab(target, self, [recovering], Date.now(), 'cl-1798683296306-2')).toBeUndefined();
    expect(matchEditorTab(target, self, [recovering], Date.now(), 'cl-other')?.terminalId).toBe('cl-1798683296306-2');
    expect(editorTabsForSelector('b0f9cd33', [recovering], Date.now(), 'cl-1798683296306-2')).toEqual([]);
  });
});

describe('editorTabsForSelector — the fast path a click takes before any fleet sweep', () => {
  const tab = (over: Partial<ActiveSession>): ActiveSession =>
    s({ host: 'codium', terminalId: 'cl-1', workspaceDir: '/w', pidAlive: true, windowHeartbeatMs: Date.now(), ...over });

  it('matches a live editor tab by session id prefix', () => {
    const tabs = [tab({ sessionId: '216c5440-cf08', terminalId: 'cl-a' }), tab({ sessionId: 'e0153fd5-e6e3', terminalId: 'cl-b' })];
    expect(editorTabsForSelector('216c5440', tabs).map((t) => t.terminalId)).toEqual(['cl-a']);
  });

  it('returns every tab an ambiguous prefix names, so the caller falls through to full resolution', () => {
    const tabs = [tab({ sessionId: 'abcdef12-1', terminalId: 'cl-a' }), tab({ sessionId: 'abcdef12-2', terminalId: 'cl-b' })];
    expect(editorTabsForSelector('abcdef12', tabs)).toHaveLength(2);
  });

  it('ignores a prefix shorter than a short id, which may name another session elsewhere in the fleet', () => {
    expect(editorTabsForSelector('216c544', [tab({ sessionId: '216c5440-cf08' })])).toEqual([]);
  });
});

