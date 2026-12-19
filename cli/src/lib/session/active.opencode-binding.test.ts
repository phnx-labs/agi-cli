import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn, type ChildProcess } from 'child_process';
import Database from '../sqlite.js';
import { clearActiveScanCachesForTest, listTerminalsActive, listUnattributedActive, processStartMs, sessionFileTimes } from './active.js';
import { getSessionById, upsertSessionsBatch } from './db.js';
import { scanSessionsIncremental } from './discover.js';
import { runTimelinePassSync } from './timeline-pass.js';
import { getHistoryDir, getTerminalsDir } from '../state.js';
import { writePidSessionEntry } from './pid-registry.js';
import { machineId } from '../machine-id.js';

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

function spawnOpenCode(cwd: string, name = 'opencode'): ChildProcess {
  const bin = path.join(tmpDir(), name);
  fs.copyFileSync('/bin/sh', bin);
  fs.chmodSync(bin, 0o755);
  const child = spawn(bin, ['-c', 'read line'], { cwd, stdio: ['pipe', 'ignore', 'ignore'] });
  children.push(child);
  return child;
}

function openWalWriter(dbPath = OPENCODE_DB): Database.Database {
  writer ??= new Database(dbPath);
  writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;');
  return writer;
}

function writeLiveSession(directory: string, atMs: number, dbPath = OPENCODE_DB): void {
  openWalWriter(dbPath);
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

  posixOnly('binds a process launched by agents run, whose sessions live in the version home', async () => {
    const versionDb = path.join(getHistoryDir(), 'versions', 'opencode', '2.5.1', 'home', '.local', 'share', 'opencode', 'opencode.db');
    tmpDirs.push(path.join(getHistoryDir(), 'versions', 'opencode'));
    fs.mkdirSync(path.dirname(versionDb), { recursive: true });
    fs.renameSync(OPENCODE_DB, versionDb);
    const cwd = tmpDir();
    const child = spawnOpenCode(cwd);
    let startedAt: number | null = null;
    for (let i = 0; i < 100 && startedAt == null; i++) {
      startedAt = processStartMs(child.pid!);
      if (startedAt == null) await new Promise(r => setTimeout(r, 20));
    }
    writeLiveSession(cwd, Math.max(Date.now(), startedAt! + 1000), versionDb);
    await scanSessionsIncremental();

    const row = (await listUnattributedActive(new Set())).find(r => r.pid === child.pid);
    expect(row?.sessionId).toBe(LIVE_SESSION);
    expect(row?.sessionFile).toBe(`${versionDb}#${LIVE_SESSION}`);
  });

  posixOnly('leaves a process unlisted when its cwd has no session since it started', async () => {
    const cwd = tmpDir();
    writeLiveSession(cwd, Date.now() - 60_000);
    await scanSessionsIncremental();
    const child = spawnOpenCode(cwd);
    for (let i = 0; i < 100 && processStartMs(child.pid!) == null; i++) await new Promise(r => setTimeout(r, 20));

    const rows = await listUnattributedActive(new Set());
    expect(child.exitCode).toBeNull();
    expect(rows.find(r => r.pid === child.pid)).toBeUndefined();
  });

  posixOnly('does not bind an id-less process of a harness that records its own ids', async () => {
    const cwd = tmpDir();
    const child = spawnOpenCode(cwd, 'codex');
    for (let i = 0; i < 100 && processStartMs(child.pid!) == null; i++) await new Promise(r => setTimeout(r, 20));
    const transcript = path.join(cwd, 'rollout.jsonl');
    fs.writeFileSync(transcript, '{}\n');
    const at = new Date(Date.now() + 2000).toISOString();
    upsertSessionsBatch([{
      meta: { id: '0193a7c2-0000-7000-8000-000000000001', shortId: '0193a7c2', agent: 'codex', timestamp: at, lastActivity: at, cwd, filePath: transcript },
      content: '',
      scan: { fileMtimeMs: Date.now(), fileSize: 3 },
    }]);

    const rows = await listUnattributedActive(new Set());
    expect(child.exitCode).toBeNull();
    expect(rows.find(r => r.pid === child.pid)).toBeUndefined();
  });
  posixOnly('a tab whose agents run went to another device binds no session in this cwd', async () => {
    const cwd = tmpDir();
    const tab = spawn('sh', ['-c', 'sleep 600 & echo $!; wait'], { cwd, stdio: ['pipe', 'pipe', 'ignore'] });
    children.push(tab);
    const relay = await new Promise<number>(resolve => tab.stdout!.once('data', d => resolve(Number(String(d).trim()))));
    const registry = path.join(getTerminalsDir(), 'live-terminals.json');
    fs.mkdirSync(path.dirname(registry), { recursive: true });
    fs.writeFileSync(registry, JSON.stringify({ window: { at: new Date().toISOString(), entries: [
      { pid: tab.pid, kind: 'opencode', cwd, terminalId: 'oc-1', startedAtMs: Date.now() },
    ] } }));
    writeLiveSession(cwd, Date.now() + 1000);
    await scanSessionsIncremental();
    try {
      clearActiveScanCachesForTest();
      expect((await listTerminalsActive())[0]?.sessionId, 'the unrecorded tab binds the local session by cwd').toBe(LIVE_SESSION);

      writePidSessionEntry({ pid: relay, agent: 'opencode', cwd, launchId: 'launch-remote', terminalId: 'oc-1', machine: 'yosemite-s1', startedAtMs: Date.now() });
      clearActiveScanCachesForTest();
      const [row] = await listTerminalsActive();
      expect(row).toMatchObject({ kind: 'opencode', pid: tab.pid, launchId: 'launch-remote', terminalId: 'oc-1',
        machine: 'yosemite-s1', offloadedFrom: machineId() });
      expect(row.sessionId).toBeUndefined();
      expect(row.sessionFile).toBeUndefined();
    } finally {
      fs.rmSync(registry, { force: true });
      process.kill(relay, 'SIGKILL');
    }
  });
});
