import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { SessionMeta } from '@phnx-labs/sessions-cli/reader';

const realHome = process.env.HOME;
const realUserProfile = process.env.USERPROFILE;
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-previous-rows-'));
process.env.HOME = tmpHome;
process.env.USERPROFILE = tmpHome;

let db: typeof import('../db.js');
let readPreviousSessionsForWatch: typeof import('./watch.js').readPreviousSessionsForWatch;
let toPreviousSessionWatchRow: typeof import('./watch.js').toPreviousSessionWatchRow;
const scope = 'test-device';
const now = Date.now();

function seed(meta: Partial<SessionMeta> & Pick<SessionMeta, 'id' | 'agent'>, exists: boolean): void {
  const filePath = path.join(tmpHome, `${meta.id}.jsonl`);
  if (exists) fs.writeFileSync(filePath, '{}\n');
  const timestamp = meta.timestamp ?? new Date(now - 2 * 60 * 60 * 1_000).toISOString();
  db.upsertSession({
    shortId: meta.id.slice(0, 8),
    timestamp,
    lastActivity: meta.lastActivity ?? timestamp,
    machine: scope,
    filePath,
    ...meta,
  } as SessionMeta, 'fixture', {
    fileMtimeMs: exists ? fs.statSync(filePath).mtimeMs : now,
    fileSize: exists ? fs.statSync(filePath).size : 0,
  });
}

beforeAll(async () => {
  db = await import('../db.js');
  ({ readPreviousSessionsForWatch, toPreviousSessionWatchRow } = await import('./watch.js'));
  db.getDB();
});

afterAll(() => {
  db.closeDB();
  process.env.HOME = realHome;
  process.env.USERPROFILE = realUserProfile;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe('readPreviousSessionsForWatch', () => {
  it('filters newer ineligible rows before applying the 50-row cap', () => {
    for (let i = 0; i < 60; i++) {
      const timestamp = new Date(now - i * 1_000).toISOString();
      seed({ id: `missing-${i}`, agent: 'codex', timestamp, lastActivity: timestamp }, false);
      seed({ id: `noclaw-${i}`, agent: 'openclaw', timestamp, lastActivity: timestamp }, true);
    }
    for (let i = 0; i < 25; i++) {
      const timestamp = new Date(now - 24 * 60 * 60 * 1_000 - i * 1_000).toISOString();
      seed({ id: `eligible-codex-${i}`, agent: 'codex', timestamp, lastActivity: timestamp }, true);
      seed({ id: `eligible-grok-${i}`, agent: 'grok', timestamp, lastActivity: timestamp }, true);
    }

    const rows = readPreviousSessionsForWatch(scope);
    expect(rows).toHaveLength(50);
    expect(rows.every((row) => row.id.startsWith('eligible-'))).toBe(true);
    expect(rows.every((row) => row.filePath && fs.existsSync(row.filePath))).toBe(true);
    expect(rows.some((row) => row.agent === 'grok')).toBe(true);
  });
});

describe('toPreviousSessionWatchRow', () => {
  it('reports the indexed model for a session the timeline pass never folded', () => {
    seed({ id: 'grok-unfolded', agent: 'grok', model: 'grok-4.7' }, true);
    const indexed = db.getSessionById('grok-unfolded')!;
    expect(db.readSessionTimelineAny('grok-unfolded')).toBeUndefined();
    expect(toPreviousSessionWatchRow(scope, indexed, []).model).toBe('grok-4.7');
  });

  it('keeps a parked session parked after its process is gone, so it stays rejoinable', async () => {
    const { writeDetachRecord, clearDetachRecord } = await import('../detached.js');
    seed({ id: 'parked-after-detach', agent: 'claude' }, true);
    const indexed = db.getSessionById('parked-after-detach')!;
    expect(toPreviousSessionWatchRow(scope, indexed, []).presence).toBeUndefined();
    writeDetachRecord({ sessionId: indexed.id, agent: 'claude', headlessPid: 0, headlessStartTime: null, detachedAtMs: now });
    expect(toPreviousSessionWatchRow(scope, indexed, []).presence).toBe('parked');
    clearDetachRecord(indexed.id);
  });
});
