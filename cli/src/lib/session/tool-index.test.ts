import { afterAll, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-cli-tool-index-'));
process.env.HOME = TEST_HOME;
process.env.TEST_API_TOKEN = 'literal-secret-value-789';

const { closeDB, getDB, upsertSession, upsertSessionsBatch, querySessionsMissingToolIndex, querySessionsForDeferredToolIndex } = await import('./db.js');
const { parseSession } = await import('@phnx-labs/sessions-cli/reader');
const { TOOL_INDEX_VERSION } = await import('@phnx-labs/sessions-cli/reader');
const {
  ensureToolIndex,
  BACKFILL_MAX_STREAM_SOURCE_BYTES,
  MIN_SLICED_TICK_BYTES,
} = await import('./tool-index.js');
const { COLLECTION_BYTE_BUDGET } = await import('./tool-store.js');
type SessionMeta = import('@phnx-labs/sessions-cli/reader').SessionMeta;

afterAll(() => {
  closeDB();
  delete process.env.TEST_API_TOKEN;
  fs.rmSync(TEST_HOME, { recursive: true, force: true });
});

function writeClaudeSession(name: string): SessionMeta {
  const filePath = path.join(TEST_HOME, `${name}.jsonl`);
  const lines = [
    { type: 'assistant', timestamp: '2026-08-03T00:00:00Z', message: { content: [
      { type: 'tool_use', id: 'git-call', name: 'Bash', input: { command: 'TOKEN=literal-secret-value-789 git merge topic' } },
    ] } },
    { type: 'user', timestamp: '2026-08-03T00:00:01Z', message: { content: [
      { type: 'tool_result', tool_use_id: 'git-call', content: 'merge completed' },
    ] } },
    { type: 'assistant', timestamp: '2026-08-03T00:00:02Z', message: { content: [
      { type: 'tool_use', id: 'gh-call', name: 'Bash', input: { command: 'gh pr view' } },
    ] } },
    { type: 'user', timestamp: '2026-08-03T00:00:03Z', message: { content: [
      { type: 'tool_result', tool_use_id: 'gh-call', content: 'CONFLICT in src/app.ts', is_error: true },
    ] } },
  ];
  fs.writeFileSync(filePath, lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
  const meta = {
    id: `${name}-session`, shortId: name.slice(0, 8), agent: 'claude',
    timestamp: '2026-08-03T00:00:00Z', filePath, machine: 'test-box',
  } as SessionMeta;
  upsertSession(meta, name);
  return meta;
}

describe('tool-call index', () => {
  it('indexes each call once, with secrets redacted before they reach SQLite', async () => {
    const session = writeClaudeSession('two-calls');
    const first = await ensureToolIndex([session]);
    expect(first).toMatchObject({ indexedFiles: 1, indexedCalls: 2, remainingFiles: 0, complete: true });

    const rows = getDB().prepare(`
      SELECT source_call_id, tool, input, outcome FROM tool_calls WHERE session_id = ? ORDER BY ordinal
    `).all(session.id) as Array<{ source_call_id: string; tool: string; input: string; outcome: string }>;
    expect(rows.map((row) => [row.source_call_id, row.outcome])).toEqual([['git-call', 'ok'], ['gh-call', 'error']]);
    expect(JSON.stringify(rows)).not.toContain('literal-secret-value-789');
    expect(rows[0].input).toContain('git merge topic');
  });

  it('serves a warm index without reparsing the transcript', async () => {
    const session = writeClaudeSession('warm-cache');
    await ensureToolIndex([session]);
    const warm = await ensureToolIndex([session]);
    expect(warm).toMatchObject({ indexedFiles: 0, indexedCalls: 0, remainingFiles: 0, complete: true });
  });

  it('keeps repeated static program sites and their coverage after the transcript is unavailable', async () => {
    const filePath = path.join(TEST_HOME, 'repeated-programs.jsonl');
    const session = {
      id: 'repeated-programs-session', shortId: 'repeated', agent: 'claude',
      timestamp: '2026-08-03T00:00:00Z', filePath, machine: 'test-box',
    } as SessionMeta;
    fs.writeFileSync(filePath, JSON.stringify({
      type: 'assistant', timestamp: session.timestamp, message: { content: [{
        type: 'tool_use', id: 'repeated-call', name: 'Bash',
        input: { command: 'git status; git diff' },
      }] },
    }) + '\n');
    upsertSession(session, 'repeated programs');
    await ensureToolIndex([session]);
    fs.renameSync(filePath, `${filePath}.offline`);

    expect(getDB().prepare(`
      SELECT o.program, o.role FROM tool_program_occurrences o
      JOIN tool_calls c ON c.call_key = o.call_key
      WHERE c.session_id = ? ORDER BY o.occurrence_ordinal
    `).all(session.id)).toEqual([
      { program: 'git', role: 'effective' },
      { program: 'git', role: 'effective' },
    ]);
  });

  it('advances only one bounded backfill chunk', async () => {
    const sessions = [writeClaudeSession('chunk-one'), writeClaudeSession('chunk-two')];
    const coverage = await ensureToolIndex(sessions, { maxFiles: 1, maxBytes: 1024 * 1024 });
    expect(coverage.indexedFiles).toBe(1);
    expect(coverage.remainingFiles).toBe(1);
    expect(coverage.complete).toBe(false);
  });

  it('admits one transcript larger than the batch budget so backfill cannot wedge', async () => {
    const session = writeClaudeSession('oversized');
    const coverage = await ensureToolIndex([session], { maxFiles: 1, maxBytes: 1 });
    expect(coverage).toMatchObject({ indexedFiles: 1, skippedFiles: 0, remainingFiles: 0, complete: true });
  });

  it('streams JSONL and drops a record larger than 1 MiB without losing later calls', async () => {
    const filePath = path.join(TEST_HOME, 'streamed-oversized-record.jsonl');
    const session = {
      id: 'streamed-oversized-record-session', shortId: 'streamed', agent: 'claude',
      timestamp: '2026-08-03T00:00:00Z', filePath,
    } as SessionMeta;
    const start = { type: 'assistant', timestamp: session.timestamp, message: { content: [
      { type: 'tool_use', id: 'stream-call', name: 'Bash', input: { command: 'git status' } },
    ] } };
    const finish = { type: 'user', timestamp: '2026-08-03T00:00:01Z', message: { content: [
      { type: 'tool_result', tool_use_id: 'stream-call', content: 'clean' },
    ] } };
    fs.writeFileSync(filePath, `${JSON.stringify(start)}\n${'x'.repeat(1024 * 1024 + 1)}\n${JSON.stringify(finish)}\n`);
    upsertSession(session, 'streamed');

    const coverage = await ensureToolIndex([session]);
    expect(coverage).toMatchObject({ indexedFiles: 1, skippedFiles: 0, limitedFiles: 1, complete: false });
    expect(getDB().prepare(`SELECT tool, outcome FROM tool_calls WHERE session_id = ? ORDER BY ordinal`).all(session.id))
      .toEqual([
        { tool: 'Bash', outcome: 'ok' },
        { tool: 'index_limit', outcome: 'unknown' },
      ]);
  });

  it('records a limit without reading a streaming transcript over 64 MiB', async () => {
    const filePath = path.join(TEST_HOME, 'oversized-streaming-session.jsonl');
    fs.closeSync(fs.openSync(filePath, 'w'));
    fs.truncateSync(filePath, BACKFILL_MAX_STREAM_SOURCE_BYTES + 1);
    const session = {
      id: 'oversized-streaming-session', shortId: 'oversize', agent: 'claude',
      timestamp: '2026-08-03T00:00:00Z', filePath,
    } as SessionMeta;
    upsertSession(session, 'oversized streaming transcript');

    const coverage = await ensureToolIndex([session]);
    expect(coverage).toMatchObject({ indexedFiles: 1, limitedFiles: 1, remainingFiles: 0, complete: false });
    expect(getDB().prepare(`SELECT tool, input FROM tool_calls WHERE session_id = ?`).get(session.id))
      .toEqual({
        tool: 'index_limit',
        input: 'Transcript exceeds the 64 MiB safe streaming tool-backfill limit.',
      });
  });

  it('does not materialize oversized transcripts for non-streaming harness parsers', async () => {
    const filePath = path.join(TEST_HOME, 'oversized-droid-session.jsonl');
    fs.closeSync(fs.openSync(filePath, 'w'));
    fs.truncateSync(filePath, 16 * 1024 * 1024 + 1);
    const session = {
      id: 'oversized-droid-session', shortId: 'oversize', agent: 'droid',
      timestamp: '2026-08-03T00:00:00Z', filePath,
    } as SessionMeta;
    upsertSession(session, 'oversized droid');

    await ensureToolIndex([session]);
    expect(getDB().prepare(`SELECT tool, input FROM tool_calls WHERE session_id = ?`).get(session.id))
      .toEqual({
        tool: 'index_limit',
        input: 'Transcript exceeds the 16 MiB safe in-memory tool-backfill parser limit.',
      });
  });

  it('keys Kimi freshness and source limits to wire.jsonl instead of the small state file', async () => {
    const sessionDir = path.join(TEST_HOME, 'kimi', 'session_wire-source');
    const wireDir = path.join(sessionDir, 'agents', 'main');
    const statePath = path.join(sessionDir, 'state.json');
    const wirePath = path.join(wireDir, 'wire.jsonl');
    fs.mkdirSync(wireDir, { recursive: true });
    fs.writeFileSync(statePath, '{}');
    const wireCall = (id: string, command: string, output: string) => [
      { type: 'context.append_loop_event', time: 1, event: { type: 'tool.call', toolCallId: id, name: 'Bash', args: { command } } },
      { type: 'context.append_loop_event', time: 2, event: { type: 'tool.result', toolCallId: id, result: { output } } },
    ].map((row) => JSON.stringify(row)).join('\n') + '\n';
    fs.writeFileSync(wirePath, wireCall('one', 'git status', 'clean'));
    const session = {
      id: 'session_wire-source', shortId: 'wire-sou', agent: 'kimi',
      timestamp: '2026-08-03T00:00:00Z', filePath: statePath,
    } as SessionMeta;
    upsertSession(session, 'kimi wire source');

    await ensureToolIndex([session]);
    expect(getDB().prepare(`SELECT input, output FROM tool_calls WHERE session_id = ? ORDER BY ordinal`).all(session.id))
      .toEqual([{ input: 'git status', output: 'clean' }]);

    fs.appendFileSync(wirePath, wireCall('two', 'gh pr view', 'open'));
    const refreshed = await ensureToolIndex([session]);
    expect(refreshed.indexedFiles).toBe(1);
    expect(getDB().prepare(`SELECT input, output FROM tool_calls WHERE session_id = ? ORDER BY ordinal`).all(session.id))
      .toEqual([
        { input: 'git status', output: 'clean' },
        { input: 'gh pr view', output: 'open' },
      ]);

    const oversizedStatePath = path.join(TEST_HOME, 'kimi', 'session_oversized-wire', 'state.json');
    const oversizedWirePath = path.join(path.dirname(oversizedStatePath), 'agents', 'main', 'wire.jsonl');
    fs.mkdirSync(path.dirname(oversizedWirePath), { recursive: true });
    fs.writeFileSync(oversizedStatePath, '{}');
    fs.closeSync(fs.openSync(oversizedWirePath, 'w'));
    fs.truncateSync(oversizedWirePath, 16 * 1024 * 1024 + 1);
    const oversizedSession = {
      id: 'session_oversized-wire', shortId: 'oversize', agent: 'kimi',
      timestamp: session.timestamp, filePath: oversizedStatePath,
    } as SessionMeta;
    upsertSession(oversizedSession, 'oversized kimi wire');
    await ensureToolIndex([oversizedSession]);
    expect(getDB().prepare(`SELECT tool, input FROM tool_calls WHERE session_id = ?`).get(oversizedSession.id))
      .toEqual({
        tool: 'index_limit',
        input: 'Transcript exceeds the 16 MiB safe in-memory tool-backfill parser limit.',
      });
  });
});

describe('the session-index daemon tick', () => {
  it('tool-indexes a historical session the incremental scan never re-read, then leaves it alone', async () => {
    const { runDeferredToolIndex } = await import('../daemon-ticks.js');
    const session = writeClaudeSession('historical');
    const calls = () => (getDB().prepare(`SELECT count(*) AS n FROM tool_calls WHERE session_id = ?`).get(session.id) as { n: number }).n;
    expect(calls()).toBe(0);

    expect((await runDeferredToolIndex()).indexed).toBeGreaterThanOrEqual(1);
    expect(calls()).toBe(2);
    expect((await runDeferredToolIndex()).indexed).toBe(0);
  });
});

describe('historical tool backfill makes progress past transcripts it cannot read', () => {
  it('reaches a readable session behind more dead rows than one query returns', async () => {
    const at = (minute: number) => `2099-01-01T00:${String(minute).padStart(2, '0')}:00Z`;
    const row = (name: string, filePath: string, minute: number) => {
      const meta = {
        id: `${name}-session`, shortId: name.slice(0, 8), agent: 'claude',
        timestamp: at(minute), lastActivity: at(minute), filePath, machine: 'test-box',
      } as SessionMeta;
      upsertSession(meta, name);
      return meta;
    };
    const archived = row('archived', path.join(TEST_HOME, 'archived.jsonl'), 9);
    getDB().prepare('UPDATE sessions SET archived_at = 1 WHERE id = ?').run(archived.id);
    const remote = row('remote-host', path.join(TEST_HOME, 'remote-host.jsonl'), 10);
    getDB().prepare(`UPDATE sessions SET file_path = '' WHERE id = ?`).run(remote.id);
    const missing = [8, 7, 6].map((m) => row(`gone-${m}`, path.join(TEST_HOME, `never-written-${m}.jsonl`), m));
    const unreadableDir = path.join(TEST_HOME, 'a-directory.jsonl');
    fs.mkdirSync(unreadableDir);
    const unreadable = row('unreadable', unreadableDir, 5);
    const readable = { ...writeClaudeSession('older-readable'), timestamp: at(1), lastActivity: at(1) } as SessionMeta;
    upsertSession(readable, 'older-readable');
    const LIMIT = 3;
    const queued = () => querySessionsMissingToolIndex(LIMIT, TOOL_INDEX_VERSION).map((s) => s.id);

    expect(queued()).toEqual(missing.map((m) => m.id));
    for (let tick = 0; tick < 2; tick++) {
      await ensureToolIndex(querySessionsMissingToolIndex(LIMIT, TOOL_INDEX_VERSION), { maxFiles: 1 });
    }
    expect(queued()[0]).toBe(readable.id);
    expect((await ensureToolIndex(querySessionsMissingToolIndex(LIMIT, TOOL_INDEX_VERSION), { maxFiles: 1 })).indexedFiles).toBe(1);
    expect(queued()).not.toContain(readable.id);

    const reasons = getDB().prepare(`
      SELECT session_id, input FROM tool_calls WHERE tool = 'index_limit' AND session_id IN (?, ?, ?)
    `).all(missing[0].id, unreadable.id, archived.id) as Array<{ session_id: string; input: string }>;
    expect(reasons).toEqual(expect.arrayContaining([
      { session_id: missing[0].id, input: 'Transcript is not on this machine.' },
      { session_id: unreadable.id, input: expect.stringContaining('Transcript could not be read for tool backfill: EISDIR') },
    ]));
    expect(reasons.some((r) => r.session_id === archived.id)).toBe(false);
  });
});

describe('the daemon reads a large resumable transcript in bounded slices', () => {
  function writeManyCalls(name: string, count: number, minute: number, opts: { hugeAt?: number; unstamped?: boolean } = {}): SessionMeta {
    const filePath = path.join(TEST_HOME, `${name}.jsonl`);
    const lines: string[] = [];
    for (let i = 0; i < count; i++) {
      if (i === opts.hugeAt) lines.push(JSON.stringify({ type: 'user', timestamp: '2026-08-03T00:00:00Z', message: { content: 'x'.repeat(1_200_000) } }));
      lines.push(JSON.stringify({ type: 'assistant', timestamp: '2026-08-03T00:00:00Z', message: { content: [
        { type: 'tool_use', id: `${name}-${i}`, name: 'Bash', input: { command: `echo ${i} ${'p'.repeat(200)}` } },
      ] } }));
      lines.push(JSON.stringify({ type: 'user', timestamp: '2026-08-03T00:00:01Z', message: { content: [
        { type: 'tool_result', tool_use_id: `${name}-${i}`, content: 'done' },
      ] } }));
    }
    fs.writeFileSync(filePath, lines.join('\n') + '\n');
    const stat = fs.statSync(filePath);
    const at = `2098-01-01T00:${String(minute).padStart(2, '0')}:00Z`;
    const meta = { id: `${name}-session`, shortId: name.slice(0, 8), agent: 'claude', timestamp: at, lastActivity: at, filePath, machine: 'test-box' } as SessionMeta;
    if (opts.unstamped) upsertSession(meta, name);
    else upsertSession(meta, name, { fileMtimeMs: stat.mtimeMs, fileSize: stat.size } as never);
    return meta;
  }
  async function drain(meta: SessionMeta, slice: number): Promise<number> {
    let passes = 0;
    while (querySessionsMissingToolIndex(50, TOOL_INDEX_VERSION).some((s) => s.id === meta.id) && passes < 40) {
      await ensureToolIndex(querySessionsMissingToolIndex(50, TOOL_INDEX_VERSION).filter((s) => s.id === meta.id), { maxSliceBytes: slice });
      passes++;
    }
    return passes;
  }
  const ids = (sessionId: string) => (getDB().prepare(
    `SELECT source_call_id FROM tool_calls WHERE session_id = ? AND tool <> 'index_limit' ORDER BY ordinal`,
  ).all(sessionId) as Array<{ source_call_id: string }>).map((r) => r.source_call_id.replace(/^[^-]+-/, ''));

  it('indexes the same calls across several passes as one full read', async () => {
    const whole = writeManyCalls('whole', 40, 2);
    await ensureToolIndex([whole]);
    const sliced = writeManyCalls('sliced', 40, 1);
    const size = fs.statSync(sliced.filePath).size;
    const slice = 2048;
    let passes = 0;
    while (querySessionsMissingToolIndex(50, TOOL_INDEX_VERSION).some((s) => s.id === sliced.id) && passes < 20) {
      await ensureToolIndex(querySessionsMissingToolIndex(50, TOOL_INDEX_VERSION).filter((s) => s.id === sliced.id), { maxSliceBytes: slice });
      passes++;
    }
    expect(passes).toBeGreaterThanOrEqual(Math.floor(size / slice));
    expect(ids(sliced.id)).toEqual(ids(whole.id));
    expect(ids(sliced.id)).toHaveLength(40);
  });

  it('finishes a transcript whose session row carries no size stamp', async () => {
    const unstamped = writeManyCalls('unstamped', 40, 3, { unstamped: true });
    const passes = await drain(unstamped, 2048);
    expect(passes).toBeGreaterThan(1);
    expect(passes).toBeLessThan(40);
    expect(ids(unstamped.id)).toHaveLength(40);
  });

  it('stops a sliced read at the same per-session call cap as a whole read', async () => {
    const whole = writeManyCalls('capwhole', 10_050, 6);
    await ensureToolIndex([whole]);
    const sliced = writeManyCalls('capsliced', 10_050, 5);
    await drain(sliced, 512 * 1024);
    const rows = (id: string) => getDB().prepare(
      `SELECT SUM(tool <> 'index_limit') AS calls, SUM(tool = 'index_limit') AS markers FROM tool_calls WHERE session_id = ?`,
    ).get(id) as { calls: number; markers: number };
    expect(rows(whole.id)).toEqual({ calls: 10_000, markers: 1 });
    expect(rows(sliced.id)).toEqual({ calls: 10_000, markers: 1 });
    expect(ids(sliced.id)).toEqual(ids(whole.id));
    expect(querySessionsMissingToolIndex(50, TOOL_INDEX_VERSION).map((s) => s.id)).not.toContain(sliced.id);
  }, 60_000);

  it('keeps calls that complete in order under the collector byte budget across slices, as a whole read does', async () => {
    const big = (name: string, minute: number) => {
      const filePath = path.join(TEST_HOME, `${name}.jsonl`);
      const lines: string[] = [];
      for (let i = 0; i < 400; i++) {
        lines.push(JSON.stringify({ type: 'assistant', timestamp: '2026-08-03T00:00:00Z', message: { content: [
          { type: 'tool_use', id: `${name}-${i}`, name: 'Bash', input: { command: `echo ${i} ${'the quick brown fox jumps over a lazy dog '.repeat(360 + (i % 7) * 3)}` } },
        ] } }));
        lines.push(JSON.stringify({ type: 'user', timestamp: '2026-08-03T00:00:01Z', message: { content: [
          { type: 'tool_result', tool_use_id: `${name}-${i}`, content: 'all good here, nothing to see '.repeat(30) },
        ] } }));
      }
      fs.writeFileSync(filePath, lines.join('\n') + '\n');
      const st = fs.statSync(filePath);
      const at = `2098-01-01T01:${String(minute).padStart(2, '0')}:00Z`;
      const meta = { id: `${name}-session`, shortId: name.slice(0, 8), agent: 'claude', timestamp: at, lastActivity: at, filePath, machine: 'test-box' } as SessionMeta;
      upsertSession(meta, name, { fileMtimeMs: st.mtimeMs, fileSize: st.size } as never);
      return meta;
    };
    const whole = big('bytewhole', 2);
    await ensureToolIndex([whole]);
    const sliced = big('byteslice', 1);
    await drain(sliced, 256 * 1024);
    const summary = (id: string) => getDB().prepare(
      `SELECT SUM(tool <> 'index_limit') AS calls, SUM(tool = 'index_limit') AS markers, SUM(CASE WHEN tool <> 'index_limit' THEN evidence_bytes ELSE 0 END) AS bytes FROM tool_calls WHERE session_id = ?`,
    ).get(id) as { calls: number; markers: number; bytes: number };
    expect(summary(whole.id).markers).toBe(1);
    expect(summary(whole.id).calls).toBeLessThan(400);
    expect(summary(sliced.id)).toEqual(summary(whole.id));
    expect(ids(sliced.id)).toEqual(ids(whole.id));
  }, 60_000);

  it('bounds a slice inside a record far larger than the slice and resumes past it', async () => {
    const filePath = path.join(TEST_HOME, 'giant-record.jsonl');
    const call = (i: number) => [
      JSON.stringify({ type: 'assistant', timestamp: '2026-08-03T00:00:00Z', message: { content: [{ type: 'tool_use', id: `g-${i}`, name: 'Bash', input: { command: `echo ${i}` } }] } }),
      JSON.stringify({ type: 'user', timestamp: '2026-08-03T00:00:01Z', message: { content: [{ type: 'tool_result', tool_use_id: `g-${i}`, content: 'ok' }] } }),
    ].join('\n');
    const giant = JSON.stringify({ type: 'user', timestamp: '2026-08-03T00:00:00Z', message: { content: 'z'.repeat(6 * 1024 * 1024) } });
    fs.writeFileSync(filePath, [call(0), giant, call(1)].join('\n') + '\n');
    const st = fs.statSync(filePath);
    const meta = { id: 'giant-record', shortId: 'giantrec', agent: 'claude', timestamp: '2098-01-01T02:00:00Z', lastActivity: '2098-01-01T02:00:00Z', filePath, machine: 'test-box' } as SessionMeta;
    upsertSession(meta, 'giant', { fileMtimeMs: st.mtimeMs, fileSize: st.size } as never);
    const slice = 512 * 1024;
    const covered: number[] = [];
    for (let pass = 0; pass < 40 && querySessionsMissingToolIndex(50, TOOL_INDEX_VERSION).some((s) => s.id === meta.id); pass++) {
      await ensureToolIndex([meta], { maxSliceBytes: slice });
      covered.push((getDB().prepare(`SELECT file_size FROM tool_scan_ledger WHERE session_id = ?`).get(meta.id) as { file_size: number }).file_size);
    }
    const steps = covered.map((c, i) => c - (i === 0 ? 0 : covered[i - 1]));
    expect(Math.max(...steps.slice(0, -1))).toBeLessThanOrEqual(slice + 1024 * 1024 + 64 * 1024);
    expect(covered.at(-1)).toBe(st.size);
    expect(ids(meta.id)).toEqual(['0', '1']);
    expect((getDB().prepare(`SELECT COUNT(*) AS n FROM tool_calls WHERE session_id = ? AND tool = 'index_limit'`).get(meta.id) as { n: number }).n).toBe(1);
  }, 60_000);

  it('leaves a partial backfill to finish when the index scan appends to the same transcript', async () => {
    const meta = writeManyCalls('interleave', 40, 7);
    await ensureToolIndex([meta], { maxSliceBytes: 2048 });
    const partial = () => (getDB().prepare(`SELECT file_mtime_ms FROM tool_scan_ledger WHERE session_id = ?`).get(meta.id) as { file_mtime_ms: number }).file_mtime_ms;
    expect(partial()).toBe(-1);
    const st = fs.statSync(meta.filePath);
    upsertSessionsBatch([{
      meta, content: '', scan: { fileMtimeMs: st.mtimeMs, fileSize: st.size },
      toolCalls: [{ ordinal: 39, timestamp: '2026-08-03T00:00:00Z', tool: 'Bash', programs: [], programOccurrences: [], input: 'echo late', outcome: 'ok', sourceCallId: 'interleave-39' }],
      toolScan: { fileMtimeMs: st.mtimeMs, fileSize: st.size }, toolIndexMode: 'append', toolResume: null,
    } as never]);
    expect(partial()).toBe(-1);
    await drain(meta, 2048);
    expect(ids(meta.id)).toHaveLength(40);
  });

  const PROSE = 'Long notes about the build follow, written out in full so the record is large but not a tool call. ';
  const use = (id: string, command: string) => JSON.stringify({ type: 'assistant', timestamp: '2026-08-03T00:00:00Z', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } });
  const result = (id: string, content: string) => JSON.stringify({ type: 'user', timestamp: '2026-08-03T00:00:01Z', message: { content: [{ type: 'tool_result', tool_use_id: id, content }] } });
  const note = (bytes: number) => JSON.stringify({ type: 'user', timestamp: '2026-08-03T00:00:00Z', message: { content: PROSE.repeat(Math.ceil(bytes / PROSE.length)) } });
  const register = (name: string, lines: string[], minute: number): SessionMeta => {
    const filePath = path.join(TEST_HOME, `${name}.jsonl`);
    fs.writeFileSync(filePath, lines.join('\n') + '\n');
    const st = fs.statSync(filePath);
    const at = `2098-01-01T03:${String(minute).padStart(2, '0')}:00Z`;
    const meta = { id: `${name}-session`, shortId: name.slice(0, 8), agent: 'claude', timestamp: at, lastActivity: at, filePath, machine: 'test-box' } as SessionMeta;
    upsertSession(meta, name, { fileMtimeMs: st.mtimeMs, fileSize: st.size } as never);
    return meta;
  };
  const markers = (id: string) => (getDB().prepare(`SELECT COUNT(*) AS n FROM tool_calls WHERE session_id = ? AND tool = 'index_limit'`).get(id) as { n: number }).n;
  const fillerCommand = (i: number) => `echo ${String(i).padStart(6, '0')} ${'checking the build output for the release notes, line by line. '.repeat(11)}`;

  it('drops a stored call whose result, read in a later slice, would pass the byte budget', async () => {
    const probe = register('dropprobe', [use('dropprobe-000000', fillerCommand(0)), result('dropprobe-000000', 'done')], 10);
    await ensureToolIndex([probe]);
    const perCall = (getDB().prepare(`SELECT evidence_bytes FROM tool_calls WHERE session_id = ?`).get(probe.id) as { evidence_bytes: number }).evidence_bytes;
    const build = (name: string, minute: number) => {
      const pendingProbe = register(`${name}probe`, [use(`${name}-pending`, 'echo the one that waits')], minute + 20);
      return { pendingProbe, make: async () => {
        await ensureToolIndex([pendingProbe]);
        const pendingBytes = (getDB().prepare(`SELECT evidence_bytes FROM tool_calls WHERE session_id = ?`).get(pendingProbe.id) as { evidence_bytes: number }).evidence_bytes;
        let fillers = Math.floor(COLLECTION_BYTE_BUDGET / perCall);
        while (COLLECTION_BYTE_BUDGET - fillers * perCall < pendingBytes) fillers--;
        expect(COLLECTION_BYTE_BUDGET - fillers * perCall).toBeLessThan(pendingBytes + 2000);
        const lines: string[] = [];
        for (let i = 0; i < fillers; i++) lines.push(use(`${name}-${String(i).padStart(6, '0')}`, fillerCommand(i)), result(`${name}-${String(i).padStart(6, '0')}`, 'done'));
        lines.push(use(`${name}-pending`, 'echo the one that waits'), note(600 * 1024));
        lines.push(result(`${name}-pending`, 'The waiting call finally answered with a long report. '.repeat(60)));
        return register(name, lines, minute);
      } };
    };
    const whole = await build('dropwhole', 11).make();
    await ensureToolIndex([whole]);
    const sliced = await build('dropslice', 12).make();
    await drain(sliced, 256 * 1024);
    expect(ids(whole.id)).not.toContain('pending');
    expect(markers(whole.id)).toBe(1);
    expect(ids(sliced.id)).toEqual(ids(whole.id));
    expect(markers(sliced.id)).toBe(1);
    const ledger = (id: string) => getDB().prepare(`SELECT call_count, evidence_bytes FROM tool_scan_ledger WHERE session_id = ?`).get(id);
    const actual = (id: string) => getDB().prepare(`SELECT COUNT(*) AS call_count, SUM(evidence_bytes) AS evidence_bytes FROM tool_calls WHERE session_id = ?`).get(id);
    expect(ledger(sliced.id)).toEqual(actual(sliced.id));
  }, 120_000);

  it('keeps the marker when the collector stops a slice itself and a later slice only finishes an older call', async () => {
    const build = (name: string, minute: number) => {
      const head = [use(`${name}-early`, 'echo started first')];
      for (let i = 0; i < 10_050; i++) head.push(use(`${name}-${i}`, `echo ${i}`), result(`${name}-${i}`, 'ok'));
      const lines = [...head, note(300 * 1024), result(`${name}-early`, 'finished last')];
      return { meta: register(name, lines, minute), headBytes: Buffer.byteLength(head.join('\n') + '\n') };
    };
    const whole = build('ownmarkwhole', 13).meta;
    await ensureToolIndex([whole]);
    const { meta: sliced, headBytes } = build('ownmarkslice', 14);
    await drain(sliced, headBytes + 1024);
    expect(markers(whole.id)).toBe(1);
    expect(ids(whole.id)).toContain('early');
    expect(ids(sliced.id)).toEqual(ids(whole.id));
    expect(markers(sliced.id)).toBe(1);
  }, 120_000);

  it('never reads more than the tick budget, even when a record crosses the last slice', async () => {
    const metas = [0, 1, 2, 3, 4, 5].map((n) => {
      const lines: string[] = [];
      for (let i = 0; i < 12; i++) lines.push(use(`tick${n}-${i}`, `echo ${i}`), result(`tick${n}-${i}`, 'ok'), note(90 * 1024));
      return register(`tickbudget${n}`, lines, 15 + n);
    });
    const budget = 1_380_000;
    let ticks = 0;
    while (ticks < 40 && metas.some((m) => querySessionsMissingToolIndex(100, TOOL_INDEX_VERSION).some((s) => s.id === m.id))) {
      const pending = querySessionsMissingToolIndex(100, TOOL_INDEX_VERSION).filter((s) => metas.some((m) => m.id === s.id));
      const coverage = await ensureToolIndex(pending, { maxBytes: budget, maxSliceBytes: 256 * 1024 });
      expect(coverage.readBytes).toBeLessThanOrEqual(budget);
      expect(coverage.indexedFiles).toBeGreaterThan(0);
      ticks++;
    }
    for (const meta of metas) expect(ids(meta.id)).toHaveLength(12);
  }, 60_000);

  it('bounds the read by the file on disk, not the size the session row last recorded', async () => {
    const lines: string[] = [];
    for (let i = 0; i < 30; i++) lines.push(use(`grown-${i}`, `echo ${i}`), result(`grown-${i}`, 'ok'), note(90 * 1024));
    const meta = register('grownfile', lines, 20);
    upsertSession(meta, 'grownfile', { fileMtimeMs: 1, fileSize: 512 } as never);
    let ticks = 0;
    while (ticks < 40 && querySessionsMissingToolIndex(100, TOOL_INDEX_VERSION).some((s) => s.id === meta.id)) {
      const coverage = await ensureToolIndex([meta], { maxBytes: MIN_SLICED_TICK_BYTES, maxSliceBytes: 256 * 1024 });
      expect(coverage.readBytes).toBeLessThanOrEqual(MIN_SLICED_TICK_BYTES);
      ticks++;
    }
    expect(ticks).toBeGreaterThan(1);
    expect(ids(meta.id)).toHaveLength(30);
  }, 60_000);

  it('refuses a sliced tick budget too small to hold one whole record', async () => {
    const meta = register('tinybudget', [use('tinybudget-0', 'echo 0'), result('tinybudget-0', 'ok')], 23);
    await expect(ensureToolIndex([meta], { maxBytes: MIN_SLICED_TICK_BYTES - 1, maxSliceBytes: 512 })).rejects.toThrow(/at least \d+ bytes so one whole record fits/);
  }, 60_000);

  it('finishes a partial backfill after the transcript is truncated under it', async () => {
    const lines: string[] = [];
    for (let i = 0; i < 40; i++) lines.push(use(`trunc-${i}`, `echo ${i}`), result(`trunc-${i}`, 'ok'));
    const meta = register('truncated', lines, 21);
    await ensureToolIndex([meta], { maxSliceBytes: 2048 });
    expect((getDB().prepare(`SELECT file_mtime_ms FROM tool_scan_ledger WHERE session_id = ?`).get(meta.id) as { file_mtime_ms: number }).file_mtime_ms).toBe(-1);
    fs.writeFileSync(meta.filePath, lines.slice(0, 4).join('\n') + '\n');
    await ensureToolIndex([meta], { maxSliceBytes: 2048 });
    expect(querySessionsMissingToolIndex(100, TOOL_INDEX_VERSION).map((s) => s.id)).not.toContain(meta.id);
    expect(ids(meta.id)).toEqual(['0', '1']);
  });

  it('keeps the call cap and its marker when the index scan appends to a capped session', async () => {
    const lines: string[] = [];
    for (let i = 0; i < 10_050; i++) lines.push(use(`capappend-${i}`, `echo ${i}`), result(`capappend-${i}`, 'ok'));
    const meta = register('capappend', lines, 22);
    await ensureToolIndex([meta]);
    const st = fs.statSync(meta.filePath);
    upsertSessionsBatch([{
      meta, content: '', scan: { fileMtimeMs: st.mtimeMs + 1, fileSize: st.size + 10 },
      toolCalls: [{ ordinal: 10_050, timestamp: '2026-08-03T00:00:00Z', tool: 'Bash', programs: [], programOccurrences: [], input: 'echo late', outcome: 'ok', sourceCallId: 'capappend-late' }],
      toolScan: { fileMtimeMs: st.mtimeMs + 1, fileSize: st.size + 10 }, toolIndexMode: 'append', toolResume: null,
    } as never]);
    expect(ids(meta.id)).toHaveLength(10_000);
    expect(ids(meta.id)).not.toContain('late');
    expect(markers(meta.id)).toBe(1);
  }, 60_000);

  it('reports a sliced pass that left a transcript partial as incomplete', async () => {
    const lines: string[] = [];
    for (let i = 0; i < 40; i++) lines.push(use(`halfway-${i}`, `echo ${i}`), result(`halfway-${i}`, 'ok'));
    const meta = register('halfway', lines, 24);
    const coverage = await ensureToolIndex([meta], { maxSliceBytes: 2048 });
    expect(coverage).toMatchObject({ indexedFiles: 1, complete: false });
    expect(coverage.remainingFiles).toBeGreaterThanOrEqual(1);
  });

  it('indexes every session that shares a transcript, then the session behind them', async () => {
    const lines = [use('sharedpath-0', 'echo 0'), result('sharedpath-0', 'ok')];
    const owner = register('sharedpath', lines, 25);
    await ensureToolIndex([owner]);
    for (let n = 0; n < 25; n++) {
      const at = `2098-01-01T04:${String(n).padStart(2, '0')}:00Z`;
      upsertSession({ ...owner, id: `sharedpath-twin-${n}`, shortId: `twin${n}`, timestamp: at, lastActivity: at } as SessionMeta, `twin${n}`);
    }
    const behind = register('behindtwins', [use('behindtwins-0', 'echo 0'), result('behindtwins-0', 'ok')], 26);
    getDB().prepare(`UPDATE sessions SET last_activity = '2097-01-01T00:00:00Z' WHERE id = ?`).run(behind.id);
    let ticks = 0;
    while (ticks < 5 && querySessionsMissingToolIndex(100, TOOL_INDEX_VERSION).some((s) => s.id === behind.id || s.id.startsWith('sharedpath-twin'))) {
      const coverage = await ensureToolIndex(querySessionsMissingToolIndex(100, TOOL_INDEX_VERSION), { maxFiles: 20, maxBytes: 20 * 1024 * 1024, maxSliceBytes: 4 * 1024 * 1024 });
      expect(coverage.skippedFiles).toBe(0);
      ticks++;
    }
    expect(ticks).toBeLessThanOrEqual(3);
    for (let n = 0; n < 25; n++) expect(ids(`sharedpath-twin-${n}`)).toEqual(['0']);
    expect(ids(behind.id)).toEqual(['0']);
  });

  it('lets a live session take over a transcript an archived session indexed', async () => {
    const lines = [use('handover-0', 'echo 0'), result('handover-0', 'ok')];
    const old = register('handover', lines, 27);
    await ensureToolIndex([old]);
    getDB().prepare(`UPDATE sessions SET archived_at = 1 WHERE id = ?`).run(old.id);
    const live = { ...old, id: 'handover-live', shortId: 'handlive' } as SessionMeta;
    upsertSession(live, 'handover-live');
    expect(querySessionsMissingToolIndex(500, TOOL_INDEX_VERSION).map((s) => s.id)).toContain(live.id);
    await ensureToolIndex([live], { maxSliceBytes: 4 * 1024 * 1024 });
    expect(querySessionsMissingToolIndex(500, TOOL_INDEX_VERSION).map((s) => s.id)).not.toContain(live.id);
    expect(ids(live.id)).toEqual(['0']);
    expect(ids(old.id)).toEqual(['0']);
  });

  it('steps past a record bigger than a slice, keeps every later call, and keeps the marker', async () => {
    const huge = writeManyCalls('hugerec', 40, 4, { hugeAt: 10 });
    const passes = await drain(huge, 2048);
    expect(passes).toBeLessThan(40);
    expect(ids(huge.id)).toHaveLength(40);
    const marker = getDB().prepare(`SELECT COUNT(*) AS n FROM tool_calls WHERE session_id = ? AND tool = 'index_limit'`).get(huge.id) as { n: number };
    expect(marker.n).toBe(1);
  });
});

describe('a transcript that disappears keeps the evidence already indexed', () => {
  it('adds a marker and keeps the calls, and the deferred queue skips archived and path-less rows', async () => {
    const meta = writeClaudeSession('vanishing');
    await ensureToolIndex([meta]);
    const before = (getDB().prepare(`SELECT COUNT(*) AS n FROM tool_calls WHERE session_id = ? AND tool <> 'index_limit'`).get(meta.id) as { n: number }).n;
    expect(before).toBeGreaterThan(0);
    fs.rmSync(meta.filePath);
    await ensureToolIndex([meta], { verifySourceStamps: true });
    const after = getDB().prepare(`SELECT tool FROM tool_calls WHERE session_id = ?`).all(meta.id) as Array<{ tool: string }>;
    expect(after.filter((r) => r.tool !== 'index_limit')).toHaveLength(before);
    expect(after.filter((r) => r.tool === 'index_limit')).toHaveLength(1);

    const grok = (id: string, filePath: string) => {
      const m = { id, shortId: id.slice(0, 8), agent: 'grok', timestamp: '2098-03-01T00:00:00Z', lastActivity: '2098-03-01T00:00:00Z', filePath, machine: 'test-box' } as SessionMeta;
      upsertSession(m, id);
      return m;
    };
    const archived = grok('archived-grok', path.join(TEST_HOME, 'archived-chat_history.jsonl'));
    getDB().prepare('UPDATE sessions SET archived_at = 1 WHERE id = ?').run(archived.id);
    const pathless = grok('pathless-grok', path.join(TEST_HOME, 'pathless-chat_history.jsonl'));
    getDB().prepare(`UPDATE sessions SET file_path = '' WHERE id = ?`).run(pathless.id);
    const deferred = querySessionsForDeferredToolIndex(200).map((s) => s.id);
    expect(deferred).not.toContain(archived.id);
    expect(deferred).not.toContain(pathless.id);
  });
});

describe('the index scan repairs a marked tool index when the transcript changes', () => {
  function grokLines(ids: string[]): string {
    return ids.map((id) => [
      { type: 'assistant', content: `running ${id}`, tool_calls: [{ id, name: 'shell', arguments: { command: `echo ${id}` } }] },
      { type: 'tool_result', tool_call_id: id, content: 'ok', is_error: false },
    ].map((line) => JSON.stringify(line)).join('\n')).join('\n') + '\n';
  }
  const stored = (sessionId: string) => (getDB().prepare(
    `SELECT tool, source_call_id FROM tool_calls WHERE session_id = ? ORDER BY ordinal`,
  ).all(sessionId) as Array<{ tool: string; source_call_id: string | null }>);

  it('indexes a transcript that comes back after "not on this machine", and re-indexes one that shrank', async () => {
    const filePath = path.join(TEST_HOME, 'returning-chat_history.jsonl');
    const meta = { id: 'returning-grok', shortId: 'returnin', agent: 'grok', timestamp: '2098-02-01T00:00:00Z', lastActivity: '2098-02-01T00:00:00Z', filePath, machine: 'test-box' } as SessionMeta;
    upsertSession(meta, 'returning');
    await ensureToolIndex([meta]);
    expect(stored(meta.id).map((r) => r.tool)).toEqual(['index_limit']);

    const scanNow = () => {
      const st = fs.statSync(filePath);
      upsertSessionsBatch([{ meta, content: '', scan: { fileMtimeMs: st.mtimeMs, fileSize: st.size }, events: parseSession(filePath, 'grok') }]);
    };
    fs.writeFileSync(filePath, grokLines(['r1', 'r2', 'r3']));
    scanNow();
    expect(stored(meta.id).map((r) => r.source_call_id)).toEqual(['r1', 'r2', 'r3']);
    expect(querySessionsMissingToolIndex(50, TOOL_INDEX_VERSION).map((s) => s.id)).not.toContain(meta.id);

    fs.writeFileSync(filePath, grokLines(['s1']));
    scanNow();
    expect(stored(meta.id).map((r) => r.source_call_id)).toEqual(['s1']);
  });
});
