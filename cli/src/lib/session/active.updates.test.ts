import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { postFeedStatus } from '../feed-post.js';
import { appendActivityEvent } from '../feed/activity.js';
import { foldUpdates, type ActiveSession } from './active.js';

let dir: string;
let defs: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-updates-'));
  defs = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-updates-defs-'));
  process.env.AGENTS_PROJECTS_DIR = defs;
});
afterEach(() => {
  delete process.env.AGENTS_PROJECTS_DIR;
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(defs, { recursive: true, force: true });
});

function post(sessionId: string, title: string, ts: string, opts: { level?: 'milestone' | 'important'; blocked?: boolean } = {}) {
  postFeedStatus({
    title, text: `${title} body`, sessionId, activityRoot: dir, ts, ...opts,
    env: { AGENTS_SYNC_MACHINE_ID: 'box' }, listEntries: () => [], readEntry: () => undefined, startPid: 1,
  });
}

function row(sessionId: string, extra: Partial<ActiveSession> = {}): ActiveSession {
  return { sessionId, ...extra } as ActiveSession;
}

describe('foldUpdates', () => {
  it('puts every post on the row oldest first with its level, skipping tool activity', () => {
    post('s1', 'First milestone', '2026-12-06T08:00:00.000Z');
    post('s1', 'Need a key', '2026-12-06T08:30:00.000Z', { blocked: true });
    post('s1', 'Shipped 1.2.3', '2026-12-06T09:00:00.000Z', { level: 'important' });
    appendActivityEvent({ ts: '2026-12-06T09:05:00.000Z', event: 'tool.bash', sessionId: 's1', mailboxId: 's1', host: 'box', runtime: 'headless', detail: 'ls' }, dir);

    const rows = [row('s1')];
    foldUpdates(rows, dir);
    expect(rows[0].updates?.map(u => [u.title, u.level])).toEqual([
      ['First milestone', 'milestone'], ['Need a key', 'blocked'], ['Shipped 1.2.3', 'important'],
    ]);
    expect(rows[0].updates?.at(-1)).toEqual({
      title: 'Shipped 1.2.3', detail: 'Shipped 1.2.3 body', atMs: Date.parse('2026-12-06T09:00:00.000Z'), level: 'important',
    });
  });

  it('keeps only the newest 20 posts', () => {
    for (let i = 0; i < 25; i++) post('s2', `Post ${i}`, new Date(Date.parse('2026-12-06T08:00:00.000Z') + i * 60_000).toISOString());
    const rows = [row('s2')];
    foldUpdates(rows, dir);
    expect(rows[0].updates).toHaveLength(20);
    expect(rows[0].updates?.[0].title).toBe('Post 5');
  });

  it('clears the field when the session has no post', () => {
    const stale = [{ title: 'old', detail: '', atMs: 1, level: 'milestone' as const }];
    const rows = [row('s4', { updates: stale })];
    foldUpdates(rows, dir);
    expect(rows[0].updates).toBeUndefined();
  });
});
