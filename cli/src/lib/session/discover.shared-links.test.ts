import { afterAll, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-cli-shared-links-'));
process.env.HOME = TEST_HOME;
process.env.USERPROFILE = TEST_HOME;

const { scanGrokUpdates, scanSessionsIncremental } = await import('./discover.js');
const { applySessionNames } = await import('./active.js');
const { closeDB, getDB } = await import('./db.js');
const { agentConfigDirName } = await import('../agents.js');
const Database = (await import('../sqlite.js')).default;
type ActiveSession = import('./active.js').ActiveSession;
type AgentId = import('../types.js').AgentId;

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'testdata', 'shared-links');
const PAGE = 'https://share.getrush.ai/owner/phnx-4775-probe';

afterAll(() => {
  closeDB();
  fs.rmSync(TEST_HOME, { recursive: true, force: true });
});

function place(agent: AgentId, fixture: string, under: string): string {
  return placeAt(fixture, path.join(agentConfigDirName(agent), under));
}

function placeAt(fixture: string, homeRelative: string): string {
  const dest = path.join(TEST_HOME, homeRelative);
  fs.cpSync(path.join(FIXTURES, fixture), dest, { recursive: true });
  return dest;
}

async function sharedLinksOf(agent: AgentId | 'rush', sessionId: string) {
  await scanSessionsIncremental({ agent });
  const rows: ActiveSession[] = [{ context: 'terminal', kind: agent, sessionId }];
  applySessionNames(rows);
  return rows[0].sharedLinks;
}

