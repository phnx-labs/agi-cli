import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const base = fs.realpathSync(fs.mkdtempSync('/tmp/cw-'));
const home = path.join(base, 'native');
const reference = path.join(base, 'reference');
const bin = path.join(home, 'dist/bin/agents');
const binary = process.argv[2] && path.resolve(process.argv[2]);
const previous = process.argv.includes('--previous') && path.resolve(process.argv[process.argv.indexOf('--previous') + 1]);
const defaults = process.argv.includes('--defaults');
const deviceMatrix = process.argv.includes('--devices');
const projectMatrix = process.argv.includes('--projects');
const full = process.argv.includes('--keys');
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
const initial = '# Local settings\nconfig:\n  interactiveHost: alder\n  # Preferred model\n  leadModel: swift\n  leadAccount: demo\nexamples:\n' +
  Array.from({ length: 115 }, (_, i) => `  example${i}:\n    name: "café"\n    active: true\n`).join('');

function metadata(dir) {
  const root = dir + '/.agents/';
  return [file(dir), root + 'devices/' + machineId() + '/agents.yaml',
    root + '.history/devices/pins-' + machineId() + '.json', root + '.history/version-resources.json'];
}

function seed(dir) {
  const root = dir + '/.agents/';
  const device = root + 'devices/' + machineId();
  for (const sub of ['.system/.git', '.cache', '.history/devices']) fs.mkdirSync(root + sub, { recursive: true });
  fs.mkdirSync(device, { recursive: true });
  fs.writeFileSync(device + '/agents.yaml', 'config:\n  role: worker\n');
  fs.writeFileSync(root + '.history/devices/pins-' + machineId() + '.json', '{"agents":{"codex":"1.0.0"}}');
  fs.writeFileSync(root + '.cache/.migrated', 'v22');
  fs.writeFileSync(file(dir), initial, { mode: 0o600 });
  fs.writeFileSync(metadata(dir)[3], '{"codex":{"1.0":{"rules":"base"}}}');
  metadata(dir).forEach((name, i) => fs.chmodSync(name, i % 2 ? 0o640 : 0o600));
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.name', 'Fixture');
  git(dir, 'config', 'user.email', 'fixture@example.invalid');
  git(dir, 'add', 'agents.yaml');
  git(dir, 'commit', '-qm', 'seed');
}

function snapshot(dir) {
  const root = dir + '/.agents/';
  const modes = metadata(dir).map(name => fs.statSync(name).mode & 0o777);
  assert.deepEqual(modes, [0o600, 0o640, 0o600, 0o640]);
  return [fs.readFileSync(file(dir), 'utf8'), fs.readFileSync(metadata(dir)[3], 'utf8'),
    fs.readFileSync(root + 'devices/' + machineId() + '/agents.yaml', 'utf8'),
    fs.readFileSync(root + '.history/devices/pins-' + machineId() + '.json', 'utf8'),
    git(dir, 'log', '--format=%s %T %an %ae')];
}

// Config writes hand over for any AGENTS_* caller, so the binary runs with logging on: a real stamp and a fresh prune marker.
async function stampHome(dir) {
  assert.equal(dir, process.env.HOME);
  const { writeStartupStamp } = await import(`${lib}/startup/stamp.js`);
  writeStartupStamp('', Date.now(), true);
  fs.mkdirSync(dir + '/.agents/.history/events', { recursive: true });
  fs.writeFileSync(dir + '/.agents/.history/events/.last-prune', '');
}

async function run(cmd, dir, form, extra = {}, cwd = dir) {
  const mask = process.umask() === 0o022 ? '077' : '022';
  if (cmd[0] === bin) await stampHome(dir);
  const args = Array.isArray(form) ? form : ['config', ...form.split(' ')];
  const result = await promisify(execFile)('sh', ['-c', 'umask "$1"; shift; exec "$@"', 'caller', mask, ...cmd, ...args], {
    env: { HOME: dir, PATH: process.env.PATH, FORCE_COLOR: '0', ...(cmd[0] !== bin ? { AGENTS_CLI_DISABLE_AUTO_UPDATE: '1', AGENTS_SKIP_MIGRATION: '0' } : {}), ...extra },
    cwd, timeout: 30000,
  }).catch(e => e);
  return [result.code ?? 0, result.stdout, result.stderr];
}

const sets = ['set lead.model light', 'set auto.pool workers', 'set summarizer.model mini', 'set summarizer.enabled off'];
const forms = [...sets, ...sets.map(form => 'unset ' + form.split(' ')[1])];
const native = (form, env) => run([bin], home, form, env);
const decline = async (form, env) => assert.deepEqual(await native(form, env), [3, '', ''], form);

const { writableKeys, canWriteSetting, createsDeviceDoc } = await import(`${lib}/config-write.js`);
const deviceSpecs = await import(`${lib}/device-config.js`);
const { configKeySpec } = deviceSpecs;
const yaml = createRequire(new URL('../cli/package.json', import.meta.url))('yaml');
const extended = writableKeys.filter(key => !sets.some(form => form.split(' ')[1] === key));
const examples = {
  'interactive.host': 'birch',
  'browser.device': 'birch',
  'summarizer.baseUrl': 'https://example.invalid',
  'menubar.menu.pinnedProjects': 'café,alpha',
  'menubar.menu.tabOrder': '["inbox","home","sessions"]',
};
function keyCases(keys) {
  const valid = keys.flatMap(key => {
    const spec = configKeySpec(key);
    const sample = spec.defaultValue ?? (spec.type === 'bool' ? true : key.endsWith('Agent') ? 'claude' : 'demo');
    const raw = examples[key] ?? (typeof sample === 'string' ? sample : JSON.stringify(sample));
    return [`set ${key} ${raw}`, `unset ${key}`];
  });
  valid.push('unset lead.account');
  const invalid = keys.flatMap(key => {
    const spec = configKeySpec(key);
    if (spec.type === 'string' && !spec.validate?.('!')) return [];
    return [`set ${key} ${spec.type === 'string-list' ? '[1]' : '!'}`];
  });
  invalid.push('set menubar.menu.workingRowsShown 5', 'set menubar.menu.hiddenTabs [');
  return { valid, invalid };
}

