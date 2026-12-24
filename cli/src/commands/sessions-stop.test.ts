import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { isTmuxInstalled } from '../lib/tmux/binary.js';
import { createSession, hasSession, killAll } from '../lib/tmux/session.js';
import { stopInteractive } from './detach.js';
import type { ActiveSession } from '../lib/session/active.js';

const skipReason = isTmuxInstalled() ? null : 'tmux not installed';

describe.skipIf(skipReason)('sessions stop — tmux teardown', () => {
  let socket: string;
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-stop-test-'));
    socket = path.join(tempDir, 'srv.sock');
  });

  afterEach(async () => {
    try { await killAll(socket); } catch {  }
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {  }
  });

  it('kills the live tmux session of a stopped agent (the mux is torn down)', async () => {
    await createSession({ name: 'ag-live', cmd: 'sleep 300', socket });
    expect(await hasSession('ag-live', socket)).toBe(true);

    const s = { context: 'local', kind: 'claude', tmuxTarget: 'ag-live:0.0', sessionId: 'abcd1234' } as unknown as ActiveSession;
    await stopInteractive(s, socket);

    expect(await hasSession('ag-live', socket)).toBe(false);
  });
});

describe('PHNX-3298 — stop resolves a unique local live id without a fleet wait', () => {
  it('unique local UUID skips the fleet then resolveOne hits that row', async () => {
    const { localLiveSelectorMatches, shouldSkipRemoteSweep } = await import('./go.js');
    const { resolveOne } = await import('./detach-core.js');
    const sid = 'c1a0de70-3298-4000-8000-000000003298';
    const row = { context: 'local', kind: 'claude', sessionId: sid, status: 'running' } as unknown as ActiveSession;
    expect(shouldSkipRemoteSweep(localLiveSelectorMatches([row], sid), sid)).toBe(true);
    const r = resolveOne(new Map([[sid, row]]), sid);
    expect('error' in r).toBe(false);
    expect((r as ActiveSession).sessionId).toBe(sid);
  });

  it('two local 8-hex collisions fail closed without racing the fleet', async () => {
    const { localLiveSelectorMatches, shouldSkipRemoteSweep } = await import('./go.js');
    const { resolveOne } = await import('./detach-core.js');
    const a = { context: 'local', kind: 'claude', sessionId: 'aaaaaaaa-1111-4000-8000-000000000001', status: 'running' } as unknown as ActiveSession;
    const b = { context: 'local', kind: 'codex', sessionId: 'aaaaaaaa-2222-4000-8000-000000000002', status: 'running' } as unknown as ActiveSession;
    expect(shouldSkipRemoteSweep(localLiveSelectorMatches([a, b], 'aaaaaaaa'), 'aaaaaaaa')).toBe(true);
    const r = resolveOne(new Map([[a.sessionId!, a], [b.sessionId!, b]]), 'aaaaaaaa');
    expect('error' in r && r.error).toMatch(/ambiguous/i);
  });
});

describe('sessions stop — plain-process teardown', () => {
  it('SIGTERMs a non-tmux agent process by pid, then waits for it to exit', async () => {
    const child = spawn('sleep', ['300'], { stdio: 'ignore' });
    const pid = child.pid!;
    expect(pid).toBeGreaterThan(0);
    const exited = new Promise<void>((r) => child.once('exit', () => r()));

    const s = { context: 'local', kind: 'codex', pid, sessionId: 'ef567890' } as unknown as ActiveSession;
    await stopInteractive(s);
    await exited;

    expect(() => process.kill(pid, 0)).toThrow();
  });
});

describe('ps stop — a dispatched run is reached by its id or name, never by a session id (PHNX-4818)', () => {
  const sessionId = '11111111-2222-4333-8444-555555555555';
  let home: string;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-ps-stop-task-'));
    fs.mkdirSync(path.join(home, '.agents', '.system', '.git'), { recursive: true });
    fs.writeFileSync(path.join(home, '.agents', 'agents.yaml'), 'agents: {}\n');
    const dir = path.join(home, '.agents', '.cache', 'hosts');
    fs.mkdirSync(dir, { recursive: true });
    const base = { host: 'gone-box', target: 'nobody@203.0.113.1', agent: 'claude', prompt: 'p', pid: 4242, createdAt: '2026-12-23T00:00:00.000Z' };
    fs.writeFileSync(path.join(dir, 'aa11bb22.json'), JSON.stringify({ ...base, id: 'aa11bb22', name: 'nightly', remoteLog: '/tmp/a.log', remoteExit: '/tmp/a.exit', status: 'completed', exitCode: 0 }));
    fs.writeFileSync(path.join(dir, 'cc33dd44.json'), JSON.stringify({ ...base, id: 'cc33dd44', sessionId, remoteLog: '/tmp/c.log', remoteExit: '/tmp/c.exit', status: 'running' }));
  });

  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  const stop = (...args: string[]) => {
    const tsxImport = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
    const r = spawnSync('node', ['--import', tsxImport, path.resolve(import.meta.dirname, '..', 'index.ts'), 'ps', 'stop', ...args], {
      cwd: path.resolve(import.meta.dirname, '..', '..'),
      env: { ...process.env, HOME: home, AGENTS_EVENTS_PATH: path.join(home, 'events.jsonl') },
      encoding: 'utf8', timeout: 60_000,
    });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  };

  it('names a finished run by its --name instead of stopping anything', () => {
    const r = stop('nightly');
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain('Run aa11bb22 is already completed (exit 0).');
  });

  it('a session id that a running record also carries goes to the live-session path', () => {
    const r = stop(sessionId);
    expect(r.out).not.toContain('Stopped run');
    expect(r.out).not.toContain('cc33dd44');
    expect(r.out).not.toContain('not set up');
    expect(r.status, r.out).toBe(1);
  });
});
