import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const home = fs.mkdtempSync('/tmp/dv-');
const env = { HOME: home, PATH: process.env.PATH, AGENTS_SYNC_MACHINE_ID: 'alder', AGENTS_CLI_DISABLE_AUTO_UPDATE: '1', AGENTS_DISABLE_EVENT_LOG: '1', AGENTS_DISABLE_PERF: '1' };
for (const key of Object.keys(process.env)) delete process.env[key];
Object.assign(process.env, env);
const binary = process.argv[2];
const bin = path.join(home, 'dist/bin/agents');
const cli = fileURLToPath(new URL('../cli/src/index.ts', import.meta.url));
fs.cpSync(new URL('./testdata/home', import.meta.url), home, { recursive: true });
fs.mkdirSync(path.join(home, '.agents/.system/.git'), { recursive: true });
const { ensureAgentsDir } = await import('../cli/src/lib/state.js');
ensureAgentsDir();
fs.writeFileSync(path.join(home, 'package.json'), '{"version":"9.8.7"}');
const { writeStartupStamp } = await import('../cli/src/lib/startup/stamp.js');
writeStartupStamp('9.8.7', Date.now(), true);
const { FeedStreamService } = await import('../cli/src/lib/daemon/feed-stream-service.js');
const service = new FeedStreamService();
const meta = path.join(home, '.agents/agents.yaml');
const [defaults, ignored] = fs.readFileSync(meta, 'utf8').split('  ignored:');
fs.writeFileSync(meta, defaults);
const doc = path.join(home, '.agents/devices/alder/agents.yaml');

async function run(command, args, color = '0', extra = {}) {
  const result = await promisify(execFile)(command, args, { cwd: home, env: { ...env, FORCE_COLOR: color, ...extra } }).catch(e => e);
  return [result.code ?? 0, result.stdout, result.stderr];
}

const TERMINAL = `import pty, subprocess, sys
master, slave = pty.openpty()
out = slave if sys.argv[1] == 'both' else None
sys.exit(subprocess.run(sys.argv[2:], stdin=slave, stdout=out, timeout=10).returncode)`;
const HANDED_OVER = [3, '', ''];

async function same(args, color) {
  const expected = await run('bun', [cli, 'devices', ...args], color);
  assert.equal(expected[0], 0, expected[2]);
  if (binary) assert.deepEqual(await run(bin, ['devices', ...args], color), expected, args.join(' '));
  return expected[1];
}

const list = ['list', '--ignored'];
const config = ['config', 'birch'];

