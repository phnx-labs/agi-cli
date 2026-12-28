import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const home = fs.mkdtempSync('/tmp/dv-');
const env = { HOME: home, PATH: process.env.PATH, AGENTS_SYNC_MACHINE_ID: 'alder', AGENTS_CLI_DISABLE_AUTO_UPDATE: '1' };
for (const key of Object.keys(process.env)) delete process.env[key];
Object.assign(process.env, env);
const binary = process.argv[2];
const bin = path.join(home, 'dist/bin/agents');
const cli = fileURLToPath(new URL('../cli/src/index.ts', import.meta.url));
fs.cpSync(new URL('./testdata/home', import.meta.url), home, { recursive: true });
fs.mkdirSync(path.join(home, '.agents/.system/.git'), { recursive: true });
const { ensureAgentsDir } = await import('../cli/src/lib/state.js');
ensureAgentsDir();
const { FeedStreamService } = await import('../cli/src/lib/daemon/feed-stream-service.js');
const service = new FeedStreamService();
const meta = path.join(home, '.agents/agents.yaml');
const [defaults, ignored] = fs.readFileSync(meta, 'utf8').split('  ignored:');
fs.writeFileSync(meta, defaults);
const doc = path.join(home, '.agents/devices/alder/agents.yaml');

async function run(command, args, color = '0') {
  const result = await promisify(execFile)(command, args, { cwd: home, env: { ...env, FORCE_COLOR: color } }).catch(e => e);
  return [result.code ?? 0, result.stdout, result.stderr];
}

async function same(args, color) {
  const expected = await run('bun', [cli, 'devices', ...args], color);
  assert.equal(expected[0], 0, expected[2]);
  if (binary) assert.deepEqual(await run(bin, ['devices', ...args], color), expected, args.join(' '));
  return expected[1];
}

try {
  if (binary) {
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.copyFileSync(binary, bin);
    fs.writeFileSync(path.join(home, 'dist/index.js'), 'process.exit(3)');
    await service.start({ log: console.error });
    for (const args of [['list', '--health'], ['list', '--health', '--json'], ['config', 'missing'], ['config', 'birch', 'notes', 'test'], ['config', 'birch', 'notes', '--unset']]) {
      assert.deepEqual(await run(bin, ['devices', ...args]), [3, '', '']);
    }
  }
  const list = ['list', '--ignored'];
  assert.equal(await same(list), "No ignored nodes. 'agents devices ignore <name>' dismisses one — it won't be re-suggested.\n");
  fs.appendFileSync(doc, 'fleet:\n  ignored:' + ignored.replace('2026-', '2099-'));
  assert.equal(await same(list), "Ignored nodes (1)\n  phone                    0s ago · dismissed on alder\nUndo one with 'agents devices register <name>'.\n");
  assert.deepEqual(JSON.parse(await same([...list, '--json'])), [{ name: 'phone', ignoredAt: '2099-01-01T00:00:00.000Z', ignoredOn: 'alder' }]);
  const config = ['config', 'birch'];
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
  if (binary) {
    await same(['config', 'alder']);
    await same(['config', 'cedar', '--json']);
    fs.writeFileSync(meta, defaults + '  ignored:' + ignored);
    assert.deepEqual(await run(bin, ['devices', ...config]), [3, '', '']);
  }
  console.log('ok: ignored devices and piped config', binary ? 'through the daemon' : 'TypeScript parity');
} finally {
  if (binary) await service.stop();
  fs.rmSync(home, { recursive: true, force: true });
}
