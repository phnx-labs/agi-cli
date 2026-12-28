import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

describe.skipIf(process.platform === 'win32')('agents add --import --isolated', () => {
  let home: string;

  const versionsRoot = () => path.join(home, '.agents', '.history', 'versions', 'codex');
  const realConfig = () => path.join(home, '.codex');
  const shimsDir = () => path.join(home, '.agents', '.cache', 'shims');
  const launcher = () => path.join(home, 'npm-global', 'bin', 'codex');

  function run(...args: string[]): { out: string; status: number } {
    try {
      const out = execFileSync('bun', [path.resolve(process.cwd(), 'src/index.ts'), ...args], {
        cwd: process.cwd(),
        env: {
          ...process.env, HOME: home, AGENTS_REAL_HOME: home, SHELL: '/bin/bash',
          AGENTS_NO_NUDGE: '1', FORCE_COLOR: '0',
          PATH: `${path.join(home, 'npm-global', 'bin')}:${process.env.PATH}`,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      }).toString('utf-8');
      return { out, status: 0 };
    } catch (e) {
      const err = e as { stdout?: Buffer; stderr?: Buffer; status?: number };
      return { out: `${err.stdout ?? ''}${err.stderr ?? ''}`, status: err.status ?? 1 };
    }
  }

  const importedVersion = () => {
    const vs = fs.existsSync(versionsRoot()) ? fs.readdirSync(versionsRoot()) : [];
    return vs[0];
  };

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'import-isolated-'));
    const pkgDir = path.join(home, 'npm-global', 'lib', 'node_modules', '@openai', 'codex');
    fs.mkdirSync(path.join(pkgDir, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(home, 'npm-global', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({
      name: '@openai/codex', version: '1.2.3', bin: { codex: 'bin/codex.js' },
    }));
    fs.writeFileSync(path.join(pkgDir, 'bin', 'codex.js'), '#!/bin/sh\necho LOCAL-CODEX\n');
    fs.chmodSync(path.join(pkgDir, 'bin', 'codex.js'), 0o755);
    fs.symlinkSync('../lib/node_modules/@openai/codex/bin/codex.js', launcher());

    fs.mkdirSync(path.join(realConfig(), 'prompts'), { recursive: true });
    fs.writeFileSync(path.join(realConfig(), 'config.toml'), 'model = "my-setting"\n');
    fs.writeFileSync(path.join(realConfig(), 'prompts', 'review.md'), '# mine\n');
    fs.writeFileSync(path.join(realConfig(), 'auth.json'), '{"token":"SECRET"}\n');
    fs.mkdirSync(path.join(realConfig(), 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(realConfig(), 'sessions', 'a.jsonl'), 'chat\n');
    fs.writeFileSync(path.join(realConfig(), 'history.jsonl'), 'history\n');
    fs.writeFileSync(path.join(realConfig(), 'logs_2.sqlite'), 'db\n');
    fs.mkdirSync(path.join(realConfig(), 'cache'), { recursive: true });
    fs.writeFileSync(path.join(realConfig(), 'cache', 'c.bin'), 'cache\n');

    const systemDir = path.join(home, '.agents', '.system');
    fs.mkdirSync(systemDir, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: systemDir, stdio: 'ignore' });
  });
  afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

  it('copies settings in and leaves the original exactly where it was', () => {
    const r = run('add', '--import', 'codex', '--isolated', '-y');
    expect(r.status).toBe(0);
    const v = importedVersion();
    expect(v).toBeTruthy();

    const seeded = path.join(versionsRoot(), v, 'home', '.codex');
    expect(fs.readFileSync(path.join(seeded, 'config.toml'), 'utf-8')).toContain('my-setting');
    expect(fs.readFileSync(path.join(seeded, 'prompts', 'review.md'), 'utf-8')).toContain('# mine');

    expect(fs.lstatSync(realConfig()).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(path.join(realConfig(), 'config.toml'), 'utf-8')).toContain('my-setting');
  }, 180_000);

  it('adopts nothing: no default, no bare shim, launcher untouched', () => {
    expect(run('add', '--import', 'codex', '--isolated', '-y').status).toBe(0);
    const v = importedVersion();

    expect(fs.existsSync(path.join(versionsRoot(), v, '.isolated'))).toBe(true);
    expect(fs.readlinkSync(launcher())).toBe('../lib/node_modules/@openai/codex/bin/codex.js');
    const shims = fs.existsSync(shimsDir()) ? fs.readdirSync(shimsDir()) : [];
    expect(shims).not.toContain('codex');
    expect(shims).toContain(`codex@${v}`);
    const devices = path.join(home, '.agents', 'devices');
    const pins = fs.existsSync(devices)
      ? fs.readdirSync(devices).map((d) => fs.readFileSync(path.join(devices, d, 'agents.yaml'), 'utf-8')).join('')
      : '';
    expect(pins).not.toMatch(/^agents:\s*\n\s+codex:/m);
  }, 180_000);

  it('skips credentials by default and says so', () => {
    const r = run('add', '--import', 'codex', '--isolated', '-y');
    const v = importedVersion();
    const seeded = path.join(versionsRoot(), v, 'home', '.codex');

    expect(fs.existsSync(path.join(seeded, 'auth.json'))).toBe(false);
    expect(r.out).toContain('Credentials NOT copied');
    expect(r.out).toContain('auth.json');
    expect(fs.readFileSync(path.join(realConfig(), 'auth.json'), 'utf-8')).toContain('SECRET');
  }, 180_000);

  it('seeds through a symlinked version home (codex SUN_LEN-safe CODEX_HOME)', () => {
    const v = '0.146.0';
    const vdir = path.join(versionsRoot(), v);
    fs.mkdirSync(path.join(vdir, 'node_modules', '.bin'), { recursive: true });
    fs.writeFileSync(path.join(vdir, 'package.json'), '{}');
    fs.writeFileSync(path.join(vdir, 'node_modules', '.bin', 'codex'), '#!/bin/sh\nexit 0\n');
    fs.chmodSync(path.join(vdir, 'node_modules', '.bin', 'codex'), 0o755);
    fs.writeFileSync(path.join(vdir, '.isolated'), 'x\n');
    const realHome = path.join(home, '.agents', '.codex-homes', v, '.codex');
    fs.mkdirSync(realHome, { recursive: true });
    fs.mkdirSync(path.join(vdir, 'home'), { recursive: true });
    fs.symlinkSync(realHome, path.join(vdir, 'home', '.codex'));

    const r = run('add', '--import', 'codex', '--isolated', '--as', v, '-y');
    expect(r.out).not.toContain('Cannot overwrite non-directory');
    expect(r.status).toBe(0);
    expect(fs.readFileSync(path.join(realHome, 'config.toml'), 'utf-8')).toContain('my-setting');
    expect(fs.lstatSync(path.join(vdir, 'home', '.codex')).isSymbolicLink()).toBe(true);
  }, 180_000);

  it('the confirmation summary says COPIED, not moved', () => {
    const out = run('add', '--import', 'codex', '--isolated', '-y').out;
    expect(out).toContain('will be COPIED');
    expect(out).not.toContain('will be moved into version home');
    expect(out).toContain('isolated copy');
  }, 180_000);

  it('leaves session history, logs and caches behind', () => {
    const r = run('add', '--import', 'codex', '--isolated', '-y');
    const v = importedVersion();
    const seeded = path.join(versionsRoot(), v, 'home', '.codex');

    expect(fs.readFileSync(path.join(seeded, 'config.toml'), 'utf-8')).toContain('my-setting');
    for (const gone of ['sessions', 'history.jsonl', 'logs_2.sqlite', 'cache']) {
      expect(fs.existsSync(path.join(seeded, gone))).toBe(false);
    }
    expect(r.out).toContain('Runtime state NOT copied');
    expect(fs.existsSync(path.join(realConfig(), 'sessions', 'a.jsonl'))).toBe(true);
  }, 180_000);

  it('--all opts back in', () => {
    expect(run('add', '--import', 'codex', '--isolated', '--all', '-y').status).toBe(0);
    const seeded = path.join(versionsRoot(), importedVersion(), 'home', '.codex');
    expect(fs.existsSync(path.join(seeded, 'sessions', 'a.jsonl'))).toBe(true);
    expect(fs.existsSync(path.join(seeded, 'history.jsonl'))).toBe(true);
  }, 180_000);

  it('--with-auth opts in explicitly', () => {
    expect(run('add', '--import', 'codex', '--isolated', '--with-auth', '-y').status).toBe(0);
    const v = importedVersion();
    const seeded = path.join(versionsRoot(), v, 'home', '.codex');
    expect(fs.readFileSync(path.join(seeded, 'auth.json'), 'utf-8')).toContain('SECRET');
  }, 180_000);

  it('is allowed while the agent is isolation-protected — plain import is not', () => {
    expect(run('add', '--import', 'codex', '--isolated', '-y').status).toBe(0);
    expect(run('add', '--import', 'codex', '-y').out).toContain('installed only as isolated copies');
    const again = run('add', '--import', 'codex', '--isolated', '-y');
    expect(again.out).not.toContain('installed only as isolated copies');
  }, 180_000);
});
