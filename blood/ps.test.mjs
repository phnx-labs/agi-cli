import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
import { QUIET, stamp } from './stamp.mjs';

export async function comparePs(ts, blood, mode) {
  const home = fs.mkdtempSync(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'ps-'));
  const bin = path.join(home, 'dist/bin/agents');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.copyFileSync(blood, bin);
  const entry = path.join(home, 'dist/index.js');
  if (mode === '--timeout') fs.symlinkSync(ts.split(' ').at(-1), entry);
  else fs.writeFileSync(entry, 'process.exit(3)');
  fs.mkdirSync(path.join(home, '.agents/.system/.git'), { recursive: true });
  stamp(home, bin);
  const env = { HOME: home, PATH: process.env.PATH, AGENTS_CLI_DISABLE_AUTO_UPDATE: '1', ...QUIET };
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, env);
  const lib = mode === '--quick' ? '../cli/src/lib' : '../cli/dist/lib';
  const { FeedStreamService } = await import(`${lib}/daemon/feed-stream-service.js`);
  const { writeActiveSessionsCache } = await import(`${lib}/session/session-cache.js`);
  const { setBookmark } = await import(`${lib}/session/bookmarks.js`);
  const { machineId } = await import(`${lib}/machine-id.js`);
  const { upsertDevice } = await import(`${lib}/devices/registry.js`);
  const service = new FeedStreamService();
  const row = { kind: 'codex', context: 'headless', machine: machineId(), pid: process.pid, pidAlive: true, status: 'idle' };
  const rows = [
    { ...row, sessionId: '雪雪雪雪雪雪雪雪0123456789', label: '例', preview: '\x1b7' + '長'.repeat(70), status: 'input_required', awaitingReason: 'permission', cwd: '/srv/雪', pidCount: 3 },
    { ...row, sessionId: '00000002', context: 'terminal', windowId: 'win-42', cwd: '/srv/雪', version: '1.2.3' },
    { ...row, machine: 'birch', status: 'running', sessionId: '00000003', lead: true },
    { ...row, machine: 'cedar', status: 'running', sessionId: '00000004', activity: 'working', ticket: { id: 'TEST-1' } },
    { ...row, context: 'cloud', cloudProvider: 'example', cloudTaskId: '00000005' },
  ];
  async function run(command, args, extra) {
    const [file, ...head] = command.split(' ');
    const result = await promisify(execFile)(file, [...head, 'ps', ...args], { cwd: home, env: { ...env, ...extra } }).catch(e => e);
    return [result.stdout, result.stderr, result.code ?? 0];
  }
  const seed = (sessions, capturedAt = Date.now()) => {
    for (const scope of ['local', 'fleet']) writeActiveSessionsCache(scope, sessions, { capturedAt, remoteDeviceCount: sessions.length ? 2 : 0 });
  };
  try {
    if (mode !== '--timeout') assert.deepEqual(await run(bin, [], {}), ['', '', 3]);
    await service.start({ log: console.error });
    if (mode === '--timeout') {
      const start = performance.now();
      const child = spawnSync(bin, ['ps', '--json'], { cwd: home, env, timeout: 15_000, encoding: 'utf8' });
      const elapsed = performance.now() - start;
      assert.equal(child.status, 0);
      assert.ok(elapsed >= 1_000 && elapsed < 15_000, `${elapsed} ms`);
      assert.equal(child.stderr, '');
      assert.ok(Array.isArray(JSON.parse(child.stdout)));
      console.log('Blood through TypeScript after ps.list timeout', Math.round(elapsed), 'ms');
      return;
    }
    setBookmark('00000002', true);
    for (const [args, sessions] of [
      [[], rows], [['--json'], rows], [['--status', 'waiting'], rows], [['--status', 'idle,working', '--json'], rows],
      [['--local'], rows], [['--include-lead'], rows], [['--bookmarks'], rows], [['--status', 'waiting'], []],
      [['--max-age', '4'], rows], [[], [{ ...row, machine: 'm'.repeat(60) }]],
      [[], []], [['--json'], []], [['--status', 'closed'], null],
    ]) {
      if (mode === '--quick' && sessions && (sessions !== rows || args.length && args[0] !== '--json' && args[1] !== 'waiting')) continue;
      if (!sessions) await upsertDevice('unreachable', { platform: 'linux', user: 'fixture', address: { via: 'manual', ip: '127.0.0.1' } });
      for (const [COLUMNS, FORCE_COLOR] of [['60', '1'], ['160', '0']]) {
        if (mode === '--quick' && args.length && COLUMNS === '160') continue;
        const extra = { COLUMNS, FORCE_COLOR };
        seed(sessions ?? [], sessions ? Date.now() : 0);
        const expected = await run(ts, args, extra);
        if (!sessions) assert.match(expected[1], /unreachable.*skipped/);
        seed(sessions ?? [], sessions ? Date.now() : 0);
        const got = await run(bin, args, extra);
        assert.deepEqual(got, expected);
        console.log('same', COLUMNS, FORCE_COLOR, 'ps', ...args, 'exit', got[2]);
      }
    }
    for (const key of ['AGENTS_SESSIONS_DB', 'AGENTS_PROJECTS_DIR', 'AGENTS_SYNC_MACHINE_ID', 'AGENTS_SESSIONS_FORCE_REFRESH']) {
      assert.deepEqual(await run(bin, [], { [key]: '1' }), ['', '', 3]);
    }
    assert.deepEqual(await run(bin, [], { AGENTS_SESSIONS_LOCAL: '0' }), ['', '', 3]);
    // A peer answering a fleet sweep scans afresh: the seeded snapshot must not be what either CLI prints.
    for (const args of [['--local', '--json'], ['--json']]) {
      seed(rows);
      const expected = await run(ts, args, { AGENTS_SESSIONS_LOCAL: '1' });
      seed(rows);
      const got = await run(bin, args, { AGENTS_SESSIONS_LOCAL: '1' });
      assert.equal(got[2], 0, got[1]);
      assert.deepEqual(got, expected);
      assert.ok(!got[0].includes('00000002'), 'a sweep answer came from the snapshot');
      console.log('same AGENTS_SESSIONS_LOCAL=1 ps', ...args, 'fresh scan');
    }
    const names = ['Z', 'ä', 'a', 'A', '2', '10'];
    const ties = names.flatMap((name, i) => [
      { ...row, sessionId: '1000000' + i, cwd: '/srv/unit-' + name, startedAtMs: Date.UTC(2001, 0, 1, 0, 30) },
      { ...row, sessionId: '2000000' + i, machine: 'peer-' + name },
    ]);
    const callers = [{ LANG: 'en_US.UTF-8' }, { LANG: 'C.UTF-8' }, {}, { LC_ALL: 'sv_SE.UTF-8' }];
    for (const caller of mode === '--quick' ? callers.slice(0, 1) : callers) {
      for (const args of [[], ['--json']]) {
        const extra = { COLUMNS: '160', FORCE_COLOR: '0', ...caller };
        seed(ties);
        const expected = await run(ts, args, extra);
        const got = await run(bin, args, extra);
        assert.equal(got[2], 0);
        assert.deepEqual(got, expected);
        if (!args.length) {
          const order = ['10', '2', 'a', 'A', 'ä', 'Z'];
          for (const prefix of ['/srv/unit-', '▸ peer-']) {
            assert.deepEqual(got[0].split('\n').filter(line => line.includes(prefix)).map(line => line.split(prefix)[1].split(' ')[0]), order);
          }
          const day = new Date(ties[0].startedAtMs).getDate();
          assert.ok(got[0].includes(day === 1 ? "created Jan 1 '01" : "created Dec 31 '00"));
        }
        console.log('same', caller.LANG ?? caller.LC_ALL ?? 'unset', 'ps', ...args, 'exit', got[2]);
      }
    }
    const pacific = { TZ: 'America/Los_Angeles', COLUMNS: '160' };
    for (const args of [[], ['--json']]) {
      assert.deepEqual(await run(bin, args, pacific), ['', '', 3]);
    }
    console.log('unset daemon TZ, Pacific caller: text and JSON hand over');
    if (mode !== '--quick') {
      process.env.TZ = pacific.TZ;
      try {
        seed(ties);
        assert.deepEqual(await run(bin, [], {}), ['', '', 3]);
        assert.deepEqual(await run(bin, [], { TZ: 'UTC' }), ['', '', 3]);
        const local = await run(bin, [], pacific);
        assert.deepEqual(local, await run(ts, [], pacific));
        assert.match(local[0], /created Dec 31 '00/);
        console.log('same Pacific TZ, created Dec 31 \'00');
      } finally {
        delete process.env.TZ;
      }
    }
    seed([{ ...row, host: 'ghostty' }]);
    assert.deepEqual(await run(bin, [], {}), ['', '', 3]);
    seed([{ ...row, provenance: { mux: { kind: 'tmux', pane: '%1' } } }]);
    assert.deepEqual(await run(bin, ['--json'], {}), ['', '', 3]);
    for (const args of [['--max-age', '0'], ['-D', 'birch'], ['stop'], ['--help']]) {
      assert.deepEqual(await run(bin, args, {}), ['', '', 3]);
    }
    console.log('every ps case matches');
  } finally {
    await service.stop();
    fs.rmSync(home, { recursive: true, force: true });
  }
}
