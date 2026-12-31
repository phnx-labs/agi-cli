import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';

const METHODS = path.join(path.dirname(fileURLToPath(import.meta.url)), 'config-methods.ts');

let home: string | undefined;

afterEach(() => {
  if (home) fs.rmSync(home, { recursive: true, force: true });
  home = undefined;
});

function seed(): string {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'config-methods-'));
  fs.mkdirSync(path.join(home, '.agents'), { recursive: true });
  fs.writeFileSync(path.join(home, '.agents', 'agents.yaml'), 'budget:\n  per_day: 5\n');
  return home;
}

function snapshot(dir: string): Record<string, string> {
  const root = path.join(dir, '.agents');
  const out: Record<string, string> = {};
  for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
    const file = path.join(entry.parentPath, entry.name);
    const rel = path.relative(root, file);
    if (entry.isFile() && !rel.startsWith(`.cache${path.sep}`)) out[rel] = fs.readFileSync(file, 'utf-8');
  }
  return out;
}

function call(params: Record<string, unknown>): unknown {
  const script = `
    const { configMethods } = await import(${JSON.stringify(METHODS)});
    const params = JSON.parse(process.argv[1]);
    const reply = await configMethods()['config.write'](params, () => true);
    console.log(JSON.stringify(reply));
  `;
  const r = spawnSync('bun', ['-e', script, JSON.stringify(params)], {
    cwd: home,
    env: { HOME: home, PATH: process.env.PATH },
    encoding: 'utf-8',
  });
  expect(r.status, r.stderr).toBe(0);
  return JSON.parse(r.stdout.trim().split('\n').pop()!);
}

describe('config.write refuses a budget or run write it cannot check', () => {
  it('writes a typed budget cap with an absolute cwd', () => {
    const h = seed();
    const reply = call({ home: h, action: 'set', key: 'budget.per_day', value: '7', typed: true, cwd: h }) as { result: { status: string } };
    expect(reply.result.status).toBe('set');
    expect(fs.readFileSync(path.join(h, '.agents', 'agents.yaml'), 'utf-8')).toContain('per_day: 7');
  });

  it.each([
    ['an untyped caller', (h: string) => ({ cwd: h })],
    ['a relative cwd', () => ({ typed: true, cwd: 'proj' })],
    ['a cwd containing NUL', (h: string) => ({ typed: true, cwd: `${h}\0x` })],
    ['a run key for an agent that does not exist', (h: string) => ({ typed: true, cwd: h, key: 'run.nonesuch.model' })],
  ])('refuses %s and changes no file', (_name, extra) => {
    const h = seed();
    const before = snapshot(h);
    expect(call({ home: h, action: 'set', key: 'budget.per_day', value: '7', ...extra(h) })).toEqual({ refused: true });
    expect(snapshot(h)).toEqual(before);
  });
});

function seedDevices(): string {
  const h = seed();
  const at = '2026-01-02T03:04:05.000Z';
  const registry = Object.fromEntries(['birch', 'cedar'].map(name => [name, { name, platform: 'linux', createdAt: at, updatedAt: at }]));
  fs.mkdirSync(path.join(h, '.agents', '.history', 'devices'), { recursive: true });
  fs.writeFileSync(path.join(h, '.agents', '.history', 'devices', 'registry.json'), JSON.stringify(registry));
  fs.mkdirSync(path.join(h, '.agents', 'devices', 'birch'), { recursive: true });
  fs.writeFileSync(path.join(h, '.agents', 'devices', 'birch', 'agents.yaml'), 'config:\n  maxAgents: 3\n');
  return h;
}

function callEach(list: Array<Record<string, unknown>>, env: Record<string, string> = {}): unknown[] {
  const script = `
    const { configMethods } = await import(${JSON.stringify(METHODS)});
    const out = [];
    for (const params of JSON.parse(process.argv[1])) out.push(await configMethods()['config.write'](params, () => true));
    console.log(JSON.stringify(out));
  `;
  const r = spawnSync('bun', ['-e', script, JSON.stringify(list)], { cwd: home, env: { HOME: home, PATH: process.env.PATH, ...env }, encoding: 'utf-8' });
  expect(r.status, r.stderr).toBe(0);
  return JSON.parse(r.stdout.trim().split('\n').pop()!);
}

