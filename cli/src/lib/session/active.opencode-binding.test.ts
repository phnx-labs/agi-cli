import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn, type ChildProcess } from 'child_process';
import Database from '../sqlite.js';
import { clearActiveScanCachesForTest, listUnattributedActive, processStartMs, sessionFileTimes } from './active.js';
import { getSessionById } from './db.js';
import { scanSessionsIncremental } from './discover.js';
import { runTimelinePassSync } from './timeline-pass.js';

// testdata/opencode-live/opencode.db is a real OpenCode 1.18 store: one
// `opencode run` that wrote hello.txt, with home paths rewritten to /work.
const FIXTURE = path.join(import.meta.dirname, 'testdata', 'opencode-live', 'opencode.db');
const FIXTURE_SESSION = 'ses_d974f486effegUSfAAzur9DMN8';
const LIVE_SESSION = 'ses_live0000000000000000000001';
const OPENCODE_DB = path.join(os.homedir(), '.local', 'share', 'opencode', 'opencode.db');

const posixOnly = process.platform === 'win32' ? it.skip : it;

let children: ChildProcess[] = [];
let tmpDirs: string[] = [];
let writer: Database.Database | undefined;

beforeEach(() => {
  fs.mkdirSync(path.dirname(OPENCODE_DB), { recursive: true });
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(OPENCODE_DB + suffix, { force: true });
  fs.copyFileSync(FIXTURE, OPENCODE_DB);
});

afterEach(() => {
  writer?.close();
  writer = undefined;
  for (const c of children) if (c.pid) { try { process.kill(c.pid, 'SIGKILL'); } catch { } }
  children = [];
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
  tmpDirs = [];
  clearActiveScanCachesForTest();
});

function tmpDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-binding-')));
  tmpDirs.push(dir);
  return dir;
}

// A process whose comm is `opencode`, idling in `cwd`, like the TUI waiting for input.
function spawnOpenCode(cwd: string): ChildProcess {
  const bin = path.join(tmpDir(), 'opencode');
  fs.copyFileSync('/bin/sleep', bin);
  fs.chmodSync(bin, 0o755);
  const child = spawn(bin, ['600'], { cwd, stdio: 'ignore' });
  children.push(child);
  return child;
}

// What OpenCode does when the user sends a prompt: copy the fixture session's
// rows under a new id in `directory`, through a held WAL connection, so the
// write sits in opencode.db-wal and the main file is untouched (no checkpoint).
function openWalWriter(): Database.Database {
  writer ??= new Database(OPENCODE_DB);
  writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;');
  return writer;
}

function writeLiveSession(directory: string, atMs: number): void {
  openWalWriter();
  const ids = new Map<string, string>();
  const remap = (id: string) => {
    if (!ids.has(id)) ids.set(id, `${id.slice(0, 4)}live${String(ids.size).padStart(4, '0')}${id.slice(12)}`);
    return ids.get(id)!;
  };
  const copy = (table: string, where: string, rewrite: (row: Record<string, unknown>) => Record<string, unknown>) => {
    const rows = writer!.prepare(`SELECT * FROM ${table} WHERE ${where}`).all(FIXTURE_SESSION) as Record<string, unknown>[];
    for (const row of rows.map(rewrite)) {
      const cols = Object.keys(row);
      writer!.prepare(`INSERT INTO ${table} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map(c => row[c]));
    }
  };
  const shift = (row: Record<string, unknown>) => ({
    ...row,
    ...('time_created' in row ? { time_created: atMs } : {}),
    ...('time_updated' in row ? { time_updated: atMs } : {}),
  });
  copy('session', 'id = ?', row => shift({ ...row, id: LIVE_SESSION, directory, slug: `${row.slug}-live` }));
  copy('message', 'session_id = ?', row => shift({ ...row, id: remap(String(row.id)), session_id: LIVE_SESSION }));
  copy('part', 'session_id = ?', row => shift({ ...row, id: remap(String(row.id)), message_id: remap(String(row.message_id)), session_id: LIVE_SESSION }));
}

describe('OpenCode live session binding', () => {
  it('indexes a session OpenCode wrote only to the WAL', async () => {
    openWalWriter();
    await scanSessionsIncremental();
    expect(getSessionById(FIXTURE_SESSION)?.cwd).toBe('/work/oc-fixture');
    const mainBefore = fs.statSync(OPENCODE_DB);

    writeLiveSession('/work/live', Date.now());
    const mainAfter = fs.statSync(OPENCODE_DB);
    expect([mainAfter.mtimeMs, mainAfter.size]).toEqual([mainBefore.mtimeMs, mainBefore.size]);

    await scanSessionsIncremental();
    const live = getSessionById(LIVE_SESSION);
    expect(live?.cwd).toBe('/work/live');
    expect(live?.filePath).toBe(`${OPENCODE_DB}#${LIVE_SESSION}`);
  });

  posixOnly('binds a running OpenCode process to the session in its cwd, with a timeline', async () => {
    const cwd = tmpDir();
    const child = spawnOpenCode(cwd);
    let startedAt: number | null = null;
    for (let i = 0; i < 100 && startedAt == null; i++) {
      startedAt = processStartMs(child.pid!);
      if (startedAt == null) await new Promise(r => setTimeout(r, 20));
    }
    expect(startedAt).not.toBeNull();
    writeLiveSession(cwd, Math.max(Date.now(), startedAt! + 1000));
    await scanSessionsIncremental();

    const row = (await listUnattributedActive(new Set())).find(r => r.pid === child.pid);
    expect(row?.kind).toBe('opencode');
    expect(row?.sessionId).toBe(LIVE_SESSION);
    expect(row?.sessionFile).toBe(`${OPENCODE_DB}#${LIVE_SESSION}`);
    expect(row?.userTurns?.[0]?.text).toContain('hello.txt');
    expect(sessionFileTimes(row!.sessionFile).mtimeMs).toBeGreaterThanOrEqual(startedAt!);

    expect(runTimelinePassSync({ sessions: [row!] }).computed).toBe(1);
  });

  posixOnly('leaves a process unlisted when its cwd has no session since it started', async () => {
    const cwd = tmpDir();
    writeLiveSession(cwd, Date.now() - 60_000);
    await scanSessionsIncremental();
    const child = spawnOpenCode(cwd);
    for (let i = 0; i < 100 && processStartMs(child.pid!) == null; i++) await new Promise(r => setTimeout(r, 20));

    const rows = await listUnattributedActive(new Set());
    expect(rows.find(r => r.pid === child.pid)).toBeUndefined();
  });
});
