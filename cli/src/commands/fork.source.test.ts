import { afterAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'fork-preview-contract-'));
process.env.HOME = TEST_HOME;
process.env.AGENTS_REAL_HOME = TEST_HOME;
process.env.USERPROFILE = TEST_HOME;

const { upsertSession, closeDB } = await import('../lib/session/db.js');
const { resolveForkSource, runFork, peerForkDigest } = await import('./fork.js');
type SessionMeta = import('@phnx-labs/sessions-cli/reader').SessionMeta;

afterAll(() => {
  closeDB();
  fs.rmSync(TEST_HOME, { recursive: true, force: true });
});

function seedUnnamed(id: string): SessionMeta {
  const proj = path.join(TEST_HOME, '.claude', 'projects', '-tmp-fork');
  fs.mkdirSync(proj, { recursive: true });
  const filePath = path.join(proj, `${id}.jsonl`);
  const body = [
    JSON.stringify({ type: 'user', sessionId: id, cwd: '/tmp/fork', message: { role: 'user', content: [{ type: 'text', text: 'wire up the evals console' }] } }),
    JSON.stringify({ type: 'assistant', sessionId: id, message: { role: 'assistant', content: [{ type: 'text', text: 'insight widgets need gaps 1 and 2 closed' }] } }),
  ].join('\n') + '\n';
  fs.writeFileSync(filePath, body);
  const meta: SessionMeta = {
    id, shortId: id.slice(0, 8), agent: 'claude',
    timestamp: '2026-01-01T00:00:00.000Z', filePath, cwd: '/tmp/fork',
    topic: 'wire up the evals console',
  };
  upsertSession(meta, body);
  return meta;
}

describe('fork resolves its source in process (real path)', () => {
  it('reads the topic and last reply from the index, and the recap shows the topic, not the raw short id', async () => {
    const src = seedUnnamed('c0ffee00-1111-2222-3333-444444444444');

    const source = await resolveForkSource(src.id.slice(0, 8));
    if ('errorLines' in source) throw new Error(source.errorLines.join('\n'));
    expect(source.session.topic).toBe('wire up the evals console');
    expect(source.session.label ?? '').toBe('');
    expect(source.digest?.lastAssistant).toContain('insight widgets need gaps');

    const launched: string[][] = [];
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await runFork(src.id, {}, { resolveSource: resolveForkSource, launch: (sub) => { launched.push(sub); return { status: 0 }; } });
    err.mockRestore();
    const recap = launched[0][2];
    expect(recap).toContain('Catch up on a prior claude session ("wire up the evals console")');
    expect(recap).not.toContain('("c0ffee00")');
    expect(recap).toContain('insight widgets need gaps 1 and 2 closed');
    expect(launched[0]).toEqual(expect.arrayContaining(['--cwd', '/tmp/fork']));
  });
});

describe('a peer digest is foreign input', () => {
  it('keeps only well-typed fields, so a malformed peer cannot crash the recap', () => {
    expect(peerForkDigest({ lastAssistant: {}, changes: { created: '1', modified: 0, deleted: 0 } })).toEqual({ lastAssistant: undefined, changes: undefined });
    expect(peerForkDigest({ lastAssistant: 'done', changes: { created: 1, modified: 2, deleted: 0 }, extra: [] })).toEqual({
      lastAssistant: 'done', changes: { created: 1, modified: 2, deleted: 0 },
    });
  });
});