describe('config.write refuses a device write it cannot check', () => {
  const device = { action: 'device-set', key: 'role', value: 'worker', target: 'birch', json: false, color: false };

  it('writes a peer through the device form and a device key, and hands over a write that would create a device file', () => {
    const h = seedDevices();
    const doc = path.join(h, '.agents', 'devices', 'birch', 'agents.yaml');
    expect(callEach([
      { home: h, ...device },
      { home: h, action: 'set', key: 'devices.birch.max-agents', value: '4', typed: true },
      { home: h, ...device, target: 'cedar' },
      { home: h, action: 'set', key: 'devices.cedar.role', value: 'worker', typed: true },
      { home: h, action: 'set', key: 'browser.profile', value: 'work', typed: true },
    ])).toEqual([
      { result: { status: 'device', output: `Set role = "worker" on 'birch'.\n\`--device auto\` now picks only from: birch\nSync it to the fleet with \`agents repos push\`.` }, warnings: '' },
      { result: { status: 'set', value: 4 }, warnings: '' },
      { result: { status: 'handover' }, warnings: '' },
      { result: { status: 'handover' }, warnings: '' },
      { result: { status: 'handover' }, warnings: '' },
    ]);
    expect(fs.readFileSync(doc, 'utf-8')).toMatch(/maxAgents: 4\n {2}role: worker\n/);
    expect(fs.readdirSync(path.join(h, '.agents', 'devices'))).toEqual(['birch']);
  });

  it('hands over any write while a device config migration is pending and changes no file', () => {
    const h = seedDevices();
    fs.writeFileSync(path.join(h, '.agents', '.history', 'devices', 'auto-launch.json'), '{"devices":{"cedar":{"enabled":false}}}');
    const before = snapshot(h);
    expect(callEach([
      { home: h, ...device },
      { home: h, action: 'set', key: 'lead.model', value: 'swift', typed: true },
    ])).toEqual([{ result: { status: 'handover' }, warnings: '' }, { result: { status: 'handover' }, warnings: '' }]);
    expect(snapshot(h)).toEqual(before);
  });

  it.each([
    ['with a pending device migration', true],
    ['alone', false],
  ])('hands over while the old meta file is unconverted, %s, and changes no file', (_name, autoLaunch) => {
    const h = seedDevices();
    fs.rmSync(path.join(h, '.agents', 'agents.yaml'));
    fs.mkdirSync(path.join(h, '.agents', '.system'), { recursive: true });
    fs.writeFileSync(path.join(h, '.agents', '.system', 'meta.yaml'), 'versions:\n  claude:\n    default: 2.0.0\n');
    if (autoLaunch) fs.writeFileSync(path.join(h, '.agents', '.history', 'devices', 'auto-launch.json'), '{"devices":{"cedar":{"enabled":false}}}');
    const before = snapshot(h);
    expect(callEach([{ home: h, action: 'set', key: 'lead.model', value: 'swift', typed: true }]))
      .toEqual([{ result: { status: 'handover' }, warnings: '' }]);
    expect(snapshot(h)).toEqual(before);
  });

  it('refuses every unchecked device request and changes no file', () => {
    const h = seedDevices();
    const before = snapshot(h);
    const typed = { home: h, action: 'set', value: 'worker', typed: true };
    const replies = callEach([
      { home: h, ...device, action: 'set' },
      { home: h, ...device, action: 'device-unset' },
      { home: h, ...device, json: 'no' },
      { home: h, ...device, color: 1 },
      { home: h, ...device, target: 5 },
      { home: h, ...device, target: 'a/b' },
      { home: h, ...device, key: 'lead.model' },
      { home: h, ...device, key: 'nosuch' },
      { ...typed, key: 'devices.birch.role', typed: false },
      { ...typed, key: 'devices.a/b.role' },
      { ...typed, key: 'devices.birch.computer.host' },
      { ...typed, key: 'devices.birch.role', value: 4 },
      { ...typed, key: 'devices.birch.role', action: 'unset' },
      { ...typed, key: 'devices.birch.role', value: undefined },
    ]);
    expect(replies).toEqual(replies.map(() => ({ refused: true })));
    expect(snapshot(h)).toEqual(before);
  });
});

