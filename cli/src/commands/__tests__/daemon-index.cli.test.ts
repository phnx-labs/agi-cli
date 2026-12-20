import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFile } from 'child_process';

const repoRoot = process.cwd();
const cliEntry = path.join(repoRoot, 'src', 'index.ts');
const tsxBin = path.join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'daemon-index-cli-'));
fs.mkdirSync(path.join(home, '.agents', '.system', '.git'), { recursive: true });
process.env.HOME = home;

const { closeDB, getDB } = await import('../../lib/session/db.js');
const { getSessionsDbPath } = await import('../../lib/state.js');

function run(args: string[], env: Record<string, string> = {}): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, [tsxBin, cliEntry, ...args], {
      cwd: home,
      env: { ...process.env, HOME: home, NODE_NO_WARNINGS: '1', ...env },
      encoding: 'utf-8',
    }, (err, stdout, stderr) => resolve({ status: err ? (typeof err.code === 'number' ? err.code : null) : 0, stdout, stderr }));
  });
}

async function json<T>(args: string[]): Promise<T> {
  const res = await run(args);
  expect(res.stderr).toBe('');
  expect(res.status).toBe(0);
  return JSON.parse(res.stdout) as T;
}

const started = new Date(Date.now() - 2 * 86_400_000);
const at = (seconds: number) => new Date(Date.UTC(started.getUTCFullYear(), started.getUTCMonth(), started.getUTCDate(), 0, 0, seconds)).toISOString().replace('.000Z', 'Z');
const codexDir = path.join(home, '.codex', 'sessions', String(started.getUTCFullYear()), String(started.getUTCMonth() + 1).padStart(2, '0'), String(started.getUTCDate()).padStart(2, '0'));
const claudeDir = path.join(home, '.claude', 'projects');
const legacyRunArchiveDir = path.join(home, '.agents', '.history', 'runs', 'nightly', '2026-10-06T00-00', 'sessions', 'claude', 'projects');

beforeAll(() => {
  fs.mkdirSync(codexDir, { recursive: true });
  fs.writeFileSync(path.join(codexDir, 'rollout-daemon-index.jsonl'), [
    { timestamp: at(0), type: 'session_meta', payload: { id: '0199aaaa-bbbb-7ccc-8ddd-eeeeffff0001', cwd: home, cli_version: '0.120.0' } },
    { timestamp: at(1), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'check the repo status' }] } },
    { timestamp: at(2), type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: 'c1', arguments: JSON.stringify({ cmd: 'git status; git diff' }) } },
    { timestamp: at(3), type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1', output: 'clean' } },
  ].map((row) => JSON.stringify(row)).join('\n') + '\n');
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.mkdirSync(legacyRunArchiveDir, { recursive: true });
});

afterAll(() => {
  closeDB();
  fs.rmSync(home, { recursive: true, force: true });
});

interface ToolsEnvelope {
  kind: string;
  complete: boolean;
  machines: Array<{ indexedFiles: number; indexedCalls: number; coverage: { indexedFiles: number; complete: boolean } }>;
}

