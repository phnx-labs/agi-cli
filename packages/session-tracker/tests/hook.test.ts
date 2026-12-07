import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { execSync, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const pkgRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const hookPath = path.join(pkgRoot, 'src', 'hook.sh');
const dirs: string[] = [];

beforeAll(() => {
  if (!fs.existsSync(path.join(pkgRoot, 'dist', 'prune-state.js'))) {
    execSync('bun run build', { cwd: pkgRoot, stdio: 'inherit' });
  }
});

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('SessionStart hook launch metadata', () => {
  it.each(['codex', 'kimi', 'droid'])('atomically joins the effective run mode to a %s session id', (agent) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'session-tracker-hook-'));
    dirs.push(root);
    const home = path.join(root, 'home');
    const history = path.join(root, 'history');
    fs.mkdirSync(home);

    const result = spawnSync(hookPath, [agent], {
      input: JSON.stringify({ session_id: '019fd0c8-b3e9-77a2-a1a4-444698c4d897', cwd: '/repo' }),
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: home,
        AGENTS_HISTORY_DIR: history,
        AGENTS_RUN_MODE: 'edit',
        AGENTS_RUN_VERSION: '0.146.0',
        AGENTS_RUN_ACCOUNT_ID: 'account-original',
        AGENTS_ACTOR: 'muqsit',
        AGENTS_ACTOR_KIND: 'human',
      },
    });

    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(history, 'by-session', '019fd0c8-b3e9-77a2-a1a4-444698c4d897.json'), 'utf8'))).toMatchObject({
      sessionId: '019fd0c8-b3e9-77a2-a1a4-444698c4d897',
      mode: 'edit',
      version: '0.146.0',
      accountId: 'account-original',
      actor: 'muqsit',
      initiatedBy: 'human',
    });
  });

  it('records the origin version even when no launch mode is present', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'session-tracker-hook-'));
    dirs.push(root);
    const home = path.join(root, 'home');
    const history = path.join(root, 'history');
    const sessionId = '019fd0c8-b3e9-77a2-a1a4-444698c4dabc';
    fs.mkdirSync(home);

    const result = spawnSync(hookPath, ['codex'], {
      input: JSON.stringify({ session_id: sessionId, cwd: '/repo' }),
      encoding: 'utf8',
      env: { ...process.env, HOME: home, AGENTS_HISTORY_DIR: history, AGENTS_RUN_VERSION: '0.146.0', AGENTS_RUN_MODE: '' },
    });

    expect(result.status, result.stderr).toBe(0);
    const sidecar = JSON.parse(fs.readFileSync(path.join(history, 'by-session', `${sessionId}.json`), 'utf8'));
    expect(sidecar).toMatchObject({ sessionId, version: '0.146.0' });
    expect(sidecar.mode).toBeUndefined();
  });

  it('joins the tmux wrapper alias to a harness-native session id without losing mode metadata', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'session-tracker-hook-'));
    dirs.push(root);
    const home = path.join(root, 'home');
    const history = path.join(root, 'history');
    const sessionId = '019fd114-4689-7df1-963f-ce06e5a36aeb';
    fs.mkdirSync(home);
    const result = spawnSync(hookPath, ['codex'], {
      input: JSON.stringify({ session_id: sessionId, cwd: '/repo' }),
      encoding: 'utf8',
      env: { ...process.env, HOME: home, AGENTS_HISTORY_DIR: history, AGENTS_RUN_MODE: 'edit', AGENT_TMUX_SESSION_NAME: 'ag-codex-c1f3d813' },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(history, 'by-session', `${sessionId}.json`), 'utf8'))).toMatchObject({
      sessionId,
      mode: 'edit',
      aliases: ['ag-codex-c1f3d813'],
    });
  });

  it('reads the camelCase conversationId and cwd from a real agy SessionStart payload', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'session-tracker-hook-'));
    dirs.push(root);
    const home = path.join(root, 'home');
    fs.mkdirSync(home);
    const payload = fs.readFileSync(path.join(pkgRoot, 'tests', 'testdata', 'agy-session-start.json'), 'utf8');
    const result = spawnSync(hookPath, ['antigravity'], {
      input: payload,
      encoding: 'utf8',
      env: { ...process.env, HOME: home, AGENT_LAUNCH_ID: 'launch-agy', ANTIGRAVITY_CONVERSATION_ID: '' },
    });
    expect(result.status, result.stderr).toBe(0);
    const dir = path.join(home, '.agents', '.cache', 'terminals', 'sessions');
    const records = fs.readdirSync(dir).map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
    expect(records).toEqual([expect.objectContaining({
      session_id: 'd29a31e7-1a6d-406f-a17f-ed4e00638df2',
      agent: 'antigravity',
      cwd: '/tmp/agyprobe-tUi8is',
      launch_id: 'launch-agy',
      method: 'hook-stdin',
    })]);
  });

  it('keys the record on the agent, not the `sh -c` shell agy runs the hook through', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'session-tracker-hook-'));
    dirs.push(root);
    const home = path.join(root, 'home');
    fs.mkdirSync(home);
    const payload = fs.readFileSync(path.join(pkgRoot, 'tests', 'testdata', 'agy-session-start.json'), 'utf8');
    // The trailing `; true` keeps any sh from exec-ing the hook in place, as agy's does.
    const result = spawnSync('sh', ['-c', `${hookPath} antigravity; true`], {
      input: payload,
      encoding: 'utf8',
      env: { ...process.env, HOME: home },
    });
    expect(result.status, result.stderr).toBe(0);
    const dir = path.join(home, '.agents', '.cache', 'terminals', 'sessions');
    expect(fs.readdirSync(dir)).toEqual([`${process.pid}.json`]);
    expect(JSON.parse(fs.readFileSync(path.join(dir, `${process.pid}.json`), 'utf8')).pid).toBe(process.pid);
  });

  it('falls back to ANTIGRAVITY_CONVERSATION_ID when agy sends no payload', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'session-tracker-hook-'));
    dirs.push(root);
    const home = path.join(root, 'home');
    fs.mkdirSync(home);
    const result = spawnSync(hookPath, ['antigravity'], {
      input: '',
      encoding: 'utf8',
      env: { ...process.env, HOME: home, ANTIGRAVITY_CONVERSATION_ID: 'd29a31e7-1a6d-406f-a17f-ed4e00638df2' },
    });
    expect(result.status, result.stderr).toBe(0);
    const dir = path.join(home, '.agents', '.cache', 'terminals', 'sessions');
    const [record] = fs.readdirSync(dir).map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
    expect(record.session_id).toBe('d29a31e7-1a6d-406f-a17f-ed4e00638df2');
  });

  it('rejects a traversal session id before creating a temporary sidecar', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'session-tracker-hook-'));
    dirs.push(root);
    const home = path.join(root, 'home');
    const history = path.join(root, 'history');
    fs.mkdirSync(home);

    const result = spawnSync(hookPath, ['codex'], {
      input: JSON.stringify({ session_id: '../escaped', cwd: '/repo' }),
      encoding: 'utf8',
      env: { ...process.env, HOME: home, AGENTS_HISTORY_DIR: history, AGENTS_RUN_MODE: 'edit' },
    });

    expect(result.status, result.stderr).toBe(0);
    expect(fs.existsSync(path.join(history, 'escaped.json'))).toBe(false);
    expect(fs.existsSync(path.join(history, 'by-session'))).toBe(false);
  });
});


