import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';


const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const INDEX = path.join(REPO_ROOT, 'src', 'index.ts');

let testHome: string;
let projectDir: string;

afterEach(() => {
  if (testHome) fs.rmSync(testHome, { recursive: true, force: true });
  if (projectDir) fs.rmSync(projectDir, { recursive: true, force: true });
});

function seedHome(): { commandSrc: string } {
  testHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-check-home-'));
  projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-check-proj-'));

  const userDir = path.join(testHome, '.agents');
  const systemDir = path.join(userDir, '.system');
  fs.mkdirSync(path.join(systemDir, '.git'), { recursive: true });
  fs.writeFileSync(
    path.join(systemDir, '.update-check'),
    JSON.stringify({ lastCheck: 4102444800000, latestVersion: '0.0.0' }),
  );
  fs.writeFileSync(path.join(userDir, 'agents.yaml'), 'agents:\n  claude: "2.0.0"\n');

  const binDir = path.join(userDir, '.history', 'versions', 'claude', '2.0.0', 'node_modules', '.bin');
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'claude'), '#!/bin/sh\nexit 0\n');
  fs.chmodSync(path.join(binDir, 'claude'), 0o755);

  const commandsDir = path.join(userDir, 'commands');
  fs.mkdirSync(commandsDir, { recursive: true });
  const commandSrc = path.join(commandsDir, 'demo.md');
  fs.writeFileSync(commandSrc, '---\ndescription: demo\n---\n\n# demo\n');

  return { commandSrc };
}

function syncSnapshot(): void {
  execFileSync('bun', [INDEX, 'sync', 'claude@2.0.0', '-y', '--cwd', projectDir], {
    cwd: REPO_ROOT,
    env: { ...process.env, HOME: testHome, AGENTS_DEVICES_DIR: path.join(testHome, '.agents', '.history', 'devices') },
    stdio: 'ignore',
  });
}

function runCheck(...args: string[]): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync('bun', [INDEX, 'doctor', '--check', '--cwd', projectDir, ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, HOME: testHome, AGENTS_NO_AUTOPULL: '1', AGENTS_DEVICES_DIR: path.join(testHome, '.agents', '.history', 'devices') },
    encoding: 'utf-8',
  });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

function runDoctorJson(): any {
  const r = spawnSync('bun', [INDEX, 'doctor', '--json', '--cwd', projectDir], {
    cwd: REPO_ROOT,
    env: { ...process.env, HOME: testHome, AGENTS_NO_AUTOPULL: '1', AGENTS_DEVICES_DIR: path.join(testHome, '.agents', '.history', 'devices') },
    encoding: 'utf-8',
  });
  expect(r.status).toBe(0);
  return JSON.parse(r.stdout);
}