const { ALL_AGENT_IDS } = await import(`${lib}/agents.js`);
const caps = ['per_day', 'per_project', 'per_run', 'require_confirm_over', 'on_exceed', ...ALL_AGENT_IDS.map(id => 'per_agent.' + id)];
const preferences = { model: 'swift', mode: 'full', effort: 'high', 'tier.cheap': 'small', 'tier.default': 'base', 'tier.best': 'large', 'tier.ultra': 'top' };
const changes = [
  ...caps.map(cap => ['budget.' + cap, cap === 'on_exceed' ? 'warn' : '$1.25', 'bad']),
  ...['claude', 'codex@*', 'kimi:0.19.2', 'claude@2.1.45'].flatMap(selector =>
    Object.entries(preferences).map(([field, value]) => [`run.${selector}.${field}`, value, ['effort', 'mode'].includes(field) ? 'bad' : ''])),
];
const validDefaults = changes.flatMap(([key, value]) => [`set ${key} ${value}`, `unset ${key}`]);

async function compareDefaults() {
  const selectors = ['kimi:0.19.2', 'codex:*', 'claude:2.1.45', 'kimi:*', 'claude:*', 'claude:i', 'claude:I'];
  for (const dir of [home, reference]) {
    const rows = field => selectors.map(key => `    "${key}": { ${field}: demo }\n`).join('');
    fs.appendFileSync(file(dir), 'run:\n  defaults:\n' + rows('model') + 'model:\n  tiers:\n' + rows('cheap'));
    fs.mkdirSync(dir + '/project/sub', { recursive: true });
    fs.writeFileSync(dir + '/project/agents.yaml', 'budget: { per_day: 42 }\n');
  }
  const invalid = changes.map(([key, , bad]) => `set ${key} ${bad}`);
  const cases = defaults ? [...validDefaults, ...invalid] : ['set budget.per_day $1.25', 'unset budget.per_day', 'set run.claude.mode full', 'set run.codex.tier.best large', 'set run.claude.effort bad'];
  process.env.LANG = 'tr_TR.UTF-8';
  let n = 0;
  for (const form of [...cases, 'unset budget.per_day', 'unset budget.per_day']) {
    const project = n === cases.length;
    const suffix = project ? '/project/sub' : '';
    const error = invalid.includes(form);
    const env = { FORCE_COLOR: error && !built ? '0' : String(n % 2), LANG: 'en_US.UTF-8' };
    const before = error && snapshot(home);
    const [expected, actual] = await Promise.all([run(ts, reference, form, env, reference + suffix), run([bin], home, form, env, home + suffix)]);
    assert.equal(expected[0], error ? 1 : 0, form + ' ' + expected[2]);
    if (n >= cases.length) assert.ok(expected[1].includes(project ? 'Unset budget.per_day' : 'No value set for budget.per_day'));
    assert.deepEqual(actual, expected, form);
    if (error) assert.deepEqual(snapshot(home), before, form);
    assert.deepEqual(snapshot(home), snapshot(reference), form);
    n++;
  }
  delete process.env.LANG;
  console.log(`Defaults: ${n}/${n} native, outputs, modes, files and commits match`);
}

const before = previous ? ['node', '--no-warnings=ExperimentalWarning', path.join(previous, 'index.js')] : ts;
const self = machineId();
const devices = ['birch', 'cedar', self];
const deviceValues = {
  'agents.max-concurrent': ['4', '0'], 'daemon.enabled': ['off', 'maybe'], 'tmux.enabled': ['on', 'yes'],
  'browser.remote-control': ['true', 'On'], 'browser.task-idle-minutes': ['0', '1.5'], notes: ['rack two'],
  description: ['gpu box — cuda 12.4', 'x'.repeat(81)], 'ssh.auth': ['key', 'token'], platform: ['linux', 'beos'],
  role: ['worker', 'boss'], 'auto-launch.enabled': ['off', '1'], 'auto-launch.preferred': ['on', ''],
  formFactor: ['laptop', 'tablet'], 'browser.viewer': ['os'], 'menubar.enabled': ['false', 'no'],
};
const propertyValues = {
  role: ['desktop', 'boss'], 'max-agents': ['6', 'six'], daemon: ['on', 'maybe'], tmux: ['off'], 'browser.remote-control': ['on'],
  'browser.task-idle-minutes': ['15', '1.5'], notes: ['from config'], 'browser.profile': ['work'], 'browser.viewer': ['os'],
  formFactor: ['server', 'tablet'],
};

