import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const REAL_HOME = process.env.HOME;
const REAL_USERPROFILE = process.env.USERPROFILE;
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-cli-opencode-v2-'));
process.env.HOME = tmpHome;
process.env.USERPROFILE = tmpHome;

const OPENCODE_DB = path.join(tmpHome, '.local', 'share', 'opencode', 'opencode.db');
const CWD = path.join(tmpHome, 'proj');
const T0 = Date.UTC(2026, 11, 1, 0, 0, 0);

const V2_ONLY = 'ses_v2only000000000000000000';
const MIGRATED = 'ses_migrated0000000000000000';
const V1_ONLY = 'ses_v1only000000000000000000';

type Discover = typeof import('./discover.js');
type DB = typeof import('./db.js');
let discover: Discover;
let db: DB;

// Column sets copied from an OpenCode 2.5.1 DB that 1.x created: the 1.x
// session / message / part tables sit beside 2.x's session_v2 / session_message /
// session_part, and 1.19+ mirrored the 1.x sessions into session_v2.
beforeAll(async () => {
  db = await import('./db.js');
  discover = await import('./discover.js');
  const Database = (await import('../sqlite.js')).default;

  fs.mkdirSync(path.dirname(OPENCODE_DB), { recursive: true });
  const oc = new (Database as any)(OPENCODE_DB);
  oc.exec(`
    CREATE TABLE session (
      id text PRIMARY KEY, project_id text NOT NULL, parent_id text, slug text NOT NULL, directory text NOT NULL,
      title text NOT NULL, version text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL,
      model text, cost real DEFAULT 0 NOT NULL
    );
    CREATE TABLE message (id text PRIMARY KEY, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);
    CREATE TABLE part (id text PRIMARY KEY, message_id text NOT NULL, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);
    CREATE TABLE session_v2 (
      id text PRIMARY KEY, project_id text NOT NULL, workspace_id text, parent_id text, slug text NOT NULL,
      directory text NOT NULL, title text, version text NOT NULL, model text, agent text,
      cost real DEFAULT 0 NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL
    );
    CREATE TABLE session_message (
      id text PRIMARY KEY, session_id text NOT NULL, type text NOT NULL, seq integer NOT NULL,
      time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL
    );
    CREATE TABLE session_part (
      message_id text NOT NULL, session_id text NOT NULL, ordinal integer NOT NULL, type text NOT NULL, call_id text,
      time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL,
      PRIMARY KEY (message_id, ordinal)
    );
  `);
  const model = JSON.stringify({ id: 'big-pickle', providerID: 'opencode' });
  const v2Session = oc.prepare(`INSERT INTO session_v2 (id, project_id, parent_id, slug, directory, title, version, model, cost, time_created, time_updated)
    VALUES (?, 'global', NULL, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const v2Message = oc.prepare('INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const v2Part = oc.prepare('INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const v1Session = oc.prepare(`INSERT INTO session (id, project_id, parent_id, slug, directory, title, version, model, cost, time_created, time_updated)
    VALUES (?, 'global', NULL, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const v1Message = oc.prepare('INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)');
  const v1Part = oc.prepare('INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)');

  // A session OpenCode 2.x created: the user turn carries its text on the message.
  v2Session.run(V2_ONLY, 'v2-only', CWD, 'Echo a word', '2.5.1', model, 0.5, T0, T0 + 5000);
  v2Message.run('msg_v2_user', V2_ONLY, 'user', 4, T0, T0, JSON.stringify({ time: { created: T0 }, text: 'Run echo hi then say ok', files: [] }));
  v2Message.run('msg_v2_asst', V2_ONLY, 'assistant', 7, T0 + 100, T0 + 100, JSON.stringify({
    agent: 'build', model: { id: 'big-pickle', providerID: 'opencode' },
    tokens: { input: 3531, output: 42, reasoning: 15, cache: { read: 1408, write: 0 } },
  }));
  v2Message.run('msg_v2_idle', V2_ONLY, 'idle', 23, T0 + 5000, T0 + 5000, JSON.stringify({ outcome: 'succeeded' }));
  v2Part.run('msg_v2_asst', V2_ONLY, 0, 'tool', 'call_1', T0 + 200, T0 + 200, JSON.stringify({
    type: 'tool', id: 'call_1', name: 'shell', state: { status: 'completed', input: { command: 'echo hi' } },
  }));
  v2Part.run('msg_v2_asst', V2_ONLY, 1, 'text', null, T0 + 300, T0 + 300, JSON.stringify({ type: 'text', text: 'ok' }));

  // A 1.x session 1.19 mirrored into session_v2 and 2.x continued: the v2 rows are current.
  v1Session.run(MIGRATED, 'migrated', CWD, 'Stale v1 title', '1.18.15', model, 0.1, T0 - 10_000, T0 - 9000);
  v1Message.run('msg_m_v1', MIGRATED, T0 - 10_000, T0 - 10_000, JSON.stringify({ role: 'user' }));
  v2Session.run(MIGRATED, 'migrated', CWD, 'Continued in v2', '2.5.1', model, 0.9, T0 - 10_000, T0 + 9000);
  v2Message.run('msg_m_user', MIGRATED, 'user', 1, T0 - 10_000, T0 - 10_000, JSON.stringify({ text: 'first ask' }));
  v2Message.run('msg_m_asst', MIGRATED, 'assistant', 2, T0 + 9000, T0 + 9000, JSON.stringify({ tokens: { input: 10, output: 5, cache: { read: 0, write: 0 } } }));

  // A 1.x session never mirrored into session_v2.
  v1Session.run(V1_ONLY, 'v1-only', CWD, 'Old session', '1.18.15', model, 0.2, T0 - 20_000, T0 - 19_000);
  v1Message.run('msg_v1_user', V1_ONLY, T0 - 20_000, T0 - 20_000, JSON.stringify({ role: 'user' }));
  v1Part.run('prt_v1_text', 'msg_v1_user', V1_ONLY, T0 - 20_000, T0 - 20_000, JSON.stringify({ type: 'text', text: 'legacy ask' }));
  oc.close();

  await discover.discoverSessions({ agent: 'opencode', all: true });
});

afterAll(() => {
  try { db.closeDB?.(); } catch {  }
  if (REAL_HOME === undefined) delete process.env.HOME; else process.env.HOME = REAL_HOME;
  if (REAL_USERPROFILE === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = REAL_USERPROFILE;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe('OpenCode 2.x session discovery', () => {
  it('indexes a session that exists only in the 2.x tables, with its stats and first prompt', () => {
    const s = db.getSessionById(V2_ONLY);
    expect(s).toBeTruthy();
    expect(s!.topic).toBe('Echo a word');
    expect(s!.firstUserMessage).toBe('Run echo hi then say ok');
    expect(s!.model).toBe('big-pickle');
    expect(s!.costUsd).toBe(0.5);
    expect(s!.messageCount).toBe(2);
    expect(s!.toolCallCount).toBe(1);
    expect(s!.inputTokens).toBe(3531);
    expect(s!.tokenCount).toBe(3531 + 42 + 15 + 1408);
    expect(s!.version).toBe('2.5.1');
  });

  it('lists a migrated session once, from its 2.x rows', () => {
    const rows = db.querySessions({ agent: 'opencode', limit: 50 }).filter((r) => r.id === MIGRATED);
    expect(rows).toHaveLength(1);
    expect(rows[0].topic).toBe('Continued in v2');
    expect(rows[0].firstUserMessage).toBe('first ask');
    expect(rows[0].costUsd).toBe(0.9);
  });

  it('still lists a 1.x session that was never mirrored', () => {
    const s = db.getSessionById(V1_ONLY);
    expect(s).toBeTruthy();
    expect(s!.firstUserMessage).toBe('legacy ask');
  });
});