try {
  if (binary) {
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.copyFileSync(binary, bin);
    fs.writeFileSync(path.join(home, 'dist/index.js'), 'process.exit(3)');
    await service.start({ log: console.error });
    fs.writeFileSync(meta, defaults.replace('fleet:\n', 'fleet:\n  devices: {}\n') + '  ignored:' + ignored);
    const before = [meta, doc].map(file => fs.readFileSync(file, 'utf8'));
    for (const args of [config, list]) assert.equal((await run(bin, ['devices', ...args], '0', { AGENTS_SKIP_MIGRATION: '1' }))[0], 0);
    assert.deepEqual([meta, doc].map(file => fs.readFileSync(file, 'utf8')), before, 'a read changed the settings files');
    fs.writeFileSync(meta, defaults);
    for (const args of [['list', '--health'], ['list', '--health', '--json'], ['config', 'missing'], ['config', 'birch', 'notes', 'test'], ['config', 'birch', 'notes', '--unset']]) {
      assert.deepEqual(await run(bin, ['devices', ...args]), HANDED_OVER);
    }
  }
  assert.equal(await same(list), "No ignored nodes. 'agents devices ignore <name>' dismisses one — it won't be re-suggested.\n");
  fs.appendFileSync(doc, 'fleet:\n  ignored:' + ignored.replace('2026-', '2099-'));
  assert.equal(await same(list), "Ignored nodes (1)\n  phone                    0s ago · dismissed on alder\nUndo one with 'agents devices register <name>'.\n");
  assert.deepEqual(JSON.parse(await same([...list, '--json'])), [{ name: 'phone', ignoredAt: '2099-01-01T00:00:00.000Z', ignoredOn: 'alder' }]);
  const text = await same(config);
  assert.ok(text.startsWith("Config for 'birch'\n  agents.max-concurrent    4  (fleet default)  "));
  assert.ok(text.includes('\n  notes                    — (default)  '));
  const data = JSON.parse(await same([...config, '--json']));
  assert.equal(data.device, 'birch');
  assert.deepEqual(data.config.notes, { value: null, source: 'default' });
  assert.deepEqual(data.config['agents.max-concurrent'], { value: 4, source: 'fleet' });
  assert.deepEqual(data.config['ssh.user'], { value: 'builder', source: 'device' });
  const colored = await same(config, '1');
  assert.ok(colored.includes('\x1b[36m4\x1b[39m\x1b[33m  (fleet default)\x1b[39m'));
  assert.ok((await same(list, '1')).startsWith('\x1b[1mIgnored nodes (1)\x1b[22m'));
  const docText = fs.readFileSync(doc, 'utf8');
  const dismissedAt = at => fs.writeFileSync(doc, docText.replace('2099-01-01T00:00:00.000Z', at));
  dismissedAt(new Date(Date.now() - 11_400_000).toISOString());
  assert.ok((await same(['ls', '--ignored'])).includes('3h ago'));
  if (binary) {
    for (const at of ['1700000000', '1700000000000', '2026', '-1', '2026-01-01']) {
      dismissedAt(at);
      assert.deepEqual(await run(bin, ['devices', ...list]), HANDED_OVER, at);
    }
    dismissedAt('2099-01-01T00:00:00.000Z');
    fs.writeFileSync(doc, docText.replace(', ignoredOn: alder', ''));
    assert.deepEqual(await run(bin, ['devices', ...list]), HANDED_OVER, 'the daemon rejects an ignored row without ignoredOn');
    fs.writeFileSync(doc, docText);
    const socket = path.join(home, '.agents/.cache/helpers/feed/feed-stream.sock');
    fs.renameSync(socket, socket + '.real');
    const fake = net.createServer(client => {
      let line = '';
      client.setEncoding('utf8').on('data', chunk => {
        line += chunk;
        if (!line.includes('\n')) return;
        const row = { name: 'phone', ignoredAt: '2099-01-01T00:00:00.000Z' };
        client.end(JSON.stringify({ jsonrpc: '2.0', id: JSON.parse(line).id, result: { ignored: [row] } }) + '\n');
      });
    });
    await new Promise((resolve, reject) => fake.once('error', reject).listen(socket, resolve));
    try {
      assert.deepEqual(await run(bin, ['devices', ...list]), HANDED_OVER, 'a daemon row without ignoredOn');
    } finally {
      await new Promise(resolve => fake.close(resolve));
      fs.renameSync(socket + '.real', socket);
    }
    const python = (mode, args) => run('python3', ['-c', TERMINAL, mode, bin, 'devices', ...args]);
    assert.deepEqual(await python('both', config), HANDED_OVER);
    assert.deepEqual(await python('input', config), [0, text, '']);
    assert.deepEqual(await run(bin, ['devices', ...config], '0', { AGENTS_SYNC_MACHINE_ID: 'birch' }), HANDED_OVER);
    assert.deepEqual(await run(bin, ['devices', ...list], '0', { AGENTS_DEVICES_DIR: path.join(home, 'other') }), HANDED_OVER);
    const system = path.join(home, '.agents/.system');
    fs.chmodSync(system, 0o755);
    assert.deepEqual(await run(bin, ['devices', ...list]), HANDED_OVER);
    fs.chmodSync(system, 0o700);
    await same(['config', 'alder']);
    await same(['config', 'cedar', '--json']);
    fs.writeFileSync(meta, defaults + '  ignored:' + ignored);
    assert.deepEqual(await run(bin, ['devices', ...config]), HANDED_OVER);
  }
  console.log('ok: ignored devices and piped config', binary ? 'through the daemon' : 'TypeScript parity');
} finally {
  if (binary) await service.stop();
  fs.rmSync(home, { recursive: true, force: true });
}
