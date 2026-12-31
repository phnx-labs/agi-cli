import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { buildFullCommandTree } from '../cli/command-registry.js';
import { isKnownTopLevelCommand } from '../lib/startup/command-registry.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const INDEX = path.join(REPO_ROOT, 'src', 'index.ts');

let testHome: string | undefined;

afterEach(() => {
  if (testHome) {
    fs.rmSync(testHome, { recursive: true, force: true });
    testHome = undefined;
  }
});

function guardedHome(): string {
  testHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-sync-status-'));
  const systemDir = path.join(testHome, '.agents', '.system');
  fs.mkdirSync(path.join(systemDir, '.git'), { recursive: true });
  fs.writeFileSync(
    path.join(systemDir, '.update-check'),
    JSON.stringify({ lastCheck: 4102444800000, latestVersion: '0.0.0' }),
  );
  return testHome;
}

function run(args: string[], home: string): { stdout: string; stderr: string; status: number | null } {
  const r = spawnSync('bun', [INDEX, ...args], {
    encoding: 'utf-8',
    env: {
      ...process.env,
      HOME: home,
      AGENTS_NO_UPDATE_CHECK: '1',
      AGENTS_SECRETS_PASSPHRASE: '',
    },
  });
  return {
    stdout: r.stdout ?? '',
    stderr: r.stderr ?? '',
    status: r.status,
  };
}

describe('agents sync --status', () => {
  it('emits UnifiedSyncStatus with --json, not umbrella sync JSON', () => {
    const home = guardedHome();
    const { stdout, stderr, status } = run(['sync', '--status', '--json'], home);
    expect(stderr).not.toMatch(/unknown (option|command)/i);
    const parsed = JSON.parse(stdout.trim()) as {
      system: unknown;
      agents: unknown;
      totals: { drifted: number; missing: number; orphan: number };
      mode?: string;
    };
    expect(parsed.mode).toBeUndefined();
    expect(parsed.system).toBeDefined();
    expect(Array.isArray(parsed.agents)).toBe(true);
    expect(parsed.totals).toEqual(expect.objectContaining({
      drifted: expect.any(Number),
      missing: expect.any(Number),
      orphan: expect.any(Number),
    }));
    expect(status === 0 || status === 1).toBe(true);
  });

  it('refuses an agent, a repo, or a sync option it would ignore, such as --dry-run', () => {
    const home = guardedHome();
    const agent = run(['sync', 'claude', '--status'], home);
    expect(agent.status).toBe(1);
    expect(agent.stdout).toBe('');
    expect(agent.stderr).toContain('takes only --json, --yes and --cwd; drop claude.');
    const dryRun = run(['sync', '--status', '--dry-run', '--yes'], home);
    expect(dryRun.status).toBe(1);
    expect(dryRun.stdout).toBe('');
    expect(dryRun.stderr).toContain('drop --dry-run.');
  });

  it('names itself when someone types the removed `agents sync status`', () => {
    const home = guardedHome();
    const { stdout, stderr, status } = run(['sync', 'status', '--json'], home);
    expect(status).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toContain("'agents sync status' was removed; use 'agents sync --status'.");
  });

  it('names itself whatever the flag order, so `agents sync --json status` never reaches a repo named status', () => {
    const home = guardedHome();
    const { stdout, stderr, status } = run(['sync', '--json', 'status'], home);
    expect(status).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toContain("'agents sync status' was removed; use 'agents sync --status'.");
  });
});

function git(dir: string, ...args: string[]): void {
  execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { stdio: 'ignore' });
}

function systemRepoHome(): { home: string; system: string } {
  const home = guardedHome();
  const system = path.join(home, '.agents', '.system');
  const remote = path.join(home, 'system.git');
  fs.rmSync(path.join(system, '.git'), { recursive: true });
  git(home, 'init', '-q', '--bare', '-b', 'main', remote);
  git(system, 'init', '-q', '-b', 'main');
  git(system, 'commit', '-q', '--allow-empty', '-m', 'c0');
  git(system, 'remote', 'add', 'origin', remote);
  git(system, 'push', '-q', '-u', 'origin', 'main');
  return { home, system };
}

describe('agents sync --status reads the .system repo against its upstream', () => {
  it('counts the commits on each side once the checkout and its upstream diverged', () => {
    const { home, system } = systemRepoHome();
    git(system, 'commit', '-q', '--allow-empty', '-m', 'theirs');
    git(system, 'push', '-q', 'origin', 'main');
    git(system, 'reset', '-q', '--hard', 'HEAD~1');
    git(system, 'commit', '-q', '--allow-empty', '-m', 'mine1');
    git(system, 'commit', '-q', '--allow-empty', '-m', 'mine2');

    const r = run(['sync', '--status', '--json'], home);
    expect(JSON.parse(r.stdout).system).toMatchObject({ behind: 1, ahead: 2, branch: 'origin/main', unknown: false });
  });

  it('names the checked-out state and calls freshness unknown on a detached head', () => {
    const { home, system } = systemRepoHome();
    git(system, 'checkout', '-q', '--detach', 'HEAD');

    const r = run(['sync', '--status', '--json'], home);
    expect(JSON.parse(r.stdout).system).toMatchObject({ behind: 0, ahead: 0, branch: 'HEAD', unknown: true });
  });
});

describe('the retired top-level `agents status`', () => {
  it('is no longer registered on the real command tree', async () => {
    const program = await buildFullCommandTree();
    const names = program.commands.flatMap((c) => [c.name(), ...c.aliases()]);
    expect(names).not.toContain('status');
    expect(isKnownTopLevelCommand('status')).toBe(false);
  });

  it('a bare `agents status` is an unknown command, not an auto-correct', () => {
    const home = guardedHome();
    const { stderr, status } = run(['status'], home);
    expect(status).not.toBe(0);
    expect(stderr).toMatch(/unknown command/i);
  });

  it('top-level help does not list a status command', () => {
    const home = guardedHome();
    const { stdout, status } = run(['--help'], home);
    expect(status).toBe(0);
    expect(stdout).not.toMatch(/^\s+status\s+Sync\/drift/m);
  });
});