function deviceCases() {
  const { CONFIG_KEYS } = deviceSpecs;
  const keys = CONFIG_KEYS.filter(spec => spec.scope === 'device').map(spec => spec.name);
  assert.equal(keys.length, 20);
  const valid = [];
  const invalid = [];
  for (const key of keys) {
    const [value, bad] = deviceValues[key] ?? ['demo'];
    for (const target of [[self], ['birch'], ['--fleet']]) {
      const args = target[0] === '--fleet' ? ['devices', 'config', '--fleet', key] : ['devices', 'config', target[0], key];
      const local = target[0] !== 'birch' || deviceSpecs.configKeySpec(key).visibility !== 'machine';
      (local ? valid : invalid).push([...args, ...value.split(' ')], [...args, '--unset']);
      if (bad !== undefined) invalid.push([...args, bad]);
    }
  }
  for (const [property, [value, bad]] of Object.entries(propertyValues)) {
    for (const name of devices) {
      const key = `devices.${name}.${property}`;
      const local = name === self || ['role', 'max-agents', 'notes', 'formFactor'].includes(property);
      (local ? valid : invalid).push(['config', 'set', key, value], ['config', 'unset', key]);
      if (bad !== undefined) invalid.push(['config', 'set', key, bad]);
    }
  }
  valid.push(['config', 'set', 'devices.ghost.role', 'worker'], ['config', 'unset', 'devices.ghost.role'],
    ['config', 'unset', 'devices.ghost.role'], ['devices', 'config', self, 'role', 'personal', '--json'],
    ['devices', 'config', '--json', 'birch', 'notes', 'second', 'note'], ['devices', 'config', 'birch', 'role', 'x', '--unset'],
    ['devices', 'config', '--fleet', 'notes', 'fleet', '--json'], ['devices', 'config', 'cedar', 'role', '--unset', '--json']);
  for (const key of ['browser.profile', 'browser.viewer', 'menubar.enabled']) {
    valid.push(['config', 'set', key, key === 'menubar.enabled' ? 'off' : 'work'], ['config', 'unset', key], ['config', 'unset', key]);
  }
  invalid.push(['devices', 'config', 'ghost', 'role', 'worker'], ['devices', 'config', 'ghost', 'notes', '--unset'],
    ['config', 'set', 'menubar.enabled', 'sometimes'], ['config', 'set', 'browser.profile', ' ']);
  const declined = [['devices', 'config', 'birch', 'lead.model', 'x'], ['devices', 'config', '--fleet', 'lead.model', 'x'],
    ['devices', 'config', 'birch', 'nosuch', 'x'], ['devices', 'config', 'a/b', 'role', 'worker'],
    ['devices', 'config', 'birch', 'role', '--quiet', 'worker'], ['devices', 'config', 'birch', 'role'],
    ['devices', 'config', 'birch', '--unset'], ['devices', 'config', '', 'role', 'worker'], ['devices', 'config', 'birch', '', 'x'],
    ['devices', 'config', 'birch', 'role', '--', 'worker'], ['config', 'set', 'devices.birch.computer.host', 'vnc://x'],
    ['config', 'set', 'devices.a/b.role', 'worker'], ['config', 'set', 'daemon.enabled', 'off']];
  return { valid, invalid, declined };
}

function seedDevices(dir) {
  const root = dir + '/.agents/';
  const at = '2026-01-02T03:04:05.000Z';
  const registry = Object.fromEntries(devices.map(name => [name, {
    name, platform: 'linux', shell: 'bash', user: 'fixture', address: { kind: 'tailscale', host: name },
    auth: { kind: 'key' }, createdAt: at, updatedAt: at,
  }]));
  fs.writeFileSync(root + '.history/devices/registry.json', JSON.stringify(registry, null, 2) + '\n');
  fs.writeFileSync(root + `devices/${self}/agents.yaml`, 'config:\n  role: worker\n  description: this box\n');
  fs.mkdirSync(root + 'devices/birch');
  fs.writeFileSync(root + 'devices/birch/agents.yaml', '# Device: birch\nconfig:\n  description: "rack — café"\n  maxAgents: 3\n', { mode: 0o640 });
  fs.appendFileSync(file(dir), 'fleet:\n  defaults:\n    config:\n      notes:\n        - shared note\n      autoLaunchPreferred: false\n');
  git(dir, 'commit', '-qam', 'fleet');
}

function deviceTree(dir) {
  const root = dir + '/.agents/devices';
  return fs.readdirSync(root, { recursive: true, withFileTypes: true }).map(entry => {
    const name = path.join(entry.parentPath, entry.name);
    const mode = fs.statSync(name).mode & 0o777;
    return [path.relative(root, name), mode, entry.isFile() ? fs.readFileSync(name, 'utf8') : ''];
  }).sort((a, b) => a[0].localeCompare(b[0]));
}

const deviceState = dir => [fs.statSync(file(dir)).mode & 0o777, fs.readFileSync(file(dir), 'utf8'),
  fs.readFileSync(dir + '/.agents/.history/devices/registry.json', 'utf8'), git(dir, 'log', '--format=%s %T %an %ae'), deviceTree(dir)];

const current = path.join(base, 'current');
let seeded = false;
function prepareDevices() {
  if (seeded) return;
  seeded = true;
  for (const dir of deviceMatrix ? [home, reference, current] : [home, reference]) {
    if (dir === current) { fs.mkdirSync(current); seed(current); }
    seedDevices(dir);
  }
}