describe('config.write runs a project edit or removal it can check', () => {
  function seedProjects(): string {
    const h = seed();
    fs.mkdirSync(path.join(h, '.agents', 'projects'));
    fs.writeFileSync(path.join(h, '.agents', 'projects', 'rush.yaml'), 'name: rush\nroot: ~/src/rush\n', { mode: 0o640 });
    fs.writeFileSync(path.join(h, '.agents', 'projects', 'bad.yaml'), 'name: [');
    return h;
  }
  const project = (h: string, argv: unknown, extra: Record<string, unknown> = {}) => ({ home: h, action: 'project', argv, cwd: h, color: false, ...extra });

  it('edits keeping the file mode and removes, printing what TypeScript prints', () => {
    const h = seedProjects();
    const file = path.join(h, '.agents', 'projects', 'rush.yaml');
    expect(callEach([project(h, ['edit', 'rush', '--repo', 'org/rush']), project(h, ['rm', 'nosuch', '--json'])])).toEqual([
      { result: { status: 'project', output: 'Updated rush\n  repo  org/rush', errors: '', code: 0 }, warnings: '' },
      { result: { status: 'project', output: '{"ok":false,"name":"nosuch","error":"No project named \\"nosuch\\""}', errors: '', code: 1 }, warnings: '' },
    ]);
    expect(fs.readFileSync(file, 'utf-8')).toBe('name: rush\nroot: ~/src/rush\nrepo: org/rush\n');
    expect(fs.statSync(file).mode & 0o777).toBe(0o640);
    fs.mkdirSync(path.join(h, 'work', 'x'), { recursive: true });
    fs.mkdirSync(path.join(h, 'work', 'infra2'));
    expect(callEach([project(h, ['edit', 'rush', '--add-dir', '../infra2', '--slug', 'org/i'], { cwd: path.join(h, 'work', 'x') })])).toEqual([
      { result: { status: 'project', output: 'Updated rush\n  + dir  ~/work/infra2  ·  org/i', errors: '', code: 0 }, warnings: '' },
    ]);
  });

  it('hands over a form TypeScript must run and changes no file', () => {
    const h = seedProjects();
    const before = snapshot(h);
    const replies = callEach([
      project(h, ['edit', 'rush']),
      project(h, ['edit', 'rush', '--json']),
      project(h, ['edit', 'rush', '--json', '--repo', 'a']),
      project(h, ['edit', 'rush', '--add-dir', 'src']),
      project(h, ['edit', 'rush', '--repo', 'a', '--bogus']),
      project(h, ['edit', 'bad', '--repo', 'a']),
      project(h, ['edit', 'rush', '--add-dir', 'missing', '--slug', 'org/m']),
    ]);
    expect(replies).toEqual(replies.map(() => ({ result: { status: 'handover' }, warnings: '' })));
    fs.mkdirSync(path.join(h, '.agents', '.history', 'devices'), { recursive: true });
    fs.writeFileSync(path.join(h, '.agents', '.history', 'devices', 'auto-launch.json'), '{"devices":{"cedar":{"enabled":false}}}');
    expect(callEach([project(h, ['remove', 'rush'])])).toEqual([{ result: { status: 'handover' }, warnings: '' }]);
    fs.rmSync(path.join(h, '.agents', '.history'), { recursive: true });
    expect(snapshot(h)).toEqual(before);
  });

  it('refuses every unchecked project request and changes no file', () => {
    const h = seedProjects();
    const before = snapshot(h);
    const replies = [
      ...callEach([
        project(h, 'remove rush'),
        project(h, ['remove', 5]),
        project(h, ['add', 'rush']),
        project(h, ['remove', 'rush'], { color: 'no' }),
        project(h, ['remove', 'rush'], { cwd: 'src' }),
        project(h, ['remove', 'rush'], { cwd: `${h}\0x` }),
      ]),
      ...callEach([project(h, ['remove', 'rush'])], { AGENTS_PROJECTS_DIR: path.join(h, 'elsewhere') }),
    ];
    expect(replies).toEqual(replies.map(() => ({ refused: true })));
    expect(snapshot(h)).toEqual(before);
  });
});