describe('SessionStart hook state-dir hygiene', () => {
  it('writes the live session file and prunes dead records in the same run', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'session-tracker-hygiene-'));
    dirs.push(root);
    const home = path.join(root, 'home');
    fs.mkdirSync(home);
    const stateDir = path.join(home, '.agents', '.cache', 'terminals', 'sessions');
    fs.mkdirSync(stateDir, { recursive: true });

    const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
    expect(dead.status).toBe(0);
    const deadPid = dead.pid!;

    fs.writeFileSync(path.join(stateDir, `${deadPid}.json`), JSON.stringify({ session_id: 'x', cwd: '/', pid: deadPid, ts: 1 }), 'utf8');
    fs.writeFileSync(path.join(stateDir, '999999.json'), '', 'utf8');
    fs.writeFileSync(path.join(stateDir, `.${deadPid}.abcdef`), 'orphan', 'utf8');

    const result = spawnSync(hookPath, ['codex'], {
      input: JSON.stringify({ session_id: '019fd0c8-b3e9-77a2-a1a4-444698c4d897', cwd: '/repo' }),
      encoding: 'utf8',
      env: { ...process.env, HOME: home },
    });

    expect(result.status, result.stderr).toBe(0);
    const remaining = new Set(fs.readdirSync(stateDir));
    expect(remaining.has(`${process.pid}.json`)).toBe(true);
    expect(remaining.has(`${deadPid}.json`)).toBe(false);
    expect(remaining.has('999999.json')).toBe(false);
    expect([...remaining].some((f) => /^\.\d+\./.test(f))).toBe(false);
  });
});
