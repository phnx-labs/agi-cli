import { afterAll, beforeAll, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const savedHome = process.env.HOME;
const savedProfile = process.env.USERPROFILE;
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-fork-'));
process.env.HOME = process.env.USERPROFILE = home;
let discover: typeof import('./discover.js');
let db: typeof import('./db.js');
const child = '22222222-2222-4222-8222-222222222222';
const parent = '11111111-1111-4111-8111-111111111111';
const fixture = fs.readFileSync(new URL('./testdata/codex-native-fork.jsonl', import.meta.url), 'utf8');
beforeAll(async () => { db = await import('./db.js'); discover = await import('./discover.js'); });
afterAll(() => {
  db.closeDB();
  if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
  if (savedProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = savedProfile;
  fs.rmSync(home, { recursive: true, force: true });
});

it('keeps native child ownership through full and incremental inherited metadata', async () => {
  const file = path.join(home, 'fork.jsonl');
  const lines = fixture.trimEnd().split('\n');
  fs.writeFileSync(file, lines[0] + '\n');
  const before = fs.statSync(file);
  const first = await discover.scanCodexSessionResumable(file, null, before.mtimeMs, before.size);
  fs.appendFileSync(file, lines.slice(1).join('\n') + '\n');
  const after = fs.statSync(file);
  const resumed = await discover.scanCodexSessionResumable(file, first.newState, after.mtimeMs, after.size, before.mtimeMs);
  const full = await discover.scanCodexSessionResumable(file, null, after.mtimeMs, after.size);
  expect(resumed.mode).toBe('incremental');
  expect(resumed.scan).toEqual(full.scan);
  expect(resumed.scan).toMatchObject({ sessionId: child, cwd: '/workspace/child', timestamp: '2026-09-06T08:05:00.000Z', version: '0.153.4', model: 'child-model' });
  expect(resumed.scan.gitBranch).toBeUndefined();
});

it('repairs unchanged poisoned parent and child rows even in a cold backup directory', async () => {
  const dir = path.join(home, '.agents', '.history', 'backups', 'codex', '2026-09-06', 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  const childPath = path.join(dir, `rollout-${child}.jsonl`);
  const parentPath = path.join(dir, `rollout-${parent}.jsonl`);
  fs.writeFileSync(childPath, fixture);
  fs.writeFileSync(parentPath, fixture.split('\n')[1] + '\n');
  await discover.discoverSessions({ agent: 'codex', all: true });
  expect(db.getSessionById(child)?.filePath).toBe(childPath);
  const before = fs.statSync(childPath);
  db.getDB().prepare('UPDATE sessions SET file_path = ?, cwd = ? WHERE id = ?').run(childPath, '/workspace/poisoned', parent);
  db.getDB().prepare('DELETE FROM sessions WHERE id = ?').run(child);
  db.getDB().prepare('UPDATE scan_ledger SET extractor_version = ?, scanned_at = ?').run(db.CONTENT_INDEX_VERSION - 1, 1);
  discover.__resetCodexScanBranchCountsForTest();
  await discover.discoverSessions({ agent: 'codex', all: true });
  expect(discover.__codexScanBranchCountsForTest().full).toBeGreaterThanOrEqual(2);
  expect(db.getSessionById(parent)).toMatchObject({ filePath: parentPath, cwd: '/workspace/parent' });
  expect(db.getSessionById(child)).toMatchObject({ filePath: childPath, cwd: '/workspace/child', version: '0.153.4' });
  expect(fs.statSync(childPath).mtimeMs).toBe(before.mtimeMs);
  expect(fs.statSync(childPath).size).toBe(before.size);
  expect(db.ftsSearch('independent child').map(row => row.sessionId)).toContain(child);
  const versions = db.getDB().prepare('SELECT extractor_version FROM scan_ledger').all() as { extractor_version: number }[];
  expect(versions.every(row => row.extractor_version === db.CONTENT_INDEX_VERSION)).toBe(true);
});

it('removes a poisoned parent binding and tool ledger when only the child rollout exists', async () => {
  const orphanChild = '44444444-4444-4444-8444-444444444444';
  const absentParent = '33333333-3333-4333-8333-333333333333';
  const dir = path.join(home, '.agents', '.history', 'backups', 'codex', '2026-09-07', 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `rollout-${orphanChild}.jsonl`);
  const content = fixture.replaceAll(child, orphanChild).replaceAll(parent, absentParent);
  fs.writeFileSync(file, content);
  const stat = fs.statSync(file);
  db.upsertSession({ id: absentParent, shortId: absentParent.slice(0, 8), agent: 'codex', filePath: file,
    timestamp: '2026-09-06T08:00:00.000Z', cwd: '/workspace/poisoned' }, 'poisoned parent evidence');
  db.getDB().prepare('INSERT INTO scan_ledger (file_path, file_mtime_ms, file_size, scanned_at, extractor_version) VALUES (?, ?, ?, ?, ?)')
    .run(file, stat.mtimeMs, stat.size, 1, db.CONTENT_INDEX_VERSION - 1);
  db.getDB().prepare('INSERT INTO tool_scan_ledger (session_id, file_path, file_mtime_ms, file_size, extractor_version, indexed_at, call_count, evidence_bytes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(absentParent, file, stat.mtimeMs, stat.size, 1, 1, 0, 0);

  await discover.discoverSessions({ agent: 'codex', all: true });

  expect(db.getSessionById(absentParent)).toBeFalsy();
  expect(db.getSessionById(orphanChild)).toMatchObject({ filePath: file, cwd: '/workspace/child' });
  expect(db.ftsSearch('poisoned parent evidence').map(row => row.sessionId)).not.toContain(absentParent);
  expect(db.getDB().prepare('SELECT session_id FROM tool_scan_ledger WHERE file_path = ?').get(file)).toEqual({ session_id: orphanChild });
  expect(fs.readFileSync(file, 'utf8')).toBe(content);
});

it('normalizes Codex nested cache/reasoning and preserves fork-only usage across replayed, reset, empty, orphan, and appended forks', async () => {
  const dir = path.join(home, '.agents', '.history', 'backups', 'codex', '2026-07-14', 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  const tc = (ts: string, input: number, cached: number, output: number, reasoning: number) =>
    JSON.stringify({
      timestamp: ts,
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: {
            input_tokens: input,
            cached_input_tokens: cached,
            output_tokens: output,
            reasoning_output_tokens: reasoning,
            total_tokens: input + output,
          },
        },
      },
    });
  const meta = (id: string, ts: string, model: string, forkedFromId?: string) =>
    JSON.stringify({
      timestamp: ts,
      type: 'session_meta',
      payload: { id, timestamp: ts, cwd: '/workspace/tok', model, ...(forkedFromId ? { forked_from_id: forkedFromId } : {}) },
    });

  const parentId = '55555555-5555-4555-8555-555555555555';
  const replayForkId = '66666666-6666-4666-8666-666666666666';
  const shiftedForkId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const grandchildForkId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const resetForkId = '77777777-7777-4777-8777-777777777777';
  const emptyForkId = '88888888-8888-4888-8888-888888888888';
  const orphanForkId = '99999999-9999-4999-8999-999999999999';
  const selfForkId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const missingParentId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

  const parentEvents = [
    meta(parentId, '2026-07-14T10:00:00.000Z', 'gpt-5'),
    tc('2026-07-14T10:01:00.000Z', 1000, 800, 100, 40),
    tc('2026-07-14T10:01:20.000Z', 2000, 1650, 175, 65),
    tc('2026-07-14T10:02:00.000Z', 3000, 2500, 250, 90),
  ];
  fs.writeFileSync(path.join(dir, `rollout-${parentId}.jsonl`), parentEvents.join('\n') + '\n');

  const replayPath = path.join(dir, `rollout-${replayForkId}.jsonl`);
  fs.writeFileSync(replayPath, [
    meta(replayForkId, '2026-07-14T10:01:30.000Z', 'gpt-5', parentId),
    tc('2026-07-14T10:01:31.000Z', 1000, 800, 100, 40),
    tc('2026-07-14T10:01:40.000Z', 1500, 1200, 150, 60),
  ].join('\n') + '\n');

  fs.writeFileSync(path.join(dir, `rollout-${shiftedForkId}.jsonl`), [
    meta(shiftedForkId, '2026-07-14T10:02:05.000Z', 'gpt-5', parentId),
    tc('2026-07-14T10:02:06.000Z', 2000, 1650, 175, 65),
    tc('2026-07-14T10:02:06.100Z', 2000, 1650, 175, 65),
    tc('2026-07-14T10:02:07.000Z', 3000, 2500, 250, 90),
    tc('2026-07-14T10:02:15.000Z', 3600, 3000, 310, 110),
  ].join('\n') + '\n');

  fs.writeFileSync(path.join(dir, `rollout-${grandchildForkId}.jsonl`), [
    meta(grandchildForkId, '2026-07-14T10:01:45.000Z', 'gpt-5', replayForkId),
    tc('2026-07-14T10:01:46.000Z', 1000, 800, 100, 40),
    tc('2026-07-14T10:01:47.000Z', 1500, 1200, 150, 60),
    tc('2026-07-14T10:01:50.000Z', 1800, 1450, 180, 70),
  ].join('\n') + '\n');

  fs.writeFileSync(path.join(dir, `rollout-${resetForkId}.jsonl`), [
    meta(resetForkId, '2026-07-14T10:05:00.000Z', 'gpt-5', parentId),
    tc('2026-07-14T10:05:10.000Z', 400, 300, 40, 10),
  ].join('\n') + '\n');

  fs.writeFileSync(path.join(dir, `rollout-${emptyForkId}.jsonl`), [
    meta(emptyForkId, '2026-07-14T10:02:10.000Z', 'gpt-5', parentId),
    tc('2026-07-14T10:02:11.000Z', 1000, 800, 100, 40),
  ].join('\n') + '\n');

  fs.writeFileSync(path.join(dir, `rollout-${orphanForkId}.jsonl`), [
    meta(orphanForkId, '2026-07-14T10:06:00.000Z', 'gpt-5', missingParentId),
    tc('2026-07-14T10:06:10.000Z', 700, 500, 70, 20),
  ].join('\n') + '\n');

  fs.writeFileSync(path.join(dir, `rollout-${selfForkId}.jsonl`), [
    meta(selfForkId, '2026-07-14T10:07:00.000Z', 'gpt-5', selfForkId),
    tc('2026-07-14T10:07:10.000Z', 600, 400, 60, 15),
  ].join('\n') + '\n');

  await discover.discoverSessions({ agent: 'codex', all: true });

  expect(db.getSessionById(parentId)).toMatchObject({
    inputTokens: 500,
    cacheReadTokens: 2500,
    outputTokens: 250,
    tokenCount: 3250,
  });
  expect(db.getSessionById(replayForkId)).toMatchObject({
    inputTokens: 100,
    cacheReadTokens: 400,
    outputTokens: 50,
    tokenCount: 550,
  });
  expect(db.getSessionById(shiftedForkId)).toMatchObject({
    inputTokens: 100,
    cacheReadTokens: 500,
    outputTokens: 60,
    tokenCount: 660,
  });
  expect(db.getSessionById(grandchildForkId)).toMatchObject({
    inputTokens: 50,
    cacheReadTokens: 250,
    outputTokens: 30,
    tokenCount: 330,
  });
  expect(db.getSessionById(resetForkId)).toMatchObject({
    inputTokens: 100,
    cacheReadTokens: 300,
    outputTokens: 40,
    tokenCount: 440,
  });
  expect(db.getSessionById(emptyForkId)).toMatchObject({
    inputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    tokenCount: 0,
  });
  expect(db.getSessionById(emptyForkId)?.costUsd).toBeUndefined();
  expect(db.getSessionById(emptyForkId)?.costUsdNoCache).toBeUndefined();
  expect(db.getSessionById(orphanForkId)).toMatchObject({
    inputTokens: 200,
    cacheReadTokens: 500,
    outputTokens: 70,
    tokenCount: 770,
  });
  expect(db.getSessionById(selfForkId)).toMatchObject({
    inputTokens: 200,
    cacheReadTokens: 400,
    outputTokens: 60,
    tokenCount: 660,
  });

  const { costOfUsage, costOfUsageNoCache } = await import('../pricing/index.js');
  expect(db.getSessionById(replayForkId)?.costUsd).toBeCloseTo(
    costOfUsage({ model: 'gpt-5', inputTokens: 100, cacheReadTokens: 400, outputTokens: 50 }),
    10,
  );
  expect(db.getSessionById(replayForkId)?.costUsdNoCache).toBeCloseTo(
    costOfUsageNoCache({ model: 'gpt-5', inputTokens: 100, cacheReadTokens: 400, outputTokens: 50 }),
    10,
  );

  fs.appendFileSync(replayPath, tc('2026-07-14T10:01:55.000Z', 1900, 1500, 190, 70) + '\n');
  const bumped = new Date(Date.now() + 5000);
  fs.utimesSync(replayPath, bumped, bumped);
  db.getDB().prepare('UPDATE scan_ledger SET scanned_at = ?').run(Date.now() - 60_000);
  discover.__resetCodexScanBranchCountsForTest();
  await discover.discoverSessions({ agent: 'codex', all: true });
  expect(discover.__codexScanBranchCountsForTest().incremental).toBeGreaterThanOrEqual(1);
  expect(db.getSessionById(replayForkId)).toMatchObject({
    inputTokens: 200,
    cacheReadTokens: 700,
    outputTokens: 90,
    tokenCount: 990,
  });
});
