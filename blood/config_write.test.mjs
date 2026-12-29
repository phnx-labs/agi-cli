import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const base = fs.mkdtempSync('/tmp/cw-');
const home = path.join(base, 'native');
const reference = path.join(base, 'reference');
const bin = path.join(home, 'dist/bin/agents');
const binary = process.argv[2] && path.resolve(process.argv[2]);
const built = process.argv.includes('--built');
const lib = built ? '../cli/dist/lib' : '../cli/src/lib';
const ts = built ? ['node', '--no-warnings=ExperimentalWarning', fileURLToPath(new URL('../cli/dist/index.js', import.meta.url))]
  : ['bun', fileURLToPath(new URL('../cli/src/index.ts', import.meta.url))];
for (const key of Object.keys(process.env)) if (key !== 'PATH') delete process.env[key];
process.env.HOME = home;
fs.mkdirSync(home);
process.chdir(home);
const { machineId } = await import(`${lib}/machine-id.js`);
const git = (dir, ...args) => execFileSync('git', ['-C', dir + '/.agents', ...args], { encoding: 'utf8' });
const file = dir => dir + '/.agents/agents.yaml';
const initial = '# Local settings\nconfig:\n  interactiveHost: alder\n  # Preferred model\n  leadModel: swift\nexamples:\n' +
  Array.from({ length: 115 }, (_, i) => `  example${i}:\n    name: "café"\n    active: true\n`).join('');

function seed(dir) {
  const root = dir + '/.agents/';
  const device = root + 'devices/' + machineId();
  for (const sub of ['.system/.git', '.cache', '.history/devices']) fs.mkdirSync(root + sub, { recursive: true });
  fs.mkdirSync(device, { recursive: true });
  fs.writeFileSync(device + '/agents.yaml', 'config:\n  role: worker\n');
  fs.writeFileSync(root + '.history/devices/pins-' + machineId() + '.json', '{"agents":{"codex":"1.0.0"}}');
  fs.writeFileSync(root + '.cache/.migrated', 'v22');
  fs.writeFileSync(file(dir), initial, { mode: 0o600 });
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.name', 'Fixture');
  git(dir, 'config', 'user.email', 'fixture@example.invalid');
  git(dir, 'add', 'agents.yaml');
  git(dir, 'commit', '-qm', 'seed');
}

function snapshot(dir) {
  const root = dir + '/.agents/';
  return [fs.readFileSync(file(dir), 'utf8'), fs.statSync(file(dir)).mode,
    fs.readFileSync(root + 'devices/' + machineId() + '/agents.yaml', 'utf8'),
    fs.readFileSync(root + '.history/devices/pins-' + machineId() + '.json', 'utf8'),
    git(dir, 'log', '--format=%s %T %an %ae')];
}

async function run(cmd, dir, form, extra = {}) {
  const result = await promisify(execFile)(cmd[0], [...cmd.slice(1), 'config', ...form.split(' ')], {
    env: { HOME: dir, PATH: process.env.PATH, FORCE_COLOR: '0', ...(cmd === ts ? { AGENTS_CLI_DISABLE_AUTO_UPDATE: '1', AGENTS_SKIP_MIGRATION: '0' } : {}), ...extra },
    cwd: dir, timeout: 30000,
  }).catch(e => e);
  return [result.code ?? 0, result.stdout, result.stderr];
}

const sets = ['set lead.model light', 'set auto.pool workers', 'set summarizer.model mini', 'set summarizer.enabled off'];
const forms = [...sets, ...sets.map(form => 'unset ' + form.split(' ')[1])];
const native = (form, env) => run([bin], home, form, env);

async function lostReply(socket, timeout) {
  const upstream = socket + '.real';
  fs.renameSync(socket, upstream);
  let writes = 0;
  let calls = 0;
  const relay = net.createServer(client => {
    calls++;
    const peer = net.createConnection(upstream);
    client.pipe(peer);
    let line = '';
    peer.on('data', chunk => { line += chunk; });
    peer.on('end', () => {
      if (JSON.parse(line).result?.result?.status !== 'unset') return client.end(line);
      writes++;
      if (!timeout) client.end();
    });
  });
  await new Promise((resolve, reject) => relay.once('error', reject).listen(socket, resolve));
  try {
    const start = Date.now();
    const [code, stdout, stderr] = await native('unset lead.model');
    assert.equal(code, 1);
    assert.equal(stdout, '');
    assert.match(stderr, /outcome unknown/);
    assert.equal(writes, 1);
    assert.equal(calls, 1);
    assert.doesNotMatch(snapshot(home)[0], /leadModel:/);
    if (timeout) assert.ok(Date.now() - start >= 20000);
    console.log(timeout ? 'Timeout' : 'Dropped reply', 'after one committed unset, no retry');
  } finally {
    await new Promise(resolve => relay.close(resolve));
    fs.renameSync(upstream, socket);
  }
}