function seedVersionHook(version: string, content: string): void {
  const versionRoot = path.join(testHome, '.agents', '.history', 'versions', 'claude', version);
  const binDir = path.join(versionRoot, 'node_modules', '.bin');
  const hooksDir = path.join(versionRoot, 'home', '.claude', 'hooks');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(hooksDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'claude'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(path.join(hooksDir, 'stop-gate.sh'), content, { mode: 0o755 });
}

function git(dir: string, ...args: string[]): void {
  execFileSync('git', ['-C', dir, ...args], { stdio: 'ignore' });
}

describe('agents doctor --check — CI drift gate exit code', () => {
  it('reports identical same-name hooks across version homes and names the active authority', () => {
    seedHome();
    seedVersionHook('2.0.0', '#!/bin/sh\necho gate\n');
    seedVersionHook('2.1.0', '#!/bin/sh\necho gate\n');

    const report = runDoctorJson();
    const finding = report.duplicateHooks.find((item: any) => item.name === 'stop-gate');
    expect(finding.kind).toBe('duplicate');
    expect(finding.copies.map((copy: any) => copy.version)).toEqual(['2.0.0', '2.1.0']);
    expect(finding.authoritative.version).toBe('2.0.0');
    expect(report.health.issues.find((item: any) => item.category === 'duplicate-hook').severity).toBe('warning');
  });

  it('reports same-name hook content drift at higher severity', () => {
    seedHome();
    seedVersionHook('2.0.0', '#!/bin/sh\necho current\n');
    seedVersionHook('2.1.0', '#!/bin/sh\necho stale\n');

    const report = runDoctorJson();
    const finding = report.duplicateHooks.find((item: any) => item.name === 'stop-gate');
    expect(finding.kind).toBe('drift');
    expect(new Set(finding.copies.map((copy: any) => copy.hash)).size).toBe(2);
    expect(finding.authoritative.version).toBe('2.0.0');
    expect(report.health.issues.find((item: any) => item.category === 'duplicate-hook-drift').severity).toBe('critical');
  });

  it('exits 0 when the install is clean (synced, sources unchanged)', () => {
    seedHome();
    syncSnapshot();

    const r = runCheck();
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('in sync');
  });

  it('exits non-zero when a source drifted since last sync', () => {
    const { commandSrc } = seedHome();
    syncSnapshot();
    fs.writeFileSync(commandSrc, '---\ndescription: demo CHANGED\n---\n\n# demo v2\n');

    const r = runCheck();
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('drift');
  });

  it('exits non-zero when the version home was edited by hand after a sync', () => {
    seedHome();
    syncSnapshot();
    const installed = path.join(testHome, '.agents', '.history', 'versions', 'claude', '2.0.0', 'home', '.claude', 'commands', 'demo.md');
    fs.appendFileSync(installed, '\nhand edit\n');

    const r = runCheck('--json');
    expect(r.status).toBe(1);
    expect(JSON.parse(r.stdout).versions[0]).toMatchObject({ status: 'stale', divergence: ['commands    1 drifted'] });
  });

  it('does not count the project directory own resources against the version', () => {
    seedHome();
    syncSnapshot();
    fs.mkdirSync(path.join(projectDir, '.agents', 'commands'), { recursive: true });
    fs.writeFileSync(path.join(projectDir, '.agents', 'commands', 'local.md'), '---\ndescription: local\n---\n\n# local\n');

    const r = runCheck();
    expect(r.stdout).toContain('check: ok');
    expect(r.status).toBe(0);
  });

  it('reports a command whose source was removed as an orphan, not as stale', () => {
    const { commandSrc } = seedHome();
    syncSnapshot();
    fs.rmSync(commandSrc);

    const r = runCheck('--json');
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ stale: 0, orphanVersions: 1 });
  });

  it('gives devices list --health the same per-version state as doctor --check', () => {
    seedHome();
    syncSnapshot();
    const installed = path.join(testHome, '.agents', '.history', 'versions', 'claude', '2.0.0', 'home', '.claude', 'commands', 'demo.md');
    fs.appendFileSync(installed, '\nhand edit\n');

    const r = spawnSync('bun', [INDEX, 'devices', 'list', '--health', '--no-stats', '--json'], {
      cwd: projectDir,
      env: { ...process.env, HOME: testHome, AGENTS_NO_AUTOPULL: '1', AGENTS_DEVICES_DIR: path.join(testHome, '.agents', '.history', 'devices') },
      encoding: 'utf-8',
    });
    expect(r.status).toBe(0);
    const sync = JSON.parse(r.stdout).devices[0].sync;
    expect(sync).toEqual(JSON.parse(runCheck('--json').stdout).versions.map((v: any) => ({
      agent: v.agent, version: v.version, status: v.status, isDefault: v.isDefault, divergence: v.divergence,
    })));
  });

  it('exits non-zero for a never-synced installed version (no manifest)', () => {
    seedHome();
    const r = runCheck();
    expect(r.status).not.toBe(0);
  });

  it('--json reports hasDrift and mirrors the exit code', () => {
    const { commandSrc } = seedHome();
    syncSnapshot();

    const clean = runCheck('--json');
    expect(clean.status).toBe(0);
    expect(JSON.parse(clean.stdout).hasDrift).toBe(false);

    fs.writeFileSync(commandSrc, '---\ndescription: changed again\n---\n\n# v3\n');
    const drifted = runCheck('--json');
    expect(drifted.status).not.toBe(0);
    const parsed = JSON.parse(drifted.stdout);
    expect(parsed.hasDrift).toBe(true);
    expect(parsed.stale).toBe(1);
  });

  it('exits non-zero when a hook is present but unwired, with the version otherwise fresh', () => {
    seedHome();
    syncSnapshot();

    const userDir = path.join(testHome, '.agents');
    fs.writeFileSync(
      path.join(userDir, 'agents.yaml'),
      'hooks:\n  demo-guard:\n    script: demo-guard.sh\n    events: [PreToolUse]\n',
    );
    fs.mkdirSync(path.join(userDir, 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(userDir, 'hooks', 'demo-guard.sh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    syncSnapshot();
    expect(runCheck('--json').status).toBe(0);

    const settings = path.join(
      userDir, '.history', 'versions', 'claude', '2.0.0', 'home', '.claude', 'settings.json',
    );
    const cfg = JSON.parse(fs.readFileSync(settings, 'utf-8'));
    cfg.hooks = {};
    fs.writeFileSync(settings, JSON.stringify(cfg, null, 2));

    const r = runCheck('--json');
    expect(r.status).not.toBe(0);
    const parsed = JSON.parse(r.stdout);
    expect(parsed.hasDrift).toBe(true);
    expect(parsed.stale).toBe(0);
    expect(parsed.neverSynced).toBe(0);
    expect(parsed.unwiredHookVersions).toBe(1);
    const claude = parsed.versions.find((v: any) => v.agent === 'claude');
    expect(claude.status).toBe('fresh');
    expect(claude.unwiredHooks).toBe(1);
  });

  it('exits non-zero when a source layer is behind origin (repo pull heals it, not --fix)', () => {
    seedHome();
    syncSnapshot();
    expect(runCheck('--json').status).toBe(0);

    const userDir = path.join(testHome, '.agents');
    const remote = path.join(testHome, 'user-remote.git');
    const other = path.join(testHome, 'user-other');
    execFileSync('git', ['init', '--bare', '-b', 'main', remote], { stdio: 'ignore' });
    execFileSync('git', ['init', '-b', 'main', userDir], { stdio: 'ignore' });
    git(userDir, 'config', 'user.email', 't@e.co');
    git(userDir, 'config', 'user.name', 'T');
    git(userDir, 'config', 'commit.gpgsign', 'false');
    fs.writeFileSync(path.join(userDir, '.ci-marker'), 'base\n');
    git(userDir, 'add', '.ci-marker');
    git(userDir, 'commit', '-m', 'base');
    git(userDir, 'remote', 'add', 'origin', remote);
    git(userDir, 'push', '-u', 'origin', 'main');
    execFileSync('git', ['clone', remote, other], { stdio: 'ignore' });
    git(other, 'config', 'user.email', 't@e.co');
    git(other, 'config', 'user.name', 'T');
    git(other, 'config', 'commit.gpgsign', 'false');
    git(other, 'commit', '--allow-empty', '-m', 'ahead');
    git(other, 'push', 'origin', 'main');
    git(userDir, 'fetch', 'origin');

    const r = runCheck('--json');
    expect(r.status).not.toBe(0);
    const parsed = JSON.parse(r.stdout);
    expect(parsed.hasDrift).toBe(true);
    expect(parsed.sourceBehind.some((s: any) => s.layer === 'user' && s.behind >= 1)).toBe(true);
  });

  it('--devices exits non-zero when any registered device is unreachable', () => {
    seedHome();
    const registryDir = path.join(testHome, '.agents', '.history', 'devices');
    fs.mkdirSync(registryDir, { recursive: true });
    fs.writeFileSync(path.join(registryDir, 'registry.json'), JSON.stringify({
      deadbox: {
        name: 'deadbox',
        platform: 'linux',
        shell: 'posix',
        user: 'muqsit',
        address: { via: 'manual', dnsName: 'deadbox.example.invalid' },
        auth: { method: 'key' },
        tailscale: { online: false, direct: false, lastSeen: '2026-07-17T00:00:00.000Z' },
        createdAt: '2026-07-17T00:00:00.000Z',
        updatedAt: '2026-07-17T00:00:00.000Z',
      },
    }, null, 2));

    const r = runCheck('--devices', '--json');
    expect(r.status).not.toBe(0);
    const parsed = JSON.parse(r.stdout);
    expect(parsed.hasDrift).toBe(true);
    expect(parsed.devices.some((d: any) => d.device === 'deadbox' && d.error === 'offline')).toBe(true);
  });
});

describe('agents doctor --check after a successful sync', () => {
  function seedHarness(agent: string, version: string): void {
    seedHome();
    const userDir = path.join(testHome, '.agents');
    fs.rmSync(path.join(userDir, '.history', 'versions', 'claude'), { recursive: true, force: true });
    fs.writeFileSync(path.join(userDir, 'agents.yaml'), `agents:\n  ${agent}: "${version}"\n`);
    const binDir = path.join(userDir, '.history', 'versions', agent, version, 'node_modules', '.bin');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, agent), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const w = (rel: string, body: string) => {
      fs.mkdirSync(path.dirname(path.join(userDir, rel)), { recursive: true });
      fs.writeFileSync(path.join(userDir, rel), body);
    };
    w('.system/rules/AGENTS.md', '# rules\n\nKeep changes small.\n');
    w('.system/rules/rules.yaml', 'presets:\n  default:\n    subrules:\n      - core\n');
    w('.system/rules/subrules/core.md', 'Core rule.\n');
    w('permissions/groups/base.yaml', '  - "Bash(ls:*)"\n');
    w('mcp/echo.yaml', 'name: echo\ntransport: stdio\ncommand: echo\nargs: [hi]\n');
    w('plugins/demo-plugin/.claude-plugin/plugin.json', JSON.stringify({ name: 'demo-plugin', version: '1.0.0', description: 'demo' }));
    w('plugins/demo-plugin/opencode/index.ts', 'export const DemoPlugin = async () => ({});\n');
  }

  function syncHarness(agent: string, version: string): void {
    execFileSync('bun', [INDEX, 'sync', `${agent}@${version}`, '-y', '--cwd', projectDir], {
      cwd: REPO_ROOT,
      env: { ...process.env, HOME: testHome, AGENTS_NO_AUTOPULL: '1', AGENTS_DEVICES_DIR: path.join(testHome, '.agents', '.history', 'devices') },
      stdio: 'ignore',
    });
  }

  it('sync reports the state doctor --check sees, after its own repair pass', () => {
    seedHarness('claude', '2.0.0');
    for (const dir of ['permissions', 'mcp']) fs.rmSync(path.join(testHome, '.agents', dir), { recursive: true, force: true });
    syncHarness('claude', '2.0.0');
    fs.mkdirSync(path.join(testHome, '.agents', 'permissions', 'groups'), { recursive: true });
    fs.writeFileSync(path.join(testHome, '.agents', 'permissions', 'groups', 'base.yaml'), '  - "Bash(ls:*)"\n');
    const sync = spawnSync('bun', [INDEX, 'sync', '--yes', '--cwd', projectDir], {
      cwd: REPO_ROOT,
      env: { ...process.env, HOME: testHome, AGENTS_NO_AUTOPULL: '1', AGENTS_DEVICES_DIR: path.join(testHome, '.agents', '.history', 'devices') },
      encoding: 'utf-8',
    });
    const check = runCheck('--json');
    expect(check.status, sync.stdout + sync.stderr + check.stdout).toBe(0);
    expect(sync.stdout + sync.stderr).not.toContain('did not fully reconcile');
  });

  it('flags an opencode plugin module edited at its source after the sync', () => {
    seedHarness('opencode', '2.6.7');
    syncHarness('opencode', '2.6.7');
    fs.writeFileSync(path.join(testHome, '.agents', 'plugins', 'demo-plugin', 'opencode', 'index.ts'), 'export const DemoPlugin = async () => ({ changed: true });\n');
    const r = runCheck();
    expect(r.status).toBe(1);
    expect(runCheck('--json').stdout).toContain('stale module: demo-plugin.ts');
  });

  it.each([
    ['opencode', '2.6.7'],
    ['openclaw', '2026.12.1'],
    ['copilot', '1.0.129'],
  ])('%s is clean once sync has written everything it can', (agent, version) => {
    seedHarness(agent, version);
    syncHarness(agent, version);
    const r = runCheck();
    expect(r.status, runCheck('--json').stdout).toBe(0);
  });
});
