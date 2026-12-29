import { it, expect } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import lockfile from 'proper-lockfile';
import { parse } from 'yaml';

const cases = [
  ['ensureVersionResourcePatterns', ['claude', '1', { commands: ['project:*'] }], { commands: ['project:*'] }],
  ['applyExtraAliasToVersions', ['extra', true], { skills: ['extra:*', 'project:*'] }],
  ['setActiveRulesPreset', ['claude', '1', 'next'], { rulesPreset: 'next' }],
  ['clearActiveRulesPreset', ['claude', '1'], { rulesPreset: undefined }],
  ['setGlobalDefault', ['claude', '2'], { agents: { claude: '2' } }],
  ['setIsolatedDefault', ['claude', '3'], { isolatedAgents: { claude: '3' } }],
] as const;

it.each(cases)('%s preserves a config edit committed while waiting for the lock', async (name, args, expected) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'meta-'));
  const root = path.join(home, '.agents');
  const file = path.join(root, 'agents.yaml');
  const versions = path.join(root, '.history', 'version-resources.json');
  fs.mkdirSync(path.dirname(versions), { recursive: true });
  fs.writeFileSync(versions, JSON.stringify({ claude: { 1: { skills: ['project:*'], rulesPreset: 'old' } } }));
  fs.writeFileSync(file, 'config: {leadModel: old}\n');
  const pins = name.endsWith('Default');
  const module = pins ? './installations/versions.ts' : './state.ts';
  const release = lockfile.lockSync(file);
  const child = spawn('bun', ['-e', `
    import { ${name} } from '${module}';
    console.log('ready');
    ${name}(...${JSON.stringify(args)});
  `], {
    cwd: import.meta.dirname,
    env: { HOME: home, PATH: process.env.PATH, AGENTS_SYNC_MACHINE_ID: 'fixture' },
  });
  const done = once(child, 'close');
  let errors = '';
  child.stderr.on('data', data => { errors += data; });
  try {
    try {
      await Promise.race([once(child.stdout, 'data'), done]);
      await delay(200);
      fs.writeFileSync(file, 'config: {leadModel: concurrent}\n');
    } finally { release(); }
    expect((await done)[0], errors).toBe(0);
    expect(parse(fs.readFileSync(file, 'utf8')).config.leadModel).toBe('concurrent');
    const data = JSON.parse(fs.readFileSync(pins ? path.join(root, '.history/devices/pins-fixture.json') : versions, 'utf8'));
    if (name === 'clearActiveRulesPreset') expect(data.claude[1]).not.toHaveProperty('rulesPreset');
    else expect(pins ? data : data.claude[1]).toMatchObject(expected);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
