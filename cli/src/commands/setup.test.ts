import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync, spawnSync } from 'child_process';


const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-cli-setup-test-'));
process.env.HOME = TEST_HOME;

const { Command } = await import('commander');
const { PHASE_COMMANDS, getSetupStatus, registerSetupCommand, runSetup, runSetupHub } = await import('./setup.js');

describe('agents setup command group', () => {
  it('registers only the capability subcommands that survived the cut to 23 groups', () => {
    const program = new Command();
    registerSetupCommand(program);
    const setup = program.commands.find((c) => c.name() === 'setup');
    expect(setup).toBeDefined();
    const subs = setup!.commands.map((c) => c.name()).sort();
    expect(subs).toEqual(['browser', 'computer', 'secrets', 'status', 'tools']);
  });

  it('keeps the bare `setup` command with its force / no-system-repo flags', () => {
    const program = new Command();
    registerSetupCommand(program);
    const setup = program.commands.find((c) => c.name() === 'setup')!;
    const flags = setup.options.map((o) => o.long).sort();
    expect(flags).toContain('--force');
    expect(flags).toContain('--no-system-repo');
  });

  it('reports real ready/missing rows after core setup already exists', async () => {
    const systemRepo = path.join(TEST_HOME, '.agents', '.system');
    fs.mkdirSync(systemRepo, { recursive: true });
    execFileSync('git', ['init', '--quiet'], { cwd: systemRepo });

    const rows = await getSetupStatus();
    expect(rows.find((row) => row.phase === 'core')).toMatchObject({ state: 'ready', detail: 'system repo ready' });
    expect(rows.find((row) => row.phase === 'browser')?.state).toBe('missing');
    expect(rows.find((row) => row.phase === 'computer')).toBeDefined();
    expect(rows.map((row) => row.phase)).toEqual([
      'core', 'browser', 'computer', 'secrets', 'term', 'accounts', 'fleet', 'preferences',
    ]);
  });

  it('re-enters the onboarding hub instead of returning when core is configured', async () => {
    const systemRepo = path.join(TEST_HOME, '.agents', '.system');
    fs.mkdirSync(systemRepo, { recursive: true });
    execFileSync('git', ['init', '--quiet'], { cwd: systemRepo });
    let hubRuns = 0;
    await runSetup(new Command(), { runHub: async () => { hubRuns += 1; } });
    expect(hubRuns).toBe(1);
  });

  it('registers no agents:// handler without an interactive terminal on a personal or desktop device', async () => {
    const { linuxDesktopPath } = await import('../lib/deeplink/register.js');
    await runSetup(new Command(), { runHub: async () => {} });
    expect(fs.existsSync(linuxDesktopPath(TEST_HOME))).toBe(false);
    expect(fs.existsSync(path.join(TEST_HOME, 'Applications', 'AgentsURLHandler.app'))).toBe(false);
  });

  it('runs the term, accounts and fleet phases through commands that are still registered', async () => {
    const { buildFullCommandTree } = await import('../cli/command-registry.js');
    const program = await buildFullCommandTree();
    for (const [phase, argv] of Object.entries(PHASE_COMMANDS)) {
      let command = program;
      let depth = 0;
      for (const word of argv) {
        const next = command.commands.find((c) => c.name() === word);
        if (!next) break;
        command = next;
        depth += 1;
      }
      expect(depth, `${phase}: agents ${argv.join(' ')}`).toBe(2);
      for (const flag of argv.filter((word) => word.startsWith('--'))) {
        expect(command.options.map((o) => o.long), phase).toContain(flag);
      }
    }
  });

  it('the term phase command installs or reports term through setup tools', () => {
    const entry = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'index.ts');
    const run = spawnSync('bun', [entry, ...PHASE_COMMANDS.term, '--dry-run', '--json'], {
      encoding: 'utf-8',
      env: { ...process.env, HOME: TEST_HOME },
      timeout: 30_000,
    });
    const rows = JSON.parse(run.stdout) as Array<{ tool: string }>;
    expect(rows.map((row) => row.tool)).toEqual(['term']);
  });

  it('starts the daemon on first setup / --force when daemon.enabled', async () => {
    const systemRepo = path.join(TEST_HOME, '.agents', '.system');
    fs.mkdirSync(systemRepo, { recursive: true });
    execFileSync('git', ['init', '--quiet'], { cwd: systemRepo });
    let starts = 0;
    await runSetup(new Command(), {
      force: true,
      systemRepo: false,
      suppressFooter: true,
      isDaemonEnabledFn: () => true,
      startDaemonFn: () => {
        starts += 1;
        return { pid: 99, method: 'detached' };
      },
    });
    expect(starts).toBe(1);
  });

  it('does not start the daemon on setup when daemon.enabled=false', async () => {
    const systemRepo = path.join(TEST_HOME, '.agents', '.system');
    fs.mkdirSync(systemRepo, { recursive: true });
    execFileSync('git', ['init', '--quiet'], { cwd: systemRepo });
    const hook = path.join(TEST_HOME, '.agents', 'hooks', '10-feed-publish.py');
    fs.rmSync(hook, { force: true });
    let starts = 0;
    await runSetup(new Command(), {
      force: true,
      systemRepo: false,
      suppressFooter: true,
      isDaemonEnabledFn: () => false,
      startDaemonFn: () => {
        starts += 1;
        return { pid: 99, method: 'detached' };
      },
    });
    expect(fs.statSync(hook).size).toBeGreaterThan(0);
    expect(starts).toBe(0);
  });

  it('does not start the daemon when re-entering the hub without --force', async () => {
    const systemRepo = path.join(TEST_HOME, '.agents', '.system');
    fs.mkdirSync(systemRepo, { recursive: true });
    execFileSync('git', ['init', '--quiet'], { cwd: systemRepo });
    let starts = 0;
    await runSetup(new Command(), {
      runHub: async () => {},
      startDaemonFn: () => {
        starts += 1;
        return { pid: 99, method: 'detached' };
      },
    });
    expect(starts).toBe(0);
  });

  it('re-enters the hub, runs a selected wizard seam, then refreshes status', async () => {
    const selected: string[] = [];
    let promptCount = 0;
    await runSetupHub({
      interactive: true,
      selectPhase: async () => (promptCount++ === 0 ? 'browser' : 'exit'),
      runPhase: async (phase) => { selected.push(phase); },
    });
    expect(selected).toEqual(['browser']);
    expect(promptCount).toBe(2);
  });

  it('is ready when the Browser CLI is installed and a default profile is configured', async () => {



    const { setConfigValue } = await import('../lib/device-config.js');
    const prevBin = process.env.BROWSER_BIN;
    process.env.BROWSER_BIN = process.execPath;
    try {
      const { _resetBrowserClientForTest } = await import('../lib/browser-client.js');
      _resetBrowserClientForTest();
      setConfigValue('browser.profile', 'work');
      const rows = await getSetupStatus();
      expect(rows.find((row) => row.phase === 'browser')).toMatchObject({ state: 'ready', detail: 'profile work' });
    } finally {
      if (prevBin === undefined) delete process.env.BROWSER_BIN;
      else process.env.BROWSER_BIN = prevBin;
      const { _resetBrowserClientForTest } = await import('../lib/browser-client.js');
      _resetBrowserClientForTest();
    }
  });

  it('outside a TTY prints status without prompting and exits nonzero only when core is missing', async () => {
    const systemRepo = path.join(TEST_HOME, '.agents', '.system');
    fs.mkdirSync(systemRepo, { recursive: true });
    execFileSync('git', ['init', '--quiet'], { cwd: systemRepo });
    let selected = false;
    try {
      expect((await getSetupStatus()).some((row) => row.phase !== 'core' && row.state === 'missing')).toBe(true);
      await runSetupHub({
        interactive: false,
        selectPhase: async () => { selected = true; return 'exit'; },
      });
      expect(selected).toBe(false);
      expect(process.exitCode).toBeUndefined();

      fs.rmSync(systemRepo, { recursive: true, force: true });
      await runSetupHub({ interactive: false });
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = undefined;
      fs.mkdirSync(systemRepo, { recursive: true });
      execFileSync('git', ['init', '--quiet'], { cwd: systemRepo });
    }
  });
});