async function compareDevices() {
  prepareDevices();
  const { valid, invalid, declined } = deviceCases();
  const quick = [`devices config ${self} role --unset`, 'devices config birch tmux.enabled on', 'devices config --json birch notes second note'];
  const forms = deviceMatrix ? [...valid, ...invalid] : quick.map(text => [...valid, ...invalid].find(f => f.join(' ') === text));
  assert.ok(forms.every(Boolean));
  for (const form of declined) await decline(form);
  let n = 0;
  let handed = 0;
  for (const form of forms) {
    const error = invalid.includes(form);
    const env = { FORCE_COLOR: error && before === ts && !built ? '0' : String(n++ % 2) };
    const fleet = form.includes('--fleet');
    const words = form.filter(arg => !arg.startsWith('-'));
    const [key, value] = words.slice(form[0] === 'config' || fleet ? 2 : 3);
    const target = form[0] === 'config' ? undefined : fleet ? null : words[2];
    const creates = createsDeviceDoc(key, target, form.includes('--unset') ? undefined : value);
    const rest = deviceMatrix ? [run(ts, current, form, env)] : [];
    const [expected, first, refactored] = await Promise.all([run(before, reference, form, env), native(form, env), ...rest]);
    assert.equal(first[0] === 3 && !first[1] && !first[2], creates, 'handover ' + form.join(' '));
    const actual = creates ? await run(ts, home, form, env) : first;
    handed += creates;
    assert.equal(expected[0], error ? 1 : 0, form.join(' ') + ' ' + expected[2]);
    assert.deepEqual(actual, expected, form.join(' '));
    assert.deepEqual(deviceState(home), deviceState(reference), form.join(' '));
    if (refactored) {
      assert.deepEqual(refactored, expected, 'TypeScript ' + form.join(' '));
      assert.deepEqual(deviceState(current), deviceState(reference), 'TypeScript ' + form.join(' '));
    }
  }
  const legacy = [['devices', 'config', 'birch', 'role', 'worker'], ...deviceMatrix ? [['config', 'set', 'lead.model', 'legacy'],
    ['config', 'set', 'devices.birch.max-agents', '5'], ['devices', 'config', '--fleet', 'notes', 'legacy'], ['config', 'unset', 'budget.per_day']] : []];
  const pending = dir => dir + '/.agents/.history/devices/auto-launch.json';
  for (const form of legacy) {
    for (const dir of [home, reference]) fs.writeFileSync(pending(dir), '{"devices":{"cedar":{"enabled":false}}}\n');
    const [expected, first] = await Promise.all([run(before, reference, form), native(form)]);
    assert.deepEqual(first, [3, '', ''], 'migration ' + form.join(' '));
    assert.deepEqual(await run(ts, home, form), expected, 'migration ' + form.join(' '));
    assert.equal(expected[0], 0, expected[2]);
    assert.equal(fs.existsSync(pending(reference)), fs.existsSync(pending(home)), form.join(' '));
    assert.deepEqual(deviceState(home), deviceState(reference), 'migration ' + form.join(' '));
  }
  for (const dir of [home, reference]) fs.rmSync(pending(dir), { force: true });
  console.log(`Devices: ${forms.length - handed}/${forms.length} forms native (${handed} would create a device file and went to TypeScript),`,
    `${legacy.length} with a pending migration went to TypeScript,`,
    `${declined.length} more handed over before writing; outputs, modes, device files and commits match${deviceMatrix ? ', TypeScript unchanged' : ''}`);
}

function seedProjects(dir) {
  const root = dir + '/.agents/projects/';
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(dir + '/src/infra', { recursive: true });
  fs.mkdirSync(dir + '/work/x', { recursive: true });
  fs.mkdirSync(dir + '/work/infra2', { recursive: true });
  fs.writeFileSync(root + 'rush.yaml', 'name: rush\nroot: ~/src/rush\nrepo: org/rush\ndescription: "Main app — café"\n' +
    'repos:\n  - slug: org/rush-infra\n    path: ~/src/rush-infra\n  - slug: org/docs\n    subpath: docs\ngoals:\n  - objective: ship\n', { mode: 0o640 });
  fs.writeFileSync(root + 'atlas.yaml', 'name: atlas\nlinear:\n  projectId: abc\n', { mode: 0o600 });
  fs.writeFileSync(root + 'notes.yaml', 'name: notes\nroot: ~/notes\n', { mode: 0o644 });
}

const projectState = dir => [fs.statSync(file(dir)).mode & 0o777, fs.readFileSync(file(dir), 'utf8'),
  git(dir, 'log', '--format=%s %T %an %ae'), fs.readdirSync(dir + '/.agents/projects').sort().map(name => {
  const file = dir + '/.agents/projects/' + name;
  return [name, fs.statSync(file).mode & 0o777, fs.readFileSync(file, 'utf8')];
})];

function projectCases() {
  const p = (...args) => ['projects', ...args];
  const valid = [p('edit', 'rush', '--repo', 'org/rush2'), p('edit', 'rush', '--description', 'One line — naïve'),
    p('edit', 'rush', '--goal', 'ship:weekly', 'docs'), p('edit', 'rush', '--root', '~/src/rush', '--path', '/apps/web'),
    p('edit', 'notes', '--root=src/rel'), p('edit', 'rush', '--rm-dir', '~/src/rush-infra'),
    p('edit', 'rush', '--add-dir', 'src/infra', '--slug', 'org/infra'), p('edit', 'rush', '--add-dir', '../infra2', '--slug', 'org/i'),
    p('remove', 'notes'), p('rm', 'atlas', '--json')];
  const invalid = [p('edit', 'atlas', '--path', 'x'), p('edit', 'nosuch', '--repo', 'a/b'), p('edit', 'rush', '--rm-dir', '~/nothere'),
    p('edit', 'rush', '--add-dir', '~/src/infra', '--slug', 'org/infra'), p('edit', 'rush', '--slug', 'org/x'),
    p('remove', 'nosuch'), p('remove', 'nosuch', '--json'),
    p('remove', 'Bad Name'), p('rm', 'Bad Name', '--json')];
  const declined = [p('edit', 'rush'), p('edit', 'rush', '--json'), p('edit', 'rush', '--add-dir', 'src/infra'),
    p('edit', 'rush', '--add-dir', '~/missing', '--slug', 'a/b'),
    p('edit', 'rush', '--repo', 'a', '--bogus'), p('edit', 'rush', 'extra', '--repo', 'a'), p('edit', 'rush', '--repo'),
    p('remove', '--help'), p('edit', '-h')];
  return { valid, invalid, declined };
}

