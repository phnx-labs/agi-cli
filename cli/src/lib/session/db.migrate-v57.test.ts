import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-cli-migv57-'));
process.env.HOME = TEST_HOME;
process.env.USERPROFILE = TEST_HOME;

const { getSessionsDir, getSessionsDbPath } = await import('../state.js');
fs.mkdirSync(getSessionsDir(), { recursive: true });

const db = await import('./db.js');
const Database = (await import('../sqlite.js')).default;

const shared = path.join(TEST_HOME, 'shared.jsonl');

{
  db.getDB();
  db.closeDB();
  const raw = new Database(getSessionsDbPath());
  raw.exec(`
    DROP TABLE tool_scan_ledger;
    CREATE TABLE tool_scan_ledger (
      session_id TEXT PRIMARY KEY, file_path TEXT NOT NULL UNIQUE, file_mtime_ms INTEGER NOT NULL,
      file_size INTEGER NOT NULL, extractor_version INTEGER NOT NULL, indexed_at INTEGER NOT NULL,
      call_count INTEGER NOT NULL, evidence_bytes INTEGER NOT NULL, parser_state TEXT, parsed_offset INTEGER
    );
    DROP TABLE resource_scan_ledger;
    CREATE TABLE resource_scan_ledger (
      session_id TEXT PRIMARY KEY, file_path TEXT NOT NULL UNIQUE, file_mtime_ms INTEGER NOT NULL,
      file_size INTEGER NOT NULL, extractor_version INTEGER NOT NULL, indexed_at INTEGER NOT NULL,
      resource_count INTEGER NOT NULL
    );
  `);
  raw.prepare(`INSERT INTO tool_scan_ledger VALUES ('first', ?, 10, 20, 3, 1, 4, 500, '{"v":1}', 20)`).run(shared);
  raw.prepare(`INSERT INTO resource_scan_ledger VALUES ('first', ?, 10, 20, 2, 1, 3)`).run(shared);
  raw.prepare(`INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', '56')`).run();
  raw.close();
}

describe('schema migration v56 -> v57 (scan ledgers keyed by session only)', () => {
  it('keeps every ledger row and lets a second session record the same transcript path', () => {
    const conn = db.getDB();
    expect(conn.prepare(`SELECT * FROM tool_scan_ledger`).all()).toEqual([{
      session_id: 'first', file_path: shared, file_mtime_ms: 10, file_size: 20, extractor_version: 3,
      indexed_at: 1, call_count: 4, evidence_bytes: 500, parser_state: '{"v":1}', parsed_offset: 20,
    }]);
    expect(conn.prepare(`SELECT * FROM resource_scan_ledger`).all()).toEqual([{
      session_id: 'first', file_path: shared, file_mtime_ms: 10, file_size: 20, extractor_version: 2, indexed_at: 1, resource_count: 3,
    }]);
    conn.prepare(`INSERT INTO tool_scan_ledger VALUES ('second', ?, 10, 20, 3, 1, 0, 0, NULL, NULL)`).run(shared);
    conn.prepare(`INSERT INTO resource_scan_ledger VALUES ('second', ?, 10, 20, 2, 1, 0)`).run(shared);
    expect((conn.prepare(`SELECT COUNT(*) AS n FROM tool_scan_ledger WHERE file_path = ?`).get(shared) as { n: number }).n).toBe(2);
    expect((conn.prepare(`SELECT COUNT(*) AS n FROM resource_scan_ledger WHERE file_path = ?`).get(shared) as { n: number }).n).toBe(2);
  });
});
