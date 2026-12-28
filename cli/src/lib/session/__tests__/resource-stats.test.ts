import { describe, it, expect, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-cli-resstats-'));
process.env.HOME = TEST_HOME;

const {
  getDB,
  queryResourceUsageStats,
  resourceUsageCoverage,
  backfillResourceUsage,
} = await import('../db.js');
const { diffZeroInvoked, resolveStatsAgent } = await import('../../../commands/sessions-stats.js');

const SEED_FILES_DIR = path.join(TEST_HOME, 'seed-files');
fs.mkdirSync(SEED_FILES_DIR, { recursive: true });

function seedSession(
  id: string,
  opts: { agent?: string; machine?: string; project?: string; timestamp?: string; filePath?: string } = {},
): void {
  const filePath = opts.filePath ?? path.join(SEED_FILES_DIR, `${id}.jsonl`);
  if (!fs.existsSync(filePath)) fs.writeFileSync(filePath, '');
  getDB().prepare(`
    INSERT INTO sessions (
      id, short_id, agent, version, timestamp, project, cwd, machine,
      file_path, file_mtime_ms, file_size, scanned_at, is_team_origin
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
  `).run(
    id,
    id.slice(0, 8),
    opts.agent ?? 'claude',
    null,
    opts.timestamp ?? '2026-06-01T00:00:00.000Z',
    opts.project ?? 'proj',
    SEED_FILES_DIR,
    opts.machine ?? 'boxA',
    filePath,
    0,
    0,
    0,
  );
}

function seedUsage(
  sessionId: string,
  kind: string,
  name: string,
  opts: { plugin?: string; source?: string; count?: number } = {},
): void {
  getDB().prepare(`
    INSERT INTO session_resource_usage (session_id, kind, name, plugin, source, repo_root, snapshot_sha, count)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(sessionId, kind, name, opts.plugin ?? null, opts.source ?? null, null, null, opts.count ?? 1);
}

function backfillTranscript(): string {
  const lines = [
    { type: 'user', timestamp: '2026-06-28T00:00:00.000Z', cwd: '/home/u/repo', message: { role: 'user', content: 'run the teams skill' } },
    { type: 'assistant', timestamp: '2026-06-28T00:00:10.000Z', uuid: 'a-1', message: { id: 'msg_1', model: 'claude-sonnet-4-5', content: [{ type: 'tool_use', id: 'sk-1', name: 'Skill', input: { skill: 'teams' } }], usage: { input_tokens: 5, output_tokens: 5 } } },
    { type: 'user', timestamp: '2026-06-28T00:00:20.000Z', message: { role: 'user', content: '<command-message>recap</command-message>\n<command-name>/recap</command-name>' } },
    { type: 'assistant', timestamp: '2026-06-28T00:00:30.000Z', uuid: 'a-2', message: { id: 'msg_2', model: 'claude-sonnet-4-5', content: [{ type: 'tool_use', id: 'sk-2', name: 'Skill', input: { skill: 'teams' } }], usage: { input_tokens: 5, output_tokens: 5 } } },
    { type: 'assistant', timestamp: '2026-06-28T00:00:40.000Z', uuid: 'a-3', message: { id: 'msg_3', model: 'claude-sonnet-4-5', content: [{ type: 'tool_use', id: 'sc-1', name: 'SlashCommand', input: { command: '/code:commit fix the bug' } }], usage: { input_tokens: 5, output_tokens: 5 } } },
  ];
  return lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
}

beforeAll(() => {
  seedSession('sessA', { agent: 'claude', machine: 'boxA', timestamp: '2026-06-01T00:00:00.000Z' });
  seedSession('sessB', { agent: 'claude', machine: 'boxA', timestamp: '2026-06-10T00:00:00.000Z' });
  seedSession('sessC', { agent: 'codex', machine: 'boxB', timestamp: '2026-05-01T00:00:00.000Z' });

  seedUsage('sessA', 'skill', 'teams', { source: 'user', count: 2 });
  seedUsage('sessA', 'command', 'recap', { source: 'system', count: 1 });
  seedUsage('sessB', 'skill', 'teams', { source: 'system', count: 3 });
  seedUsage('sessB', 'skill', 'rush:design', { plugin: 'rush', source: 'rush', count: 1 });
  seedUsage('sessC', 'skill', 'teams', { source: 'user', count: 5 });

  const bfPath = path.join(SEED_FILES_DIR, 'sessD.jsonl');
  fs.writeFileSync(bfPath, backfillTranscript());
  seedSession('sessD', { agent: 'claude', machine: 'boxA', project: 'bftest', timestamp: '2026-06-28T00:00:00.000Z', filePath: bfPath });
});

describe('queryResourceUsageStats — aggregate rollup', () => {
  it('counts DISTINCT sessions and SUMs invocations, merging the same resource across source layers', () => {
    const rows = queryResourceUsageStats({});
    const teams = rows.find(r => r.kind === 'skill' && r.name === 'teams');
    expect(teams).toBeDefined();
    expect(teams!.sessions).toBe(3);
    expect(teams!.invocations).toBe(10);
    const names = rows.map(r => `${r.kind}:${r.name}`).sort();
    expect(names).toEqual(['command:recap', 'skill:rush:design', 'skill:teams']);
  });

  it('orders most-invoked first by default, least-invoked first with order:bottom', () => {
    const top = queryResourceUsageStats({});
    expect(top[0].name).toBe('teams');
    const bottom = queryResourceUsageStats({ order: 'bottom' });
    expect(bottom[bottom.length - 1].name).toBe('teams');
  });

  it('honors --top by returning only the first N ranked rows', () => {
    const rows = queryResourceUsageStats({ limit: 1 });
    expect(rows).toHaveLength(1);
    expect(rows[0].name).toBe('teams');
  });

  it('filters to one kind', () => {
    const rows = queryResourceUsageStats({ kind: 'command' });
    expect(rows.map(r => r.name)).toEqual(['recap']);
  });

  it('filters to one plugin via pluginFilter (resource rows, not sessions)', () => {
    const rows = queryResourceUsageStats({ pluginFilter: 'rush' });
    expect(rows).toHaveLength(1);
    expect(rows[0].name).toBe('rush:design');
    expect(rows[0].plugin).toBe('rush');
  });

  it('composes attribution filters (agent, machine, since) through buildSessionWhere', () => {
    const byAgent = queryResourceUsageStats({ agent: 'claude' });
    expect(byAgent.find(r => r.name === 'teams')!.sessions).toBe(2);
    expect(byAgent.find(r => r.name === 'teams')!.invocations).toBe(5);

    const byMachine = queryResourceUsageStats({ machine: 'boxB' });
    expect(byMachine.find(r => r.name === 'teams')!.invocations).toBe(5);

    const bySince = queryResourceUsageStats({ sinceMs: Date.parse('2026-06-05T00:00:00.000Z') });
    expect(bySince.find(r => r.name === 'teams')!.sessions).toBe(1);
    expect(bySince.find(r => r.name === 'teams')!.invocations).toBe(3);
  });
});

describe('resourceUsageCoverage', () => {
  it('reports distinct sessions carrying the signal, sessions scanned, and total indexed', () => {
    const { covered, scanned, total } = resourceUsageCoverage();
    expect(covered).toBe(3);
    expect(total).toBe(4);
    expect(scanned).toBe(0);
  });
});

describe('diffZeroInvoked — the both-ends dead-weight set', () => {
  it('returns installed resources whose identity never appears in the invoked rows, sorted', () => {
    const installed = [
      { kind: 'skill' as const, name: 'teams', plugin: null, source: 'user' },
      { kind: 'skill' as const, name: 'unused-skill', plugin: null, source: 'user' },
      { kind: 'command' as const, name: 'recap', plugin: null, source: 'system' },
      { kind: 'command' as const, name: 'unused-cmd', plugin: null, source: 'system' },
      { kind: 'skill' as const, name: 'rush:design', plugin: 'rush', source: 'rush' },
    ];
    const invoked = queryResourceUsageStats({});
    const zero = diffZeroInvoked(installed, invoked);
    expect(zero.map(r => `${r.kind}:${r.name}`)).toEqual(['command:unused-cmd', 'skill:unused-skill']);
  });
});

describe('backfillResourceUsage — the session-index tick folds history in bounded batches', () => {
  function rowsFor(id: string): Array<{ kind: string; name: string; count: number }> {
    return getDB()
      .prepare(`SELECT kind, name, count FROM session_resource_usage WHERE session_id = ? ORDER BY kind, name`)
      .all(id) as Array<{ kind: string; name: string; count: number }>;
  }

  it('takes at most `limit` sessions per call', () => {
    const one = backfillResourceUsage(1);
    expect(one.scanned).toBe(1);
    getDB().prepare(`DELETE FROM resource_scan_ledger`).run();
  });

  it('derives usage from a real transcript and retries an empty file a bounded number of times, keeping its rows', () => {
    const first = backfillResourceUsage(100);
    expect(first).toMatchObject({ scanned: 4, updated: 1, resourceRows: 3, retrying: 3, failed: 0, gone: 0, oversize: 0 });

    expect(rowsFor('sessD')).toEqual([
      { kind: 'command', name: 'code:commit', count: 1 },
      { kind: 'command', name: 'recap', count: 1 },
      { kind: 'skill', name: 'teams', count: 2 },
    ]);
    expect(getDB().prepare(`SELECT resource_count FROM resource_scan_ledger WHERE session_id = 'sessD'`).get())
      .toEqual({ resource_count: 3 });

    let failed = 0;
    let calls = 1;
    for (let r = backfillResourceUsage(100); r.scanned > 0 && calls < 5; r = backfillResourceUsage(100)) {
      failed += r.failed;
      calls++;
    }
    expect(failed).toBe(3);
    expect(calls).toBeLessThanOrEqual(3);
    expect(rowsFor('sessA')).toEqual([
      { kind: 'command', name: 'recap', count: 1 },
      { kind: 'skill', name: 'teams', count: 2 },
    ]);
    expect(getDB().prepare(`SELECT resource_count FROM resource_scan_ledger WHERE session_id = 'sessA'`).get())
      .toEqual({ resource_count: 2 });
    expect(backfillResourceUsage(100)).toMatchObject({ scanned: 0, updated: 0, failed: 0 });
  });

  it('stamps a vanished and an oversized transcript at once, counts them apart, and keeps their rows', () => {
    seedSession('sessGone', { agent: 'claude', timestamp: '2026-07-01T00:00:00.000Z' });
    seedUsage('sessGone', 'skill', 'teams', { source: 'user', count: 4 });
    fs.rmSync(path.join(SEED_FILES_DIR, 'sessGone.jsonl'));
    seedSession('sessBig', { agent: 'claude', timestamp: '2026-07-02T00:00:00.000Z' });
    fs.truncateSync(path.join(SEED_FILES_DIR, 'sessBig.jsonl'), 16 * 1024 * 1024 + 1);

    expect(backfillResourceUsage(100)).toMatchObject({ scanned: 2, gone: 1, oversize: 1, updated: 0, retrying: 0, failed: 0 });
    expect(rowsFor('sessGone')).toEqual([{ kind: 'skill', name: 'teams', count: 4 }]);
    expect(backfillResourceUsage(100)).toMatchObject({ scanned: 0 });
  });

  it('records a transcript two sessions share for each of them, without stalling the batch', () => {
    const shared = path.join(SEED_FILES_DIR, 'shared.jsonl');
    fs.writeFileSync(shared, backfillTranscript());
    seedSession('sessShareA', { timestamp: '2026-09-02T00:00:00.000Z', filePath: shared });
    seedSession('sessShareB', { timestamp: '2026-09-01T00:00:00.000Z', filePath: shared });
    seedSession('sessAfterShare', { timestamp: '2026-08-31T00:00:00.000Z' });
    fs.writeFileSync(path.join(SEED_FILES_DIR, 'sessAfterShare.jsonl'), backfillTranscript());
    const first = backfillResourceUsage(3);
    expect(first).toMatchObject({ scanned: 3, updated: 3, failed: 0 });
    expect(rowsFor('sessShareA').length).toBeGreaterThan(0);
    expect(rowsFor('sessShareB').length).toBeGreaterThan(0);
    expect(rowsFor('sessAfterShare').length).toBeGreaterThan(0);
    expect(backfillResourceUsage(100).scanned).toBe(0);
  });

  it('counts a ledger write that fails as failed, not as gone', () => {
    const gone = path.join(SEED_FILES_DIR, 'gone-twice.jsonl');
    seedSession('sessGoneA', { timestamp: '2026-09-04T00:00:00.000Z', filePath: gone });
    seedSession('sessGoneB', { timestamp: '2026-09-03T00:00:00.000Z', filePath: gone });
    fs.rmSync(gone);
    getDB().exec(`CREATE TEMP TRIGGER refuse_gone_b BEFORE INSERT ON resource_scan_ledger WHEN NEW.session_id = 'sessGoneB' BEGIN SELECT RAISE(ABORT, 'disk is full'); END;`);
    try {
      expect(backfillResourceUsage(2)).toMatchObject({ scanned: 2, gone: 1, failed: 1 });
    } finally {
      getDB().exec(`DROP TRIGGER refuse_gone_b`);
    }
    expect(backfillResourceUsage(1)).toMatchObject({ scanned: 1, gone: 1, failed: 0 });
  });

  it('lets a live session take over a transcript path an archived session holds in the ledger', () => {
    const handed = path.join(SEED_FILES_DIR, 'handed-over.jsonl');
    fs.writeFileSync(handed, backfillTranscript());
    seedSession('sessHandOld', { timestamp: '2026-09-06T00:00:00.000Z', filePath: handed });
    expect(backfillResourceUsage(1).updated).toBe(1);
    getDB().prepare(`UPDATE sessions SET archived_at = 1 WHERE id = 'sessHandOld'`).run();
    seedSession('sessHandNew', { timestamp: '2026-09-05T00:00:00.000Z', filePath: handed });
    const before = resourceUsageCoverage();
    expect(backfillResourceUsage(1)).toMatchObject({ scanned: 1, updated: 1, failed: 0 });
    expect(rowsFor('sessHandNew').length).toBeGreaterThan(0);
    expect(resourceUsageCoverage().scanned).toBe(before.scanned + 1);
  });

  it('leaves rows with no transcript path out of the batch, and sizes a Grok session by the transcript it parses', () => {
    for (const n of [1, 2, 3]) {
      seedSession(`sessRemote${n}`, { timestamp: `2026-08-0${n}T00:00:00.000Z` });
      getDB().prepare(`UPDATE sessions SET file_path = '' WHERE id = ?`).run(`sessRemote${n}`);
    }
    const grokDir = path.join(SEED_FILES_DIR, 'grok-session');
    fs.mkdirSync(grokDir, { recursive: true });
    fs.writeFileSync(path.join(grokDir, 'summary.json'), '{}');
    fs.writeFileSync(path.join(grokDir, 'chat_history.jsonl'), '');
    fs.truncateSync(path.join(grokDir, 'chat_history.jsonl'), 16 * 1024 * 1024 + 1);
    seedSession('sessGrok', { agent: 'grok', timestamp: '2026-07-15T00:00:00.000Z', filePath: path.join(grokDir, 'summary.json') });

    expect(backfillResourceUsage(1)).toMatchObject({ scanned: 1, oversize: 1 });
    expect(getDB().prepare(`SELECT file_size FROM resource_scan_ledger WHERE session_id = 'sessGrok'`).get())
      .toEqual({ file_size: 16 * 1024 * 1024 + 1 });
  });
});

describe('queryResourceUsageStats — plugin/source provenance never splits a resource (SES-IF-4b)', () => {
  beforeAll(() => {
    seedSession('sessF', { agent: 'claude', timestamp: '2026-06-15T00:00:00.000Z' });
    seedSession('sessG', { agent: 'claude', timestamp: '2026-06-16T00:00:00.000Z' });
    seedUsage('sessF', 'skill', 'plugdup:widget', { plugin: 'plugdup', source: 'plugdup', count: 2 });
    seedUsage('sessG', 'skill', 'plugdup:widget', { plugin: undefined, source: undefined, count: 3 });
  });

  it('merges the same (kind, name) across differing plugin/source into ONE whole row', () => {
    const dup = queryResourceUsageStats({}).filter(r => r.name === 'plugdup:widget');
    expect(dup).toHaveLength(1);
    expect(dup[0].sessions).toBe(2);
    expect(dup[0].invocations).toBe(5);
    expect(dup[0].plugin).toBe('plugdup');
  });
});

describe('resolveStatsAgent', () => {
  it('collapses the per-level --agent shapes to one scalar or unset', () => {
    expect(resolveStatsAgent([undefined, []])).toBeUndefined();
    expect(resolveStatsAgent([undefined, ['claude']])).toBe('claude');
    expect(resolveStatsAgent(['claude', undefined])).toBe('claude');
    expect(resolveStatsAgent(['claude', ['claude', 'claude']])).toBe('claude');
  });
});