let projectsSeeded = false;
function prepareProjects() {
  if (!projectsSeeded) for (const dir of [home, reference]) seedProjects(dir);
  projectsSeeded = true;
}

async function compareProjects() {
  prepareProjects();
  const { valid, invalid, declined } = projectCases();
  const quick = ['edit rush --add-dir ../infra2 --slug org/i', 'rm atlas --json', 'edit atlas --path x'];
  const forms = projectMatrix ? [...valid, ...invalid] : quick.map(text => [...valid, ...invalid].find(f => f.slice(1).join(' ') === text));
  assert.ok(forms.every(Boolean));
  for (const form of projectMatrix ? declined : declined.slice(0, 1)) await decline(form);
  let n = 0;
  for (const form of forms) {
    const error = invalid.includes(form);
    const env = { FORCE_COLOR: error && !built ? '0' : String(n++ % 2) };
    const same = (result, dir) => result.map(part => typeof part === 'string' ? part.replaceAll(dir, '<home>') : part);
    const below = form.includes('../infra2') ? '/work/x' : '';
    const [expected, actual] = await Promise.all([run(ts, reference, form, env, reference + below), run([bin], home, form, env, home + below)]);
    assert.equal(expected[0], error ? 1 : 0, form.join(' ') + ' ' + expected[2]);
    assert.deepEqual(same(actual, home), same(expected, reference), form.join(' '));
    assert.deepEqual(projectState(home), projectState(reference), form.join(' '));
  }
  const pending = dir => dir + '/.agents/.history/devices/auto-launch.json';
  for (const dir of [home, reference]) fs.writeFileSync(pending(dir), '{"devices":{"cedar":{"enabled":false}}}\n');
  const migrating = ['projects', 'edit', 'rush', '--repo', 'org/migrated'];
  const before = projectState(home);
  assert.deepEqual(await native(migrating), [3, '', '']);
  assert.deepEqual(projectState(home), before);
  if (projectMatrix) {
    assert.deepEqual(await run(ts, home, migrating), await run(ts, reference, migrating));
    assert.deepEqual(projectState(home), projectState(reference));
  }
  for (const dir of [home, reference]) fs.rmSync(pending(dir), { force: true });
  console.log(`Projects: ${forms.length} forms native (${forms.filter(f => valid.includes(f)).length} valid), one with a pending migration`,
    `and ${projectMatrix ? declined.length : 1} other forms went to TypeScript; outputs, modes and project files match`);
}

async function concurrentDevices() {
  const notes = () => yaml.parse(fs.readFileSync(home + '/.agents/devices/birch/agents.yaml', 'utf8')).config.notes;
  fs.mkdirSync(home + '/.agents/devices/cedar', { recursive: true });
  fs.writeFileSync(home + '/.agents/devices/cedar/agents.yaml', 'config:\n  role: worker\n');
  const results = await Promise.all([native(['devices', 'config', 'birch', 'notes', 'alpha']),
    run(ts, home, ['devices', 'config', 'birch', 'notes', 'beta']), native(['devices', 'config', 'birch', 'notes', 'gamma']),
    native(['config', 'set', 'devices.cedar.formFactor', 'server']), run(ts, home, ['devices', 'config', '--fleet', 'platform', 'linux']),
    native(['devices', 'config', '--fleet', 'ssh.user', 'ops'])]);
  for (const result of results) assert.equal(result[0], 0, result[2]);
  for (const note of ['alpha', 'beta', 'gamma']) assert.ok(notes().includes(note), note);
  assert.match(fs.readFileSync(home + '/.agents/devices/cedar/agents.yaml', 'utf8'), /formFactor: server/);
  const fleet = yaml.parse(fs.readFileSync(file(home), 'utf8')).fleet.defaults.config;
  assert.equal(fleet.platform, 'linux');
  assert.equal(fleet.sshUser, 'ops');
  assert.equal(git(home, 'show', 'HEAD:agents.yaml'), fs.readFileSync(file(home), 'utf8'));
  console.log('Concurrent device writers: one device and two devices, every write kept');
}

async function compareKeys() {
  const { valid, invalid } = keyCases(full ? extended : ['menubar.menu.workingRowsShown', 'menubar.menu.pinnedProjects']);
  const bad = full ? invalid : invalid.slice(0, 2);
  let count = 0;
  for (const form of [...valid, ...bad]) {
    const code = bad.includes(form) ? 1 : 0;
    const env = { FORCE_COLOR: code && !built ? '0' : String(count++ % 2) };
    const before = code ? snapshot(home) : undefined;
    const [expected, actual] = await Promise.all([run(ts, reference, form, env), native(form, env)]);
    if (before) assert.deepEqual(snapshot(home), before, form);
    assert.equal(expected[0], code, form + ' ' + expected[2]);
    assert.deepEqual(actual, expected, form);
    assert.deepEqual(snapshot(home), snapshot(reference), form);
  }
  console.log(`Central settings: ${valid.length}/${valid.length} native, ${bad.length} errors match including output, modes, files and commits`);
}

