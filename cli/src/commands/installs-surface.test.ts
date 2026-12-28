import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

const entry = path.resolve(import.meta.dirname, '../index.ts');
let home: string;
function run(...args: string[]) {
  return spawnSync('bun', [entry, ...args], {
    cwd: home, encoding: 'utf8', timeout: 30_000,
    env: { ...process.env, HOME: home, AGENTS_REAL_HOME: home, AGENTS_NO_AUTOPULL: '1', AGENTS_SKIP_MIGRATION: '1', AGENTS_CLI_DISABLE_AUTO_UPDATE: '1', AGENTS_NO_NUDGE: '1', NO_COLOR: '1' },
  });
}
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'installs-surface-'));
  fs.mkdirSync(path.join(home, '.agents/.system/.git'), { recursive: true });
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

describe('consolidated installation commands', () => {
  it('updates every eligible installation with no target, including the empty case', () => {
    const preview = run('add', '--update', '--check', '--json');
    expect(preview.status, preview.stderr).toBe(0);
    expect(JSON.parse(preview.stdout)).toEqual([]);
    const applied = run('add', '--update', '--json');
    expect(applied.status, applied.stderr).toBe(0);
    expect(JSON.parse(applied.stdout)).toEqual({ plan: [], outcomes: [] });
  });

  it('creates a native-host harness, edits it in place, and lists its details', () => {
    const create = run('harness', 'add', 'example', '--to-host', 'claude', '--model', 'example-model', '--base-url', 'https://gateway.example/v1', '--no-test');
    expect(create.status, create.stderr).toBe(0);
    const edit = run('harness', 'add', 'example', '--model', 'changed-model', '--fallback-model', 'fallback-model', '--no-test');
    expect(edit.status, edit.stderr).toBe(0);
    const list = run('harness', 'list', 'example', '--json');
    expect(list.status, list.stderr).toBe(0);
    expect(JSON.parse(list.stdout)).toMatchObject({ name: 'example', host: { agent: 'claude' }, fallback_model: 'fallback-model' });
    expect(list.stdout).toContain('changed-model');
    expect(list.stdout).toContain('https://gateway.example/v1');
  });

  it('writes and validates budget keys in the same store, and shows spend with caps', () => {
    const result = run('config', 'set', 'budget.per_day', '12.50');
    expect(result.status, result.stderr).toBe(0);
    expect(fs.readFileSync(path.join(home, '.agents/agents.yaml'), 'utf8')).toContain('per_day: 12.5');
    for (const [key, value] of [['budget.per_run', '-1'], ['budget.per_agent.unknown', '3'], ['budget.on_exceed', 'ignore']]) expect(run('config', 'set', key, value).status).toBe(1);
    const listing = run('config', 'list', '--json');
    expect(listing.status, listing.stderr).toBe(0);
    expect(JSON.parse(listing.stdout)).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'budget.per_day', value: 12.5, hint: 'Spent today: 0 USD' }),
      expect.objectContaining({ key: 'budget.spend', value: { day: 0, project: 0, per_agent_day: {} } }),
    ]));
  });

  it('preserves model, mode and tier configuration via config', () => {
    for (const [key, value] of [['model', 'example-model'], ['mode', 'plan'], ['tier.best', 'example-best']]) {
      const set = run('config', 'set', `run.claude@*.${key}`, value);
      expect(set.status, set.stderr).toBe(0);
    }
    expect(run('config', 'get', 'run.claude@*.tier.best').stdout).toContain('example-best');
    expect(run('config', 'unset', 'run.claude@*.tier.best').status).toBe(0);
    expect(run('config', 'get', 'run.claude@*.model').stdout).toContain('example-model');
  });

  it('previews duplicate cleanup and refuses deletion without confirmation', () => {
    const root = path.join(home, '.agents/.history/versions/claude');
    for (const version of ['1.0.0', '1.0.1']) {
      fs.mkdirSync(path.join(root, version, 'node_modules/.bin'), { recursive: true });
      if (version === '1.0.1') fs.writeFileSync(path.join(root, version, 'node_modules/.bin/claude'), '#!/bin/sh\necho 1.0.1\n', { mode: 0o755 });
      fs.mkdirSync(path.join(root, version, 'home'), { recursive: true });
      fs.writeFileSync(path.join(root, version, 'package.json'), '{}');
    }
    const preview = run('doctor', '--fix', 'versions', '--dry-run');
    expect(preview.status, preview.stderr).toBe(0);
    expect(fs.readdirSync(root)).toHaveLength(2);
    const refused = run('doctor', '--fix', 'versions');
    expect(refused.stdout + refused.stderr).toMatch(/confirm|non-interactive/i);
    expect(fs.readdirSync(root)).toHaveLength(2);
    expect(refused.status).toBe(1);
    const confirmed = run('doctor', '--fix', 'versions', '--yes');
    expect(confirmed.status, confirmed.stderr).toBe(0);
    expect(fs.readdirSync(root)).toEqual(['1.0.1']);
    const trash = run('remove', '--restore', '--json');
    expect(JSON.parse(trash.stdout)).toEqual(expect.arrayContaining([expect.objectContaining({ agent: 'claude', version: '1.0.0' })]));
    expect(run('remove', '--restore', 'claude@1.0.0').status).toBe(0);
    expect(fs.existsSync(path.join(root, '1.0.0/home'))).toBe(true);
  });

  it('startup only reports account conversion; doctor previews and confirms it while preserving native config', () => {
    const version = path.join(home, '.agents/.history/versions/claude/2.0.1');
    const native = path.join(version, 'home/.claude');
    fs.mkdirSync(native, { recursive: true });
    fs.writeFileSync(path.join(native, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'fixture', refreshToken: 'fixture', expiresAt: Date.now() + 86400000 } }));
    fs.writeFileSync(path.join(version, 'home/.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'fixture@example.com', accountUuid: 'fixture-account', organizationUuid: 'fixture-org' } }));
    fs.symlinkSync(native, path.join(home, '.claude'));
    const migration = path.resolve(import.meta.dirname, '../lib/installations/migrate.ts');
    const invoke = () => spawnSync('bun', ['-e', `import { runMigration } from ${JSON.stringify(migration)}; await runMigration();`], {
      cwd: home, encoding: 'utf8', timeout: 30000,
      env: { ...process.env, HOME: home, AGENTS_REAL_HOME: home, AGENTS_SYNC_MACHINE_ID: 'fixture' },
    });
    const migrated = invoke();
    expect(migrated.status, migrated.stderr).toBe(0);
    expect(migrated.stderr).toContain('agents doctor --fix accounts');
    expect(fs.realpathSync(path.join(home, '.claude'))).toBe(fs.realpathSync(native));
    expect(run('doctor', '--fix', 'accounts', '--dry-run').status).toBe(0);
    expect(run('doctor', '--fix', 'accounts').status).toBe(1);
    expect(fs.realpathSync(path.join(home, '.claude'))).toBe(fs.realpathSync(native));
    const applied = run('doctor', '--fix', 'accounts', '--yes');
    expect(applied.status, applied.stderr).toBe(0);
    const adopted = fs.realpathSync(path.join(home, '.claude'));
    expect(adopted).toContain(path.join('.history', 'accounts', 'claude'));
    expect(fs.readFileSync(path.join(adopted, '.credentials.json'), 'utf8')).toContain('fixture');
    const accountDir = path.join(home, '.agents/.history/accounts');
    const manifests = () => fs.readdirSync(accountDir).filter((file) => /^migration-.*\.json$/.test(file));
    expect(manifests()).toHaveLength(1);
    const retried = run('doctor', '--fix', 'accounts', '--yes');
    expect(retried.status, retried.stderr).toBe(0);
    expect(manifests()).toHaveLength(1);
    expect(fs.realpathSync(path.join(home, '.claude'))).toBe(adopted);
  });

  it.each(['prune', 'rm', 'purge', 'update', 'import', 'harnesses', 'harness edit', 'harness fork', 'harness rename', 'harness view', 'models set', 'models tier', 'config budget', 'accounts migrate', 'trash empty'])('rejects removed %s before dispatch', (command) => {
    const result = run(...command.split(' '));
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('was removed');
  });
});