describe('agents daemon index (real CLI parse, disposable HOME)', () => {
  it('rejects invalid filters before the index is created', async () => {
    const invalid = [
      ['--agent', 'nope'],
      ['--since', 'bogus'],
      ['--local', '--fleet'],
      ['--local', '--device', 'some-box'],
      ['--device', 'some-box', '--since', 'bogus'],
      ['--fleet', '--agent', 'nope'],
    ];
    const [toolRuns, resources, titles] = await Promise.all([
      Promise.all(invalid.map((args) => run(['daemon', 'index', 'backfill', 'tools', ...args]))),
      run(['daemon', 'index', 'backfill', 'resources', '--until', 'later']),
      run(['daemon', 'index', 'backfill', 'titles', '--limit', '0']),
    ]);
    toolRuns.forEach((res, i) => {
      expect(res.status, invalid[i].join(' ')).toBe(1);
      expect(res.stderr).not.toContain('does not support --device');
      expect(res.stderr).not.toContain('some-box:');
    });
    expect(resources.status).toBe(1);
    expect(resources.stderr).toContain('--until must be');
    expect(titles.status).toBe(1);
    expect(titles.stderr).toContain('--limit must be a positive integer');
    expect(fs.existsSync(getSessionsDbPath())).toBe(false);
  });

  it('prints the transcript roots and skips legacy run archives', async () => {
    const roots = await json<Array<{ agent: string; dirs: string[] }>>(['daemon', 'index', 'roots']);
    expect(roots).toEqual([
      { agent: 'claude', dirs: [claudeDir] },
      { agent: 'codex', dirs: [path.join(home, '.codex', 'sessions')] },
    ]);
  });

  it('backfills tools under the agent/unmanaged filters and reruns as a no-op', async () => {
    await json<ToolsEnvelope>(['daemon', 'index', 'backfill', 'tools', '--local', '--unmanaged', '--json']);
    getDB().exec(`
      DELETE FROM tool_program_occurrences;
      DELETE FROM tool_call_programs;
      DELETE FROM tool_call_text;
      DELETE FROM tool_calls;
      DELETE FROM tool_scan_ledger;
    `);

    const outsideWindow = await json<ToolsEnvelope>(['daemon', 'index', 'backfill', 'tools', '--local', '--unmanaged', '--until', '2000-01-01', '--json']);
    expect(outsideWindow.machines[0]).toMatchObject({ indexedFiles: 0, coverage: { indexedFiles: 0 } });
    const otherAgent = await json<ToolsEnvelope>(['daemon', 'index', 'backfill', 'tools', '--local', '--unmanaged', '--agent', 'claude', '--json']);
    expect(otherAgent.machines[0].indexedFiles).toBe(0);

    const first = await json<ToolsEnvelope>(['daemon', 'index', 'backfill', 'tools', '--local', '--unmanaged', '--agent', 'codex', '--json']);
    expect(first).toMatchObject({ kind: 'tools-backfill', complete: true, machines: [{ indexedFiles: 1, indexedCalls: 1 }] });
    expect(getDB().prepare(`SELECT program FROM tool_program_occurrences ORDER BY occurrence_ordinal`).all())
      .toEqual([{ program: 'git' }, { program: 'git' }]);

    const again = await json<ToolsEnvelope>(['daemon', 'index', 'backfill', 'tools', '--local', '--unmanaged', '--agent', 'codex', '--json']);
    expect(again.machines[0]).toMatchObject({ indexedFiles: 0, indexedCalls: 0, coverage: { indexedFiles: 1, complete: true } });

    const peer = await json<ToolsEnvelope>([
      'daemon', 'index', 'backfill', 'tools', '--json', '--local', '--agent', 'codex', '--project', path.basename(home),
      '--since', '2026-10-01', '--until', '2099-01-01', '--unmanaged', '--teams',
    ]);
    expect(peer).toMatchObject({ kind: 'tools-backfill', complete: true, machines: [{ indexedFiles: 0 }] });
  });

  it('optimizes the FTS index without losing searchable rows', async () => {
    const db = getDB();
    const hits = () => (db.prepare(`SELECT count(*) AS n FROM tool_call_text WHERE tool_call_text MATCH 'git'`).get() as { n: number }).n;
    const before = hits();
    expect(before).toBeGreaterThan(0);
    const results = await json<Array<{ table: string; segmentsBefore: number; segmentsAfter: number }>>(['daemon', 'index', 'optimize', '--json']);
    expect(results.map((r) => r.table).sort()).toEqual(['session_text', 'tool_call_text']);
    for (const r of results) expect(r.segmentsAfter).toBeLessThanOrEqual(r.segmentsBefore);
    expect(hits()).toBe(before);
  });

  it('derives resource usage once and skips current transcripts on rerun', async () => {
    const first = await json<{ kind: string; scanned: number; updated: number; skipped: number }>(
      ['daemon', 'index', 'backfill', 'resources', '--agent', 'codex', '--json'],
    );
    expect(first).toMatchObject({ kind: 'resources-backfill', scanned: 1, updated: 1, skipped: 0 });
    const second = await json<{ updated: number; skipped: number }>(['daemon', 'index', 'backfill', 'resources', '--agent', 'codex', '--json']);
    expect(second).toMatchObject({ updated: 0, skipped: 1 });
  });

  it('titles best-effort with no signed-in harness: nothing generated, still exits 0', async () => {
    const res = await json<{ kind: string; scanned: number; generated: number; failed: number; titles: unknown[] }>(['daemon', 'index', 'backfill', 'titles', '--json']);
    expect(res).toMatchObject({ kind: 'titles-backfill', scanned: 1, generated: 0, failed: 1, titles: [] });
  });
});
