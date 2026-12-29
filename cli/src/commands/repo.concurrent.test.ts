import { expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import lockfile from 'proper-lockfile';
import { parse, stringify } from 'yaml';

const cases = [
  ['repos disable', 'repos disable'],
  ['repos remove', 'repos add'],
  ['devices config fixture notes', 'config set devices.fixture.notes'],
  ['devices config --fleet notes', 'devices config --fleet notes'],
];

it.each(cases)('%s and %s preserve both changes', async (first, second) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'writers-'));
  const root = path.join(home, '.agents');
  const file = path.join(root, 'agents.yaml');
  const registry = path.join(root, '.history', 'devices');
  fs.mkdirSync(registry, { recursive: true });
  fs.writeFileSync(path.join(registry, 'registry.json'), JSON.stringify({ fixture: { name: 'fixture', platform: 'linux' } }));
  const entry = { url: home, path: home, enabled: true };
  const removing = first === 'repos remove';
  const clone = path.join(home, '.agents-left');
  if (removing) fs.mkdirSync(clone);
  fs.writeFileSync(file, stringify({
    extraRepos: removing ? { left: { url: 'https://example.test/left.git', enabled: true } } : { left: entry, right: { ...entry } },
    fleet: { devices: {}, defaults: { config: { notes: ['initial'] } } },
  }));
  const release = lockfile.lockSync(file);
  const writers = [first, second].map((command, i) => {
    const args = [...command.split(' '), i ? 'right' : 'left'];
    if (command === 'repos add') args.splice(2, 0, home, '--as');
    const child = spawn('bun', ['-e', `
      import { Command } from 'commander';
      import { registerRepoCommands } from './repo.ts';
      import { registerSshCommands } from './ssh.ts';
      import { registerConfigCommand } from './config.ts';
      const program = new Command();
      registerRepoCommands(program);
      registerSshCommands(program);
      registerConfigCommand(program);
      console.log('ready');
      await program.parseAsync(${JSON.stringify(args)}, { from: 'user' });
    `], {
      cwd: import.meta.dirname,
      env: { HOME: home, PATH: process.env.PATH, AGENTS_SYNC_MACHINE_ID: 'fixture', AGENTS_SKIP_MIGRATION: '1' },
    });
    let errors = '';
    child.stderr.on('data', data => { errors += data; });
    const done = once(child, 'close').then(([code]) => ({ code, errors }));
    return { ready: Promise.race([once(child.stdout, 'data'), done]), done };
  });
  try {
    try {
      await Promise.all(writers.map(w => w.ready));
      if (removing) await vi.waitFor(() => expect(fs.existsSync(clone), 'clone deleted before the alias is dropped').toBe(false), 3000);
      await delay(200);
    } finally { release(); }
    for (const { code, errors } of await Promise.all(writers.map(w => w.done))) expect(code, errors).toBe(0);
    const meta = parse(fs.readFileSync(file, 'utf8'));
    if (removing) expect(Object.keys(meta.extraRepos ?? {})).toEqual(['right']);
    else if (first === 'repos disable') expect(meta.extraRepos).toMatchObject({ left: { enabled: false }, right: { enabled: false } });
    else {
      const doc = first.includes('--fleet') ? meta.fleet.defaults : parse(fs.readFileSync(path.join(root, 'devices/fixture/agents.yaml'), 'utf8'));
      expect(doc.config.notes.sort()).toEqual(['initial', 'left', 'right']);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