async function check() {
  seed(reference);
  if (!binary) {
    for (const [form, line] of [[sets[0], 'Set: lead.model = "light"'], [sets[3], 'Set: summarizer.enabled = false'],
      ['unset lead.model', 'Unset lead.model'], ['unset lead.model', 'No value set for lead.model']]) {
      assert.deepEqual(await run(ts, reference, form), [0, line + '\n', '']);
    }
    return;
  }
  seed(home);
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.copyFileSync(binary, bin);
  fs.writeFileSync(path.join(home, 'dist/index.js'), 'process.exit(3)');
  const { FeedStreamService } = await import(`${lib}/daemon/feed-stream-service.js`);
  const { FeedHubServer, callDaemon, feedHubSocketPath } = await import(`${lib}/feed/hub-server.js`);
  const { sharedFleetFeedHub } = await import(`${lib}/feed/watch.js`);
  const old = new FeedHubServer(sharedFleetFeedHub());
  const decline = async (form, env) => assert.deepEqual(await native(form, env), [3, '', ''], form);
  await decline(sets[0]);
  await old.start();
  try { await decline(sets[0]); } finally { await old.stop(); }
  const service = new FeedStreamService();
  await service.start({ log: () => {} });
  try {
    const socket = feedHubSocketPath();
    assert.equal(fs.statSync(path.dirname(socket)).mode & 0o777, 0o700);
    assert.equal(fs.statSync(socket).mode & 0o777, 0o600);
    for (const form of ['set daemon.enabled on', 'set lead.model --help', 'set lead.model', 'unset lead.model --json']) await decline(form);
    for (const env of [{ GIT_DIR: '.' }, { AGENTS_DEVICES_DIR: '.' }, { EMAIL: 'fixture' }]) await decline(sets[0], env);
    await decline('set unsupported.setting value');
    const params = { action: 'unset', key: 'lead.model', home: reference };
    assert.deepEqual(await callDaemon('config.write', params), { refused: true });
    assert.deepEqual(await callDaemon('config.write', { ...params, home, key: 'daemon.enabled' }), { refused: true });
    assert.deepEqual(snapshot(home), snapshot(reference));
    if (process.argv.includes('--before')) {
      for (const form of forms) await decline(form);
      console.log('Git home: 0/8 native');
      return;
    }
    if (built) {
      const options = { local: true, json: true, home, tz: null };
      const probe = () => Promise.all(['ps.list', 'feed.list'].map(method => callDaemon(method, options)));
      await probe();
      const release = createRequire(new URL('../cli/package.json', import.meta.url))('proper-lockfile').lockSync(file(home));
      let finished = false;
      const writing = native('set lead.model swift').then(result => { finished = true; return result; });
      try {
        await delay(500);
        const start = performance.now();
        await probe();
        assert.ok(!finished);
        console.log('ps.list and feed.list while locked:', Math.round(performance.now() - start), 'ms');
      } finally { release(); }
      assert.equal((await writing)[0], 0);
      assert.deepEqual(await run(ts, reference, 'set lead.model swift'), [0, 'Set: lead.model = "swift"\n', '']);
    }
    const commits = Number(git(home, 'rev-list', '--count', 'HEAD'));
    let count = 0;
    for (const form of [...forms, 'unset lead.model', 'set auto.pool invalid', 'set summarizer.enabled maybe']) {
      const env = { FORCE_COLOR: count++ % 2 && (built || forms.includes(form)) ? '1' : '0' };
      const [expected, actual] = await Promise.all([run(ts, reference, form, env), native(form, env)]);
      assert.equal(expected[0], form.endsWith('invalid') || form.endsWith('maybe') ? 1 : 0, expected[2]);
      assert.deepEqual(actual, expected, form);
      assert.deepEqual(snapshot(home), snapshot(reference), form);
    }
    assert.equal(Number(git(home, 'rev-list', '--count', 'HEAD')), commits + 8);
    console.log('Git home: 8/8 native, bytes, modes, commits, output and validation match');
    const results = await Promise.all(sets.map((form, i) => i < 2 ? native(form) : run(ts, home, form)));
    for (const result of results) assert.equal(result[0], 0, result[2]);
    const written = snapshot(home)[0];
    for (const text of ['leadModel: light', 'autoPool: workers', 'summarizerModel: mini', 'summarizerEnabled: false']) assert.ok(written.includes(text), text);
    console.log('Concurrent writers: all four settings kept');
    await lostReply(socket, false);
    if (process.argv.includes('--timeout')) {
      assert.equal((await native(sets[0]))[0], 0);
      await lostReply(socket, true);
    }
  } finally { await service.stop(); }
}

try { await check(); } finally {
  process.chdir('/');
  fs.rmSync(base, { recursive: true, force: true });
}