async function lostReply(socket, timeout) {
  const upstream = socket + '.real';
  fs.renameSync(socket, upstream);
  let writes = 0;
  let calls = 0;
  let dropped = 'unset';
  const relay = net.createServer(client => {
    calls++;
    const peer = net.createConnection(upstream);
    client.pipe(peer);
    let line = '';
    peer.on('data', chunk => { line += chunk; });
    peer.on('end', () => {
      if (JSON.parse(line).result?.result?.status !== dropped) return client.end(line);
      writes++;
      if (!timeout) client.end();
    });
  });
  await new Promise((resolve, reject) => relay.once('error', reject).listen(socket, resolve));
  try {
    for (const form of ['set unsupported.setting value', 'set lead.account demo', 'set daemon.enabled on',
      ['devices', 'config', self, 'interactive.host', 'birch'], ['devices', 'config', 'birch', 'nosuch', 'x']]) {
      assert.deepEqual(await native(form), [3, '', ''], form);
      assert.equal(calls, 0, form);
    }
    const start = Date.now();
    const [code, stdout, stderr] = await native('unset lead.model');
    assert.equal(code, 1);
    assert.equal(stdout, '');
    assert.match(stderr, /outcome unknown/);
    assert.equal(writes, 1);
    assert.equal(calls, 1);
    assert.doesNotMatch(fs.readFileSync(file(home), 'utf8'), /leadModel:/);
    if (timeout) assert.ok(Date.now() - start >= 20000);
    console.log(timeout ? 'Timeout' : 'Dropped reply', 'after one committed unset, no retry');
    if (timeout) return;
    dropped = 'device';
    const commits = git(home, 'rev-list', '--count', 'HEAD');
    const lost = await native(['devices', 'config', '--fleet', 'role', 'worker']);
    assert.deepEqual([lost[0], lost[1], writes, calls], [1, '', 2, 2]);
    assert.match(lost[2], /outcome unknown/);
    assert.equal(yaml.parse(fs.readFileSync(file(home), 'utf8')).fleet.defaults.config.role, 'worker');
    assert.equal(Number(git(home, 'rev-list', '--count', 'HEAD')), Number(commits) + 1);
    console.log('Dropped device reply after one committed fleet write, no retry');
    dropped = 'project';
    fs.mkdirSync(home + '/.agents/projects', { recursive: true });
    fs.writeFileSync(home + '/.agents/projects/lost.yaml', 'name: lost\n');
    const gone = await native(['projects', 'remove', 'lost']);
    assert.deepEqual([gone[0], gone[1], writes, calls], [1, '', 3, 3]);
    assert.match(gone[2], /outcome unknown/);
    assert.ok(!fs.existsSync(home + '/.agents/projects/lost.yaml'));
    console.log('Dropped project reply after one removal, no retry');
  } finally {
    await new Promise(resolve => relay.close(resolve));
    fs.renameSync(upstream, socket);
  }
}

async function until(check) {
  for (let i = 0; i < 150; i++) {
    const result = check();
    if (result) return result;
    await delay(20);
  }
  assert.fail('condition did not become true');
}

