import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';

const terminal = `
import os, pty, subprocess, sys, tty
master, slave = pty.openpty()
tty.setraw(slave)
child = subprocess.Popen(sys.argv[1:], stdin=slave, stdout=slave)
os.close(slave)
try:
    while data := os.read(master, 8192):
        sys.stdout.buffer.write(data)
except OSError as e:
    if e.errno != 5: raise
sys.exit(child.wait())
`;

export async function compareFeed(ts, blood, mode) {
  const home = fs.mkdtempSync('/tmp/feed-');
  const bin = path.join(home, 'dist/bin/agents');
  const entry = path.join(home, 'dist/index.js');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.copyFileSync(blood, bin);
  fs.writeFileSync(entry, 'process.exit(3)');
  fs.mkdirSync(path.join(home, '.agents/.system/.git'), { recursive: true });
  const env = { HOME: home, PATH: process.env.PATH, AGENTS_CLI_DISABLE_AUTO_UPDATE: '1' };
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, env);
  const quick = mode === '--quick';
  const lib = quick ? '../cli/src/lib' : '../cli/dist/lib';
  const { FeedStreamService } = await import(`${lib}/daemon/feed-stream-service.js`);
  const { FeedHubServer, callDaemon, feedHubSocketPath } = await import(`${lib}/feed/hub-server.js`);
  const { sharedFleetFeedHub } = await import(`${lib}/feed/watch.js`);
  const { publishBlock, removeBlock } = await import(`${lib}/feed/feed.js`);
  const { appendActivityEvent } = await import(`${lib}/feed/activity.js`);
  const service = new FeedStreamService();
  const old = new FeedHubServer(sharedFleetFeedHub());
  const sample = {
    host: 'birch', sessionId: 'session_0123456789', mailboxId: 'alpha', blockId: 'alpha', runtime: 'code',
    ts: '2001-01-01T12:00:00Z', ticket: 'TEST-2', project: 'demo', costOfDelay: 'high',
    questions: [{ header: 'Scope\nDetails', text: 'Which repo?\n' + '雪'.repeat(80), options: [{ label: 'One\nTwo', description: 'First\nSecond' }] }],
  };
  async function run(cmd, args, extra = {}, tty = false) {
    const command = [...cmd.split(' '), 'feed', ...args];
    if (tty) command.unshift('python3', '-c', terminal);
    const result = await promisify(execFile)(command[0], command.slice(1), { cwd: home, env: { ...env, ...extra }, timeout: 30000 }).catch(e => e);
    return [result.stdout, result.stderr, result.code ?? 0];
  }
  const fallback = async (args = [], extra = {}) => assert.deepEqual(await run(bin, args, extra), ['', '', 3]);
  const times = [[], []];
  async function same(args, extra, tty = false) {
    const start = performance.now();
    const expected = await run(ts, args, extra, tty);
    const mid = performance.now();
    const got = await run(bin, args, extra, tty);
    if (!tty && !args.length) {
      times[0].push(mid - start);
      times[1].push(performance.now() - mid);
    }
    assert.equal(expected[2], 0, expected[1]);
    for (const [i, stream] of ['stdout', 'stderr', 'exit'].entries()) {
      assert.ok(got[i] === expected[i], JSON.stringify([stream, args, extra, tty]));
    }
    console.log('same', tty ? 'tty' : 'pipe', 'feed', ...args, 'exit', got[2]);
    return expected;
  }
  try {
    async function offline() {
      await fallback();
      if (!quick && mode !== '--timeout') {
        fs.unlinkSync(entry);
        fs.symlinkSync(ts.split(' ').at(-1), entry);
        await same(['--local', '--json'], {});
        fs.unlinkSync(entry);
        fs.writeFileSync(entry, 'process.exit(3)');
      }
    }
    await offline();
    await old.start();
    try {
      await assert.rejects(callDaemon('feed.list', {}), { code: 'METHOD_NOT_FOUND' });
      await offline();
    } finally { await old.stop(); }
    await service.start({ log: console.error });
    if (mode === '--timeout') {
      fs.unlinkSync(entry);
      fs.symlinkSync(ts.split(' ').at(-1), entry);
      publishBlock({ ...sample, ts: new Date().toISOString(), questions: [{ text: 'Should I continue?' }] });
      const start = performance.now();
      const child = spawnSync(bin, ['feed', '--local', '--json'], { cwd: home, env, timeout: 32000, encoding: 'utf8' });
      const elapsed = performance.now() - start;
      assert.equal(child.status, 0, child.stderr);
      assert.ok(elapsed >= 20000 && elapsed < 32000);
      assert.deepEqual(JSON.parse(child.stdout), []);
      const result = await callDaemon('feed.list', { local: true, json: true, home, tz: null });
      assert.deepEqual(result.rows, []);
      const { readBox, mailboxDir } = await import(`${lib}/mailbox.js`);
      assert.equal(readBox(mailboxDir('alpha')).length, 1);
      console.log('feed.list timeout through TypeScript', Math.round(elapsed), 'ms, one answer');
      return;
    }
    await same([], {});
    const combined = ['--filter', 'all', '--flat'];
    const { readBox, mailboxDir } = await import(`${lib}/mailbox.js`);
    const pending = { ...sample, sessionId: 'pending', mailboxId: 'pending', blockId: 'pending', questions: [{ text: 'Should I continue?' }] };
    publishBlock(pending);
    await fallback(combined);
    assert.equal(readBox(mailboxDir('pending')).length, 0, 'handover must precede suppression');
    if (!quick) {
      fs.unlinkSync(entry);
      fs.symlinkSync(ts.split(' ').at(-1), entry);
    }
    const resolved = await run(quick ? ts : bin, combined);
    assert.equal(resolved[2], 0);
    assert.equal(resolved[1], '');
    assert.ok(resolved[0].startsWith('1 stall auto-resolved by policy\nNo open blocks after stall suppression.'));
    assert.equal(readBox(mailboxDir('pending')).length, 1);
    if (!quick) {
      fs.unlinkSync(entry);
      fs.writeFileSync(entry, 'process.exit(3)');
    }
    console.log('flat combined handover preserves one stall digest and one message');
    await same(['--local', '--filter', 'updates'], {});
    publishBlock(sample);
    publishBlock({ ...sample, host: 'cedar', mailboxId: 'beta', blockId: 'beta', sessionId: 'beta', runtime: 'iterm' });
    const event = { sessionId: sample.sessionId, host: 'birch', project: 'demo', ts: new Date(Date.now() - 7500000).toISOString() };
    appendActivityEvent({ ...event, event: 'worktree.created', detail: 'demo' });
    appendActivityEvent({ ...event, event: 'pr.opened', tier: 'milestone', detail: '例'.repeat(80) });
    appendActivityEvent({ ...event, event: 'status.posted', title: 'Update\nNext', detail: 'First\n\nSecond', attachments: [{ kind: 'file', href: 'docs/notes' }] });
    if (mode === '--coverage') {
      const { upsertDevice } = await import(`${lib}/devices/registry.js`);
      for (const [index, name] of ['birch', 'cedar', 'elm'].entries()) {
        await upsertDevice(name, { platform: 'linux', user: 'fixture', address: { via: 'manual', dnsName: name + '.invalid' } });
        for (let n = 0; n < 8; n++) {
          const id = name + n;
          const project = ['demo', 'library', 'tools'][index];
          publishBlock({ ...sample, blockId: id, sessionId: id, mailboxId: id, host: name, project, ticket: 'TEST-' + (10 + n) });
          appendActivityEvent({ ...event, host: name, sessionId: id, project, event: 'status.posted', title: 'Progress', detail: 'Testing' });
        }
      }
      const formats = ['json', 'pipe', 'tty'];
      for (const format of formats) {
        let native = 0;
        let total = 0;
        for (const filter of ['', 'needs', 'updates', 'all']) {
          for (let mask = 0; mask < (filter ? 8 : 1); mask++) {
            const flags = ['--all', '--local', '--flat'].filter((_, bit) => mask & (1 << bit));
            for (const project of ['', 'demo', 'library', 'tools', 'empty']) {
              const args = [...flags];
              if (filter) args.push('--filter=' + filter);
              if (project) args.push('--project=' + project);
              if (format === 'json') args.push('--json');
              const [out, err, code] = await run(bin, args, { TERM: 'xterm-256color' }, format === 'tty');
              const local = args.includes('--local');
              let reason = '';
              if (!local && filter === 'updates') reason = 'peer posts';
              if (!local && format !== 'json' && filter === 'all') {
                if (!args.includes('--flat')) reason = 'combined peer posts';
                else if (project === 'empty') reason = 'no matching flat blocks';
              }
              total++;
              if (code === 3) {
                console.log('handover', format, ...args, '=>', reason || 'unexpected');
                assert.ok(reason && !out && !err);
              } else {
                assert.equal(code, 0);
                assert.ok(!reason && out);
                if (!filter && !project) assert.match(err, /birch: unreachable/);
                native++;
              }
            }
          }
        }
        console.log(format, native, 'native of', total);
      }
      return;
    }
    const socket = feedHubSocketPath();
    const upstream = socket + '.real';
    fs.renameSync(socket, upstream);
    let change;
    let altered = 0;
    const relay = net.createServer(client => {
      const peer = net.createConnection(upstream);
      client.pipe(peer);
      let line = '';
      peer.setEncoding('utf8');
      peer.on('data', chunk => { line += chunk; });
      peer.on('end', () => {
        const reply = JSON.parse(line);
        const data = reply.result;
        const blocks = data.rows ?? data.flat ?? data.groups.flatMap(group => group.blocks);
        assert.ok(blocks.length >= 2);
        if (change) {
          change(blocks.at(-1), data);
          altered++;
        }
        client.end(JSON.stringify(reply) + '\n');
      });
    });
    await new Promise((resolve, reject) => relay.once('error', reject).listen(socket, resolve));
    try {
      for (const args of [['--local'], ['--local', '--flat'], ['--local', '--json']]) {
        change = undefined;
        assert.equal((await run(bin, args))[2], 0);
        for (change of [
          b => { b.mailboxId = 42; }, b => { b.host = false; }, b => { b.ts = null; },
          b => { delete b.questions; }, b => { b.questions = {}; },
        ]) await fallback(args);
      }
      assert.equal(altered, 15);
      console.log('15 malformed daemon replies handed over before output');
      const dates = [
        ...['ts', 'parkedAt', 'defaultedAt', 'continuedAt', 'notifiedAt'].map(key => b => { b[key] = '2026-01-01'; }),
        b => { b.notifiedAt = 1700000000000; }, b => { b.parkedAt = null; },
        (b, data) => { data.activity = [{ ...data.activity[0], ts: '2026-01-01' }]; },
      ];
      for (const args of [['--local'], ['--local', '--flat']]) {
        for (change of dates) await fallback(args);
      }
      for (change of dates.slice(0, 7)) assert.equal((await run(bin, ['--local', '--json']))[2], 0);
      change = undefined;
      assert.equal(altered, 15 + 2 * dates.length + 7);
      console.log(`${2 * dates.length} dates that are not RFC 3339 handed over before text output; --json prints them raw`);
    } finally {
      relay.close();
      fs.renameSync(upstream, socket);
    }
    publishBlock({ ...sample, project: 'timing', sessionId: 'hours', mailboxId: 'hours', blockId: 'hours',
      ts: new Date(Date.now() - 13_500_000).toISOString(), delayRank: { burnUsdPerHour: 0 } });
    publishBlock({ ...sample, project: 'timing', sessionId: 'rounded', mailboxId: 'rounded', blockId: 'rounded',
      downstreamAgents: 1, delayRank: { burnUsdPerHour: 42.75 / 1440, decisionIrreducibility: 1 } });
    const timing = ['--local', '--flat', '--project', 'timing'];
    const expected = await run(ts, timing);
    const actual = await run(bin, timing);
    for (const label of ['3h ago', 'rank:43']) {
      assert.ok(expected[0].includes(label), 'TypeScript missing ' + label);
      assert.ok(actual[0].includes(label), 'Blood missing ' + label);
    }
    assert.deepEqual(actual, expected);
    removeBlock('hours');
    removeBlock('rounded');
    const stalled = { ...sample, sessionId: 'dated', mailboxId: 'dated', blockId: 'dated', questions: [{ text: 'Should I continue?' }] };
    publishBlock(stalled);
    publishBlock({ ...sample, project: 'dates', sessionId: 'day', mailboxId: 'day', blockId: 'day', ts: '2026-01-01' });
    await fallback(['--local']);
    assert.equal(readBox(mailboxDir('dated')).length, 1, 'the daemon answers the stall before Blood hands over');
    const after = await run(ts, ['--local']);
    assert.equal(after[2], 0, after[1]);
    assert.match(after[0], /d ago/);
    assert.doesNotMatch(after[0], /NaN/);
    assert.equal(readBox(mailboxDir('dated')).length, 1, 'TypeScript after the handover sends no second answer');
    removeBlock('day');
    console.log('a date that is not RFC 3339 hands over after the stall answer, and the stall is answered once');
    if (!quick) {
      const stall = { ...sample, sessionId: 'stall', mailboxId: 'stall', blockId: 'stall', questions: [{ text: 'Should I continue?' }] };
      publishBlock(stall);
      await same(['--all'], {});
      const expected = await run(ts, ['--local']);
      assert.match(expected[0], /1 stall auto-resolved/);
      publishBlock({ ...stall, generation: 'second' });
      assert.deepEqual(await run(bin, ['--local']), expected);
    }
    const cases = [[], ['--flat'], ['--json'], ['--local', '--filter', 'all'], ['--local', '--filter', 'updates'],
      ['--all'], ['--project', 'demo'], ['--project', 'empty'], ['--filter', 'needs'], ['--local'],
      ['--filter', 'all', '--json'], ['--filter', 'all', '--flat'], ['--filter', 'updates', '--local', '--json']];
    for (const args of quick ? cases.slice(0, 5) : cases) {
      await same(args, { FORCE_COLOR: '1', COLUMNS: '60' });
      if (!quick) {
        await same(args, { FORCE_COLOR: '0', COLUMNS: '160' });
        await same(args, { TERM: 'xterm-256color' }, true);
      }
    }
    const peer = [['--filter', 'updates'], ['--filter', 'updates', '--json'], ['--filter', 'all']];
    for (const args of peer) {
      await fallback(args);
      if (!quick) assert.deepEqual(await run(bin, args, { TERM: 'xterm-256color' }, true), ['', '', 3]);
    }
    if (!quick) await same(['--project=demo', '--filter=all', '--flat'], { FORCE_COLOR: '1' });
    for (const args of [['--dispatch'], ['watch'], ['post'], ['answer'], ['--device', 'birch'], ['--kill', 'alpha'], ['--pause', 'alpha']]) await fallback(args);
    await fallback([], { TZ: 'UTC' });
    for (const key of ['AGENTS_SESSIONS_DB', 'AGENTS_PROJECTS_DIR', 'AGENTS_SYNC_MACHINE_ID', 'AGENTS_DEVICES_DIR',
      'AGENTS_SESSIONS_LOCAL', 'AGENTS_SESSIONS_FORCE_REFRESH', 'AGENTS_MAILBOX_TTL']) {
      await fallback([], { [key]: '1' });
      console.log('handover feed => caller override', key);
    }
    if (!quick) {
      for (const samples of times) samples.length = 0;
      for (let i = 0; i < 7; i++) await same([], {});
      console.log('median ms TypeScript / Blood', ...times.map(a => a.sort((x, y) => x - y)[3].toFixed(1)));
      const { upsertDevice } = await import(`${lib}/devices/registry.js`);
      for (const name of ['first', 'second']) {
        await upsertDevice(name, { platform: 'linux', user: 'fixture', address: { via: 'manual', dnsName: name + '.invalid' } });
      }
      const [, warnings] = await same([], { FORCE_COLOR: '1' });
      assert.match(warnings, /first: unreachable.*skipped/);
      assert.match(warnings, /second: unreachable.*skipped/);
      await same(['--json'], {}, true);
      console.log('two peer warnings match on stderr');
    }
    console.log('every feed case matches');
  } finally {
    await service.stop();
    fs.rmSync(home, { recursive: true, force: true });
  }
}
