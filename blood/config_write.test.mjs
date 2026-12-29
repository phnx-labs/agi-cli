import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const home = fs.mkdtempSync('/tmp/cw-');
const root = path.join(home, '.agents');
const file = path.join(root, 'agents.yaml');
const env = { HOME: home, PATH: process.env.PATH, AGENTS_SYNC_MACHINE_ID: 'alder', AGENTS_CLI_DISABLE_AUTO_UPDATE: '1', AGENTS_SKIP_MIGRATION: '0' };
for (const key of Object.keys(process.env)) delete process.env[key];
Object.assign(process.env, env);
const { ensureAgentsDir, withMetaLock } = await import('../cli/src/lib/state.js');
const bin = path.join(home, 'dist/bin/agents');
const entry = path.join(home, 'dist/index.js');
const ts = process.argv[3] ? ['node', '--no-warnings=ExperimentalWarning', path.resolve(process.argv[3])] : ['bun', fileURLToPath(new URL('../cli/src/index.ts', import.meta.url))];
const binary = process.argv[2];
const initial = 'config:\n  leadModel: swift\n';
const args = 'set lead.model light';

async function run(cmd, form, color = '0') {
  const result = await promisify(execFile)(cmd[0], [...cmd.slice(1), 'config', ...form.split(' ')], {
    env: { ...env, FORCE_COLOR: color }, cwd: home, timeout: 15000,
  }).catch(e => e);
  return [result.code ?? 0, result.stdout, result.stderr];
}

function snapshot() {
  const st = fs.lstatSync(file);
  return [fs.readFileSync(file, 'utf8'), st.mode, st.ino];
}

function seed(text) {
  fs.writeFileSync(file, text);
  fs.chmodSync(file, 0o600);
  return snapshot();
}

async function compare(text, form, output, color = '0') {
  const before = seed(text);
  const result = await run(ts, form, color);
  const [bytes, mode, inode] = snapshot();
  assert.equal(result[0], text === 'config: [' ? 1 : 0, result[2]);
  if (!result[0]) assert.equal(result[2], '');
  if (before[0] !== bytes) {
    assert.notEqual(inode, before[2]);
    assert.equal(mode & 0o777, 0o666 & ~process.umask());
  }
  if (output) assert.deepEqual([bytes, result[1]], output, form);
  if (!binary) return;
  const start = seed(text);
  assert.deepEqual(await run([bin], form, color), result, form);
  const [written, actualMode, actualInode] = snapshot();
  assert.deepEqual([written, actualMode, actualInode === start[2]], [bytes, mode, inode === before[2]], form);
  assert.ok(!fs.existsSync(file + '.lock'));
}

async function decline(form = args) {
  const before = snapshot();
  assert.deepEqual(await run([bin], form), [3, '', ''], form);
  assert.deepEqual(snapshot(), before);
  assert.ok(!fs.existsSync(file + '.lock'));
}

try {
  ensureAgentsDir();
  const sentinel = path.join(root, '.cache/.migrated');
  fs.mkdirSync(path.join(root, '.system/.git'));
  assert.equal((await run(ts, 'get lead.model'))[0], 0);
  assert.equal(fs.readFileSync(sentinel, 'utf8').trim(), 'v22');
  if (binary) {
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.copyFileSync(binary, bin);
    fs.writeFileSync(entry, 'process.exit(3)');
  }
  const pool = initial + '  autoPool: workers\n';
  await compare('', 'set lead.model swift', [initial, 'Set: lead.model = "swift"\n']);
  await compare(initial, 'set auto.pool workers', [pool, 'Set: auto.pool = "workers"\n']);
  await compare(pool, 'unset auto.pool', [initial, 'Unset auto.pool\n']);
  await compare(pool, 'set auto.pool all', [initial + '  autoPool: all\n', 'Set: auto.pool = "all"\n']);
  await compare(initial, 'unset summarizer.enabled', [initial, 'No value set for summarizer.enabled\n']);
  await compare(initial, 'set summarizer.enabled on', [initial + '  summarizerEnabled: true\n', 'Set: summarizer.enabled = true\n']);
  await compare(initial, 'set summarizer.model mini', [initial + '  summarizerModel: mini\n', 'Set: summarizer.model = "mini"\n']);
  await compare(pool, 'set summarizer.enabled off', [pool + '  summarizerEnabled: false\n', 'Set: summarizer.enabled = false\n']);
  if (binary) {
    await compare(pool, args, undefined, '1');
    await compare(pool, 'unset lead.model', undefined, '1');
    await compare(initial, 'set lead.model swift');
    await compare(initial, 'set lead.model bright-2.1');
    await compare(pool, 'unset lead.model');
    await compare(pool, 'set summarizer.enabled off', undefined, '1');
    for (const text of ['# note\n' + initial, initial.replace('swift', '"swift"'), initial.replace('swift', '&base swift'),
      initial.replace('swift', '雪'), initial.replaceAll('\n', '\r\n'), initial.trimEnd(), 'config: [', 'config: {}\n']) {
      seed(text);
      await decline();
      if (process.argv[3]) {
        fs.unlinkSync(entry);
        fs.symlinkSync(ts.at(-1), entry);
        await compare(text, args);
        fs.unlinkSync(entry);
        fs.writeFileSync(entry, 'process.exit(3)');
      }
    }
    if (process.argv[3]) console.log('ok: eight Node handovers match bytes, mode, stdout, stderr and status');
    seed(initial);
    for (const form of ['unset lead.model', 'set lead.model null', 'set auto.pool invalid', 'set daemon.enabled on',
      'set browser.profile work', 'set devices.alder.notes text', 'set lead.model light --json']) await decline(form);
    fs.unlinkSync(sentinel);
    await decline();
    fs.writeFileSync(sentinel, 'v22');
    fs.rmdirSync(path.join(root, '.cache/shims'));
    await decline();
    ensureAgentsDir();
    fs.chmodSync(root, 0o755);
    await decline();
    fs.chmodSync(root, 0o700);
    const legacy = path.join(root, '.history/devices/ignored.json');
    fs.mkdirSync(path.dirname(legacy), { recursive: true });
    fs.writeFileSync(legacy, '[]');
    await decline();
    fs.unlinkSync(legacy);
    await promisify(execFile)('git', ['init', '-q', root], { env });
    await decline();
    fs.rmSync(path.join(root, '.git'), { recursive: true });
    fs.renameSync(file, file + '.target');
    fs.symlinkSync(file + '.target', file);
    await decline();
    fs.unlinkSync(file);
    seed('');
    const [writers, locked] = withMetaLock(() => {
      const pending = [run([bin], args), run([bin], 'set auto.pool all'), run(ts, 'set summarizer.model mini'), run(ts, 'set summarizer.enabled on')];
      Bun.sleepSync(600);
      return [pending, snapshot()[0]];
    });
    for (const result of await Promise.all(writers)) assert.equal(result[0], 0, result[2]);
    assert.equal(locked, '', 'writer bypassed the TypeScript lock');
    assert.deepEqual(Bun.YAML.parse(snapshot()[0]).config, { leadModel: 'light', autoPool: 'all', summarizerModel: 'mini', summarizerEnabled: true });
    console.log('ok: four concurrent config writes survived the shared lock');
  }
  console.log('ok: config write parity');
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}