async function failures(service) {
  const target = file(home);
  const root = path.dirname(target);
  const lock = target + '.lock';
  const hook = root + '/.git/hooks/prepare-commit-msg';
  const marker = root + '/hook';
  fs.writeFileSync(hook, '#!/bin/sh\ntrap "" TERM\necho "$$ $PPID" > hook\nexec sleep 45\n', { mode: 0o700 });
  const running = native(sets[0]);
  await until(() => fs.existsSync(marker) && fs.readFileSync(marker, 'utf8').trim());
  const pids = fs.readFileSync(marker, 'utf8').trim().split(' ').map(Number);
  const clients = Array.from({ length: 4 }, () => spawn(bin, ['config', 'set', 'lead.model', 'abandoned'], {
    cwd: home, env: { HOME: home, PATH: process.env.PATH }, stdio: 'ignore',
  }));
  await delay(400);
  const busy = await native(sets[1]);
  for (const client of clients) client.kill('SIGKILL');
  assert.equal(busy[0], 1);
  assert.match(busy[2], /queue busy/);
  assert.match((await running)[2], /outcome unknown/);
  fs.unlinkSync(hook);
  await delay(650);
  for (const pid of pids) {
    const status = execFileSync('ps', ['-eo', 'pid=,stat='], { encoding: 'utf8' }).split('\n').find(line => Number(line.trim().split(/\s+/)[0]) === pid);
    if (status) assert.match(status, / Z/);
  }
  assert.ok(!fs.existsSync(root + '/.git/index.lock'));
  const complete = snapshot(home)[0];
  assert.match(complete, /leadModel: light/);
  assert.doesNotMatch(complete, /autoPool|abandoned/);
  assert.equal((await native(sets[1]))[0], 0);
  assert.equal(git(home, 'show', 'HEAD:agents.yaml'), snapshot(home)[0]);
  console.log('Hung hook and Git stopped, full queue refused, disconnected writes dropped, next commit succeeded');

  const old = snapshot(home)[0];
  const worker = native(sets[2]);
  const pid = await until(() => {
    const line = execFileSync('ps', ['-eo', 'pid=,ppid=,args='], { encoding: 'utf8' }).split('\n')
      .find(s => Number(s.trim().split(/\s+/)[1]) === process.pid && s.includes('/config-worker.js'));
    return line && Number(line.trim().split(/\s+/)[0]);
  });
  const deadline = Date.now() + 2000;
  while (!fs.existsSync(lock) && Date.now() < deadline) {}
  assert.ok(fs.existsSync(lock));
  process.kill(pid, 'SIGKILL');
  assert.match((await worker)[2], /outcome unknown/);
  assert.equal(snapshot(home)[0], old);
  assert.ok(fs.existsSync(lock));
  const start = Date.now();
  assert.equal((await native(sets[2]))[0], 0);
  assert.ok(Date.now() - start < 6500);
  assert.ok(!fs.existsSync(lock));
  console.log('Killed locked child left original bytes, stale lock recovered in', Date.now() - start, 'ms');

  await service.stop();
  const script = home + '/service.mjs';
  const url = new URL('../cli/dist/lib/daemon/feed-stream-service.js', import.meta.url);
  fs.writeFileSync(script, `import { FeedStreamService } from ${JSON.stringify(url.href)}; await new FeedStreamService().start({log() {}}); process.send('ready');`);
  const daemon = spawn(process.execPath, [script], { cwd: home, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const release = createRequire(new URL('../cli/package.json', import.meta.url))('proper-lockfile').lockSync(target);
  let first, queued;
  try {
    await new Promise(resolve => daemon.once('message', resolve));
    first = native('set lead.model detached');
    await delay(500);
    queued = native('set lead.model queued');
    await delay(250);
  } finally {
    daemon.kill('SIGKILL');
    release();
  }
  for (const result of await Promise.all([first, queued])) assert.match(result[2], /outcome unknown/);
  await until(() => fs.readFileSync(target, 'utf8').includes('leadModel: detached'));
  await delay(300);
  assert.doesNotMatch(snapshot(home)[0], /queued/);
  await service.start({ log: () => {} });
  console.log('Killed service process lost queued work, running write finished');

  fs.writeFileSync(target, 'config: [');
  assert.equal((await native(sets[0]))[0], 1);
  assert.equal(fs.readFileSync(target, 'utf8'), 'config: [');
  fs.renameSync(target, target + '.link');
  fs.writeFileSync(target + '.link', initial);
  fs.symlinkSync(target + '.link', target);
  assert.equal((await native(sets[0]))[0], 0);
  assert.equal(fs.lstatSync(target).isSymbolicLink(), false);
  assert.equal(fs.readFileSync(target + '.link', 'utf8'), initial);
  const doc = metadata(home)[1];
  const original = 'config: {role: worker}\n';
  fs.writeFileSync(doc, original);
  const before = fs.readFileSync(target, 'utf8');
  fs.chmodSync(path.dirname(doc), 0o500);
  try {
    const result = await native(sets[1]);
    assert.equal(result[0], 1);
    assert.match(result[2], /EACCES|EPERM/);
    assert.equal(fs.readFileSync(doc, 'utf8'), original);
    assert.equal(fs.readFileSync(target, 'utf8'), before);
  } finally { fs.chmodSync(path.dirname(doc), 0o700); }
  console.log('Malformed file, symlink replacement and read-only device directory passed');
}

async function check() {
  process.umask(process.argv.includes('--private') ? 0o077 : 0o022);
  seed(reference);
  if (!binary) {
    const source = fs.readFileSync(new URL('./config_write.blood', import.meta.url), 'utf8');
    const keys = source.split('let keys = [')[1].split(']')[0];
    assert.deepEqual(Array.from(keys.matchAll(/"([^"]+)"/g), m => m[1]).sort(), [...writableKeys].sort());
    assert.equal(extended.length, 64);
    const devices = source.split('let devices: Vec<str> = [')[1].split(']')[0];
    assert.deepEqual(Array.from(devices.matchAll(/"([^"]+)"/g), m => m[1]).sort(),
      deviceSpecs.CONFIG_KEYS.filter(spec => spec.scope === 'device').map(spec => spec.name).sort());
    for (const key of [...writableKeys, 'lead.account']) {
      const spec = configKeySpec(key);
      assert.equal(spec.scope === 'user' || spec.visibility === 'machine', true, key);
    }
    assert.ok(canWriteSetting('lead.account', true) && !canWriteSetting('lead.account', false));
    for (const [form, line] of [[sets[0], 'Set: lead.model = "light"'], [sets[3], 'Set: summarizer.enabled = false'],
      ['set menubar.menu.workingRowsShown 3', 'Set: menubar.menu.workingRowsShown = 3'],
      ['set menubar.menu.pinnedProjects café,alpha', 'Set: menubar.menu.pinnedProjects = ["café","alpha"]'],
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
  await decline(sets[0]);
  await old.start();
  try { await decline(sets[0]); } finally { await old.stop(); }
  if (previous) {
    const { FeedStreamService: Previous } = await import(path.join(previous, 'lib/daemon/feed-stream-service.js'));
    const prior = new Previous();
    await prior.start({ log: () => {} });
    try {
      const key = defaults ? 'budget.per_day' : 'lead.account';
      const request = deviceMatrix ? { home, action: 'device-set', key: 'role', value: 'worker', target: 'birch', json: false, color: false }
        : projectMatrix ? { home, action: 'project', argv: ['remove', 'rush'], cwd: home, color: false }
        : { home, action: 'unset', key, typed: true, cwd: home };
      assert.deepEqual(await callDaemon('config.write', request), { refused: true });
      if (deviceMatrix) prepareDevices();
      if (projectMatrix) prepareProjects();
      const valid = defaults ? validDefaults : deviceMatrix ? deviceCases().valid : projectMatrix ? projectCases().valid : keyCases(extended).valid;
      for (const form of valid) await decline(form);
      const state = deviceMatrix ? deviceState : projectMatrix ? projectState : snapshot;
      assert.deepEqual(state(home), state(reference));
      console.log(`Previous daemon: 0/${valid.length} native, no writes`);
    } finally { await prior.stop(); }
    if (process.argv.includes('--previous-only')) return;
  }
  const service = new FeedStreamService();
  await service.start({ log: () => {} });
  try {
    const socket = feedHubSocketPath();
    assert.equal(fs.statSync(path.dirname(socket)).mode & 0o777, 0o700);
    assert.equal(fs.statSync(socket).mode & 0o777, 0o600);
    for (const form of ['set daemon.enabled on', 'set lead.model --help', 'set lead.model', 'unset lead.model --json']) await decline(form);
    for (const env of [{ GIT_DIR: '.' }, { AGENTS_DEVICES_DIR: '.' }, { EMAIL: 'fixture' }]) await decline(sets[0], env);
    assert.deepEqual(await callDaemon('config.write', { home, action: 'set', key: 'menubar.menu.workingRowsShown', value: '3' }), { refused: true });
    const params = { action: 'unset', key: 'lead.model', home: reference };
    assert.deepEqual(await callDaemon('config.write', params), { refused: true });
    assert.deepEqual(await callDaemon('config.write', { ...params, home, key: 'daemon.enabled' }), { refused: true });
    assert.deepEqual(snapshot(home), snapshot(reference));
    assert.deepEqual(await callDaemon('config.write', { home, action: 'set', key: 'budget.per_day', value: '1', typed: true }), { refused: true });
    for (const form of ['set run.unknown.mode full', 'unset budget.spend', 'unset run.claude.unknown']) await decline(form);
    if (defaults && previous) {
      fs.copyFileSync(path.join(previous, 'bin/agents'), bin);
      for (const form of validDefaults) await decline(form);
      assert.deepEqual(snapshot(home), snapshot(reference));
      fs.copyFileSync(binary, bin);
      console.log(`Previous binary: 0/${validDefaults.length} native, no writes`);
    }
    if (defaults) return await compareDefaults();
    if (deviceMatrix && previous) {
      prepareDevices();
      fs.copyFileSync(path.join(previous, 'bin/agents'), bin);
      const { valid } = deviceCases();
      for (const form of valid) await decline(form);
      assert.deepEqual(deviceState(home), deviceState(reference));
      fs.copyFileSync(binary, bin);
      console.log(`Previous binary: 0/${valid.length} device forms native, no writes`);
    }
    if (projectMatrix && previous) {
      prepareProjects();
      fs.copyFileSync(path.join(previous, 'bin/agents'), bin);
      const { valid } = projectCases();
      for (const form of valid) await decline(form);
      assert.deepEqual(projectState(home), projectState(reference));
      fs.copyFileSync(binary, bin);
      console.log(`Previous binary: 0/${valid.length} project forms native, no writes`);
    }
    if (projectMatrix) {
      await compareProjects();
      return await lostReply(socket, false);
    }
    if (deviceMatrix) {
      await compareDevices();
      await concurrentDevices();
      return await lostReply(socket, false);
    }
    if (process.argv.includes('--before')) {
      for (const form of forms) await decline(form);
      console.log('Git home: 0/8 native');
      return;
    }
    if (process.argv.includes('--failures')) return await failures(service);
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
    await compareKeys();
    await compareDefaults();
    await compareDevices();
    await compareProjects();
    const results = await Promise.all(sets.map((form, i) => i < 2 ? native(form) : run(ts, home, form)));
    for (const result of results) assert.equal(result[0], 0, result[2]);
    const written = snapshot(home)[0];
    for (const text of ['leadModel: light', 'autoPool: workers', 'summarizerModel: mini', 'summarizerEnabled: false']) assert.ok(written.includes(text), text);
    console.log('Concurrent writers: all four settings kept');
    const same = await Promise.all([native('set lead.model amber'), run(ts, home, 'set lead.model cobalt')]);
    for (const result of same) assert.equal(result[0], 0, result[2]);
    const final = snapshot(home)[0];
    assert.match(final, /leadModel: (amber|cobalt)\n/);
    for (const key of ['autoPool: workers', 'summarizerModel: mini', 'summarizerEnabled: false']) assert.ok(final.includes(key));
    await lostReply(socket, false);
    if (process.argv.includes('--timeout')) {
      assert.equal((await native(sets[0]))[0], 0);
      await lostReply(socket, true);
    }
    for (const [dir, cmd] of [[reference, ts], [home, [bin]]]) {
      fs.unlinkSync(file(dir));
      assert.equal((await run(cmd, dir, sets[0]))[0], 0);
      const mask = dir === home ? process.umask() : process.umask() === 0o022 ? 0o077 : 0o022;
      assert.equal(fs.statSync(file(dir)).mode & 0o777, 0o666 & ~mask);
    }
  } finally { await service.stop(); }
}

try { await check(); } finally {
  process.chdir('/');
  fs.rmSync(base, { recursive: true, force: true });
}