describe('agents setup secrets', () => {




  it('no longer accepts the removed --backend/--policy wizard flags', async () => {
    const program = new Command();
    program.exitOverride();
    registerSetupCommand(program);

    await expect(
      program.parseAsync(['setup', 'secrets', '--backend', 'file'], { from: 'user' }),
    ).rejects.toThrow(/unknown option '--backend'/);
  });

  it('exits non-zero when the standalone `secrets` CLI is not installed and cannot be installed', async () => {
    const originalPath = process.env.PATH;
    const originalBin = process.env.SECRETS_BIN;
    const { _resetSecretsClientForTest } = await import('../lib/secrets-client.js');


    process.env.PATH = '';
    delete process.env.SECRETS_BIN;
    _resetSecretsClientForTest();
    process.exitCode = undefined;
    try {
      const program = new Command();
      program.exitOverride();
      registerSetupCommand(program);

      await program.parseAsync(['setup', 'secrets'], { from: 'user' });

      expect(process.exitCode).toBe(1);

      expect(
        fs.existsSync(path.join(TEST_HOME, '.agents', '.history', 'setup', 'secrets.json')),
      ).toBe(false);
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      if (originalBin === undefined) delete process.env.SECRETS_BIN;
      else process.env.SECRETS_BIN = originalBin;
      _resetSecretsClientForTest();
      process.exitCode = undefined;
    }
  });
});