describe('a page an agent links in its reply reaches its row, whatever the harness (PHNX-4775)', () => {
  it('codex: from the assistant message, timed by its line; the prompt that pasted the link does not count', async () => {
    place('codex', 'codex', 'sessions/2026/12/10');
    expect(await sharedLinksOf('codex', '01a26381-5395-7b40-82c4-6f08c221e85c'))
      .toEqual([{ url: PAGE, atMs: Date.parse('2026-12-11T05:09:14.534Z') }]);
  });

  it('antigravity: from the planner response in the brain transcript', async () => {
    place('antigravity', 'antigravity-cli/brain', 'brain');
    expect(await sharedLinksOf('antigravity', 'f0ec811b-8deb-4e4b-ae00-83f1af2ec30d'))
      .toEqual([{ url: PAGE, atMs: Date.parse('2026-12-11T05:07:46Z') }]);
  });

  it('cursor: from the assistant turn, timed by the transcript write since Cursor records no reply time', async () => {
    const dir = place('cursor', 'cursor/projects', 'projects');
    const transcript = path.join(dir, 'home-user-scratch', 'agent-transcripts', '222badb8-4a4e-460c-b38f-3f0b2be79edb', '222badb8-4a4e-460c-b38f-3f0b2be79edb.jsonl');
    const written = new Date('2026-12-11T05:08:30.000Z');
    fs.utimesSync(transcript, written, written);
    expect(await sharedLinksOf('cursor', '222badb8-4a4e-460c-b38f-3f0b2be79edb'))
      .toEqual([{ url: PAGE, atMs: written.getTime() }]);
  });

  it('opencode: from the assistant text part, timed by its reply message; the reasoning part that names the link does not count', async () => {
    const rows = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'opencode', 'session.json'), 'utf-8'));
    const dbPath = path.join(TEST_HOME, '.local', 'share', 'opencode', 'opencode.db');
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const oc = new Database(dbPath);
    oc.exec(`
      CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, title TEXT, directory TEXT, version TEXT, cost REAL, model TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT, time_created INTEGER);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, data TEXT, time_created INTEGER);
    `);
    const s = rows.session;
    oc.prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(s.id, s.parent_id, s.title, s.directory, s.version, s.cost, s.model, s.time_created, s.time_updated);
    for (const m of rows.message) oc.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run(m.id, m.session_id, m.data, m.time_created);
    for (const p of rows.part) oc.prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?)').run(p.id, p.message_id, p.session_id, p.data, p.time_created);
    oc.close();
    expect(await sharedLinksOf('opencode', s.id)).toEqual([{ url: PAGE, atMs: 1796965662623 }]);
  });

  it('kimi: from the agent text part of the wire log, timed by its event', async () => {
    place('kimi', 'kimi', 'sessions');
    expect(await sharedLinksOf('kimi', 'session_57dd54b1-678b-4a15-b586-3bd5d7e7623b'))
      .toEqual([{ url: PAGE, atMs: 1782361473826 }]);
  });

  it('grok: from the agent message in updates.jsonl, since chat_history.jsonl records no times', async () => {
    place('grok', 'grok', 'sessions');
    expect(await sharedLinksOf('grok', '01a0ff8b-6931-7d71-ad4e-16c1e1be8530'))
      .toEqual([{ url: PAGE, atMs: 1790993726_000 }]);
  });

  it('grok: a reply streamed in chunks split mid-link, across two scans, records the whole link once', async () => {
    const lines = fs.readFileSync(path.join(FIXTURES, 'grok', '%2Ftmp', '01a0ff8b-6931-7d71-ad4e-16c1e1be8530', 'updates.jsonl'), 'utf-8').split('\n').filter(Boolean);
    const at = lines.findIndex((l) => l.includes('agent_message_chunk'));
    const reply = JSON.parse(lines[at]);
    const text: string = reply.params.update.content.text;
    const cut = text.indexOf('phnx-4775');
    const chunk = (t: string) => JSON.stringify({ ...reply, params: { ...reply.params, update: { ...reply.params.update, content: { type: 'text', text: t } } } });
    const dir = fs.mkdtempSync(path.join(TEST_HOME, 'grok-split-'));
    const file = path.join(dir, 'updates.jsonl');
    fs.writeFileSync(file, [...lines.slice(0, at), chunk(text.slice(0, cut))].join('\n') + '\n');
    const first = await scanGrokUpdates(dir, null);
    expect(first.sharedLinks).toEqual([]);
    fs.appendFileSync(file, [chunk(text.slice(cut)), ...lines.slice(at + 1)].join('\n') + '\n');
    const resumed = await scanGrokUpdates(dir, JSON.parse(JSON.stringify(first)));
    expect(resumed.sharedLinks).toEqual([{ url: PAGE, atMs: 1790993726_000 }]);
  });

  it('grok: a file that ends inside a reply records its finished links and keeps the reply for the next scan', async () => {
    const lines = fs.readFileSync(path.join(FIXTURES, 'grok', '%2Ftmp', '01a0ff8b-6931-7d71-ad4e-16c1e1be8530', 'updates.jsonl'), 'utf-8').split('\n').filter(Boolean);
    const reply = JSON.parse(lines[1]);
    const chunk = (t: string) => JSON.stringify({ ...reply, params: { ...reply.params, update: { ...reply.params.update, content: { type: 'text', text: t } } } });
    const dir = fs.mkdtempSync(path.join(TEST_HOME, 'grok-eof-'));
    const file = path.join(dir, 'updates.jsonl');
    fs.writeFileSync(file, [lines[0], chunk(`Shared page: ${PAGE} is live, and the next one: ${PAGE}-two`)].join('\n') + '\n');
    const first = await scanGrokUpdates(dir, null);
    expect(first.sharedLinks).toEqual([{ url: PAGE, atMs: 1790993726_000 }]);
    fs.appendFileSync(file, [chunk('.'), lines[2]].join('\n') + '\n');
    const done = await scanGrokUpdates(dir, JSON.parse(JSON.stringify(first)));
    expect(done.sharedLinks.map((l) => l.url).sort()).toEqual([PAGE, `${PAGE}-two`]);
  });

  it('grok: a reply appended to updates.jsonl is read even when summary.json does not change', async () => {
    const src = path.join(FIXTURES, 'grok', '%2Ftmp', '01a0ff8b-6931-7d71-ad4e-16c1e1be8530');
    const id = '01a0ff8b-6931-7d71-ad4e-16c1e1be8531';
    const session = path.join(TEST_HOME, agentConfigDirName('grok'), 'sessions', '%2Fsrv', id);
    fs.mkdirSync(session, { recursive: true });
    const summary = path.join(session, 'summary.json');
    fs.writeFileSync(summary, fs.readFileSync(path.join(src, 'summary.json'), 'utf-8').replace('16c1e1be8530', '16c1e1be8531'));
    const lines = fs.readFileSync(path.join(src, 'updates.jsonl'), 'utf-8').split('\n').filter(Boolean);
    fs.writeFileSync(path.join(session, 'updates.jsonl'), lines[0] + '\n');
    expect(await sharedLinksOf('grok', id)).toBeUndefined();
    const { atime, mtime } = fs.statSync(summary);
    fs.appendFileSync(path.join(session, 'updates.jsonl'), lines.slice(1).join('\n') + '\n');
    fs.utimesSync(summary, atime, mtime);
    getDB().prepare('UPDATE scan_ledger SET scanned_at = ?').run(Date.now() - 60_000);
    expect(await sharedLinksOf('grok', id)).toEqual([{ url: PAGE, atMs: 1790993726_000 }]);
  });

  it('droid: from the assistant message', async () => {
    place('droid', 'droid', 'sessions');
    expect(await sharedLinksOf('droid', 'a813ea1c-99d5-481b-94fb-3646f1998502'))
      .toEqual([{ url: PAGE, atMs: Date.parse('2026-08-02T15:02:24.639Z') }]);
  });

  it('muse: from the committed assistant message', async () => {
    placeAt('muse', path.join('.local', 'share', 'muse', 'sessions'));
    expect(await sharedLinksOf('muse', 'dbb09ec7-85fd-44bb-905a-95b9c39bb5b6'))
      .toEqual([{ url: PAGE, atMs: Date.parse('2026-08-05T21:14:29.043Z') }]);
  });

  it('rush: from the assistant message', async () => {
    placeAt('rush', path.join('.rush', 'sessions'));
    expect(await sharedLinksOf('rush', 'example-daily-zen'))
      .toEqual([{ url: PAGE, atMs: Date.parse('2026-07-13T22:50:55.015Z') }]);
  });
});
