import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const repoRoot = process.cwd();

function runAgents(home: string, args: string[], extraEnv: Record<string, string> = {}): string {
  const commandModule = path.join(repoRoot, 'src/commands/config.ts');
  const commander = path.join(repoRoot, 'node_modules/commander/index.js');
  const script = `import { Command } from ${JSON.stringify(commander)}; import { registerConfigCommand } from ${JSON.stringify(commandModule)}; const program = new Command(); registerConfigCommand(program); await program.parseAsync(${JSON.stringify(args)}, {from:'user'});`;
  return execFileSync('bun', ['-e', script], {
    cwd: home,
    env: {
      ...process.env,
      HOME: home,
      AGENTS_REAL_HOME: home,
      AGENTS_NO_AUTOPULL: '1',
      AGENTS_SKIP_MIGRATION: '1',
      AGENTS_CLI_DISABLE_AUTO_UPDATE: '1',
      ...extraEnv,
    },
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

describe('config command', () => {
  let home: string;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-config-test-'));
    fs.mkdirSync(path.join(home, '.agents'), { recursive: true });
    fs.mkdirSync(path.join(home, '.agents', '.system', '.git'), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('sets and gets a run model default', () => {
    const setOut = runAgents(home, ['config', 'set', 'run.claude@*.model', 'claude-opus-4-8']);
    expect(setOut).toContain('run.claude@*.model');
    expect(setOut).toContain('claude-opus-4-8');

    const yaml = fs.readFileSync(path.join(home, '.agents', 'agents.yaml'), 'utf-8');
    expect(yaml).toContain('run:');
    expect(yaml).toContain('claude:*');
    expect(yaml).toContain('model: claude-opus-4-8');

    const getOut = runAgents(home, ['config', 'get', 'run.claude@*.model']);
    expect(getOut).toContain('claude-opus-4-8');
  });

  it('sets and gets a tier override', () => {
    const setOut = runAgents(home, [
      'config',
      'set',
      'run.claude@*.tier.best',
      'claude-opus-4-8',
    ]);
    expect(setOut).toContain('run.claude@*.tier.best');

    const yaml = fs.readFileSync(path.join(home, '.agents', 'agents.yaml'), 'utf-8');
    expect(yaml).toContain('model:');
    expect(yaml).toContain('tiers:');
    expect(yaml).toContain('claude:*');
    expect(yaml).toContain('best: claude-opus-4-8');

    const getOut = runAgents(home, ['config', 'get', 'run.claude@*.tier.best']);
    expect(getOut).toContain('claude-opus-4-8');
  });

  it('stores a rules preset on the resolved installed version', () => {
    const version = '9.9.9';
    const binDir = path.join(home, '.agents', '.history', 'versions', 'claude', version, 'node_modules', '.bin');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, 'claude'), '#!/bin/sh\nexit 0\n');
    fs.chmodSync(path.join(binDir, 'claude'), 0o755);
    fs.mkdirSync(path.join(home, '.agents', '.system', 'rules', 'subrules'), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.agents', '.system', 'rules', 'rules.yaml'),
      'presets:\n  default:\n    subrules: [alpha]\n  alt:\n    subrules: [alpha]\n',
    );
    fs.writeFileSync(path.join(home, '.agents', '.system', 'rules', 'subrules', 'alpha.md'), 'ALPHA\n');
    fs.writeFileSync(path.join(home, '.agents', 'agents.yaml'), 'agents:\n  claude: 9.9.9\n');

    const setOut = runAgents(home, ['config', 'set', 'rules.claude@default.preset', 'alt']);
    expect(setOut).toContain('rules.claude@default.preset');

    const stored = fs.readFileSync(path.join(home, '.agents', '.history', 'version-resources.json'), 'utf-8');
    expect(stored).toContain('"rulesPreset": "alt"');
    expect(stored).toContain(version);

    const getOut = runAgents(home, ['config', 'get', 'rules.claude@9.9.9.preset']);
    expect(getOut).toContain('alt');
  });

  it('sets and gets the interactive host', () => {
    runAgents(home, ['config', 'set', 'interactive.host', 'zion']);
    const getOut = runAgents(home, ['config', 'get', 'interactive.host']);
    expect(getOut).toContain('zion');
  });

  it('sets, gets, and unsets the projects root', () => {
    const root = path.join(home, 'src', 'github.com', 'example');
    runAgents(home, ['config', 'set', 'project.root', root]);
    expect(runAgents(home, ['config', 'get', 'project.root'])).toContain('~/src/github.com/example');
    runAgents(home, ['config', 'unset', 'project.root']);
    expect(runAgents(home, ['config', 'get', 'project.root'])).toContain('(unset)');
  });

  it('sets and unsets the browser profile', () => {
    runAgents(home, ['config', 'set', 'browser.profile', 'work']);
    let getOut = runAgents(home, ['config', 'get', 'browser.profile']);
    expect(getOut).toContain('work');

    runAgents(home, ['config', 'unset', 'browser.profile']);
    getOut = runAgents(home, ['config', 'get', 'browser.profile']);
    expect(getOut).toContain('(unset)');
  });

  it('takes a padded browser or menu key as config get does', () => {
    expect(runAgents(home, ['config', 'set', 'browser.profile ', 'work'])).toContain('browser.profile  = "work"');
    expect(runAgents(home, ['config', 'set', ' menubar.enabled', 'off'])).toContain(' menubar.enabled = false');
    expect(runAgents(home, ['config', 'get', 'browser.profile'])).toContain('work');
    expect(runAgents(home, ['config', 'unset', 'browser.profile '])).toContain('Unset browser.profile ');
  });

  it('sets, gets and unsets browser.viewer WITHOUT touching browser.profile', () => {
    runAgents(home, ['config', 'set', 'browser.profile', 'comet-local']);
    runAgents(home, ['config', 'set', 'browser.viewer', 'reading']);

    expect(runAgents(home, ['config', 'get', 'browser.profile'])).toContain('comet-local');
    expect(runAgents(home, ['config', 'get', 'browser.viewer'])).toContain('reading');

    const listed = runAgents(home, ['config', 'list']);
    expect(listed).toContain('browser.profile');
    expect(listed).toContain('browser.viewer');

    runAgents(home, ['config', 'unset', 'browser.viewer']);
    expect(runAgents(home, ['config', 'get', 'browser.viewer'])).toContain('(unset)');
    expect(runAgents(home, ['config', 'get', 'browser.profile'])).toContain('comet-local');
  });

  it('sets, gets, lists and unsets the fleet browser hub (browser.device)', () => {
    runAgents(home, ['config', 'set', 'browser.device', 'mac-mini']);
    expect(runAgents(home, ['config', 'get', 'browser.device'])).toContain('mac-mini');

    expect(runAgents(home, ['config', 'list'])).toContain('browser.device');

    const yaml = fs.readFileSync(path.join(home, '.agents', 'agents.yaml'), 'utf-8');
    expect(yaml).toContain('defaultBrowserDevice');

    runAgents(home, ['config', 'unset', 'browser.device']);
    expect(runAgents(home, ['config', 'get', 'browser.device'])).toContain('(unset)');
  });

  it('sets, gets, lists (--json), and unsets an AGI Menu preference (user-scope, fleet-synced)', () => {
    runAgents(home, ['config', 'set', 'menubar.menu.workingRowsShown', '4']);
    expect(runAgents(home, ['config', 'get', 'menubar.menu.workingRowsShown'])).toContain('4');

    const yaml = fs.readFileSync(path.join(home, '.agents', 'agents.yaml'), 'utf-8');
    expect(yaml).toContain('menubarMenuWorkingRowsShown');

    const jsonOut = runAgents(home, ['config', 'list', '--json']);
    const parsed = JSON.parse(jsonOut) as Array<{ key: string; value: unknown; hint: string }>;
    const row = parsed.find((r) => r.key === 'menubar.menu.workingRowsShown');
    expect(row).toBeDefined();
    expect(row!.value).toBe(4);
    expect(typeof row!.hint).toBe('string');

    runAgents(home, ['config', 'unset', 'menubar.menu.workingRowsShown']);
    expect(runAgents(home, ['config', 'get', 'menubar.menu.workingRowsShown'])).toContain('(unset)');
    const after = JSON.parse(runAgents(home, ['config', 'list', '--json'])) as Array<{ key: string }>;
    expect(after.find((r) => r.key === 'menubar.menu.workingRowsShown')).toBeUndefined();
  });

  it('sets AGI Menu list preferences from comma or JSON input and lists them as arrays', () => {
    runAgents(home, ['config', 'set', 'menubar.menu.tabOrder', 'home, projects,sessions,inbox']);
    runAgents(home, ['config', 'set', 'menubar.menu.pinnedProjects', '["Rush","Ops, west"]']);
    runAgents(home, ['config', 'set', 'menubar.menu.groupTicketsByMilestone', 'on']);
    const rows = JSON.parse(runAgents(home, ['config', 'list', '--json'])) as Array<{ key: string; value: unknown }>;
    const value = (key: string) => rows.find((r) => r.key === key)?.value;
    expect(value('menubar.menu.tabOrder')).toEqual(['home', 'projects', 'sessions', 'inbox', 'goals', 'secrets', 'linear', 'github', 'accounts']);
    expect(value('menubar.menu.pinnedProjects')).toEqual(['Rush', 'Ops, west']);
    expect(value('menubar.menu.groupTicketsByMilestone')).toBe(true);

    expect(() => runAgents(home, ['config', 'set', 'menubar.menu.hiddenTabs', 'settings'])).toThrow(/not one of/);
    expect(() => runAgents(home, ['config', 'set', 'menubar.menu.pinnedProjects', '["Rush", 3]'])).toThrow(/JSON array of strings/);
    expect(() => runAgents(home, ['config', 'set', 'menubar.menu.tabOrder', 'home,projects'])).toThrow(/exactly once/);
  });

  it('round-trips the Goals preferences through set, get, and list (PHNX-4291)', () => {
    runAgents(home, ['config', 'set', 'menubar.menu.homeGoals', 'company,myDay']);
    runAgents(home, ['config', 'set', 'menubar.statusbar.goalCountdown', 'on']);
    expect(runAgents(home, ['config', 'get', 'menubar.menu.homeGoals'])).toContain('company');
    expect(runAgents(home, ['config', 'get', 'menubar.menu.homeGoals'])).toContain('myDay');
    expect(runAgents(home, ['config', 'get', 'menubar.statusbar.goalCountdown'])).toContain('true');
    const rows = JSON.parse(runAgents(home, ['config', 'list', '--json'])) as Array<{ key: string; value: unknown; hint: string }>;
    expect(rows.find((r) => r.key === 'menubar.menu.homeGoals')?.value).toEqual(['company', 'myDay']);
    const countdown = rows.find((r) => r.key === 'menubar.statusbar.goalCountdown');
    expect(countdown?.value).toBe(true);
    expect(countdown?.hint).toContain('config.menubarStatusbarGoalCountdown');

    expect(() => runAgents(home, ['config', 'set', 'menubar.menu.homeGoals', 'company,quarter'])).toThrow(/"quarter" is not one of/);
    expect(() => runAgents(home, ['config', 'set', 'menubar.menu.homeGoals', 'myDay,myDay'])).toThrow(/twice/);
    expect(() => runAgents(home, ['config', 'set', 'menubar.statusbar.goalCountdown', 'maybe'])).toThrow();
    runAgents(home, ['config', 'unset', 'menubar.statusbar.goalCountdown']);
    expect(runAgents(home, ['config', 'get', 'menubar.statusbar.goalCountdown'])).toContain('(unset)');
  });

  it('takes the round 5 Home, session and ticket preferences (PHNX-4326)', () => {
    runAgents(home, ['config', 'set', 'menubar.menu.homeSections', 'artifacts,company,-today']);
    runAgents(home, ['config', 'set', 'menubar.menu.sessionFilter', 'show=working,idle;which=tab;sort=idle;group=app']);
    runAgents(home, ['config', 'set', 'menubar.menu.artifactApps', 'markdown=com.vscodium,image=com.apple.Preview']);
    runAgents(home, ['config', 'set', 'menubar.menu.ticketSort', 'oldest']);
    runAgents(home, ['config', 'set', 'menubar.menu.ticketGroup', 'due']);
    const rows = JSON.parse(runAgents(home, ['config', 'list', '--json'])) as Array<{ key: string; value: unknown }>;
    const value = (key: string) => rows.find((r) => r.key === key)?.value;
    expect(value('menubar.menu.homeSections')).toEqual(['artifacts', 'company', '-today']);
    expect(value('menubar.menu.sessionFilter')).toBe('show=working,idle;which=tab;sort=idle;group=app');
    expect(value('menubar.menu.artifactApps')).toEqual(['markdown=com.vscodium', 'image=com.apple.Preview']);
    expect(value('menubar.menu.ticketSort')).toBe('oldest');
    expect(value('menubar.menu.ticketGroup')).toBe('due');

    expect(() => runAgents(home, ['config', 'set', 'menubar.menu.homeSections', 'company,inbox'])).toThrow(/"inbox" is not one of/);
    expect(() => runAgents(home, ['config', 'set', 'menubar.menu.homeSections', 'today,-today'])).toThrow(/twice/);
    expect(() => runAgents(home, ['config', 'set', 'menubar.menu.sessionFilter', 'show=working;mood=calm'])).toThrow(/"mood" is not one of/);
    expect(() => runAgents(home, ['config', 'set', 'menubar.menu.sessionFilter', 'show=working;sort=bogus'])).toThrow(/sort="bogus" is not one of/);
    expect(() => runAgents(home, ['config', 'set', 'menubar.menu.artifactApps', 'video=com.apple.QuickTimePlayerX'])).toThrow(/<kind>=<bundle id>/);
    expect(() => runAgents(home, ['config', 'set', 'menubar.menu.ticketSort', 'random'])).toThrow();
  });

  it('rejects an out-of-set AGI Menu enum value', () => {
    expect(() =>
      runAgents(home, ['config', 'set', 'menubar.menu.groupBy', 'sideways']),
    ).toThrow();
  });

  it('rejects a workingRowsShown outside 2..4', () => {
    expect(() => runAgents(home, ['config', 'set', 'menubar.menu.workingRowsShown', '7'])).toThrow();
  });

  it('sets and lists a device formFactor (shared, fleet-synced)', () => {
    const env = { AGENTS_SYNC_MACHINE_ID: 'testbox' };
    runAgents(home, ['config', 'set', 'devices.testbox.formFactor', 'laptop'], env);
    expect(runAgents(home, ['config', 'get', 'devices.testbox.formFactor'], env)).toContain('laptop');
    expect(runAgents(home, ['config', 'list'], env)).toContain('devices.testbox.formFactor');
  });

  it('rejects an unknown formFactor value', () => {
    const env = { AGENTS_SYNC_MACHINE_ID: 'testbox' };
    expect(() => runAgents(home, ['config', 'set', 'devices.testbox.formFactor', 'tablet'], env)).toThrow();
  });

  it('lists configured values', () => {
    runAgents(home, ['config', 'set', 'run.claude@*.model', 'best']);
    runAgents(home, ['config', 'set', 'run.claude@*.tier.best', 'claude-opus-4-8']);
    runAgents(home, ['config', 'set', 'interactive.host', 'zion']);

    const listOut = runAgents(home, ['config', 'list']);
    expect(listOut).toContain('run.claude@*.model');
    expect(listOut).toContain('best');
    expect(listOut).toContain('run.claude@*.tier.best');
    expect(listOut).toContain('claude-opus-4-8');
    expect(listOut).toContain('interactive.host');
    expect(listOut).toContain('zion');
  });

  it('unsets a run default', () => {
    runAgents(home, ['config', 'set', 'run.claude@*.model', 'best']);
    const unsetOut = runAgents(home, ['config', 'unset', 'run.claude@*.model']);
    expect(unsetOut).toContain('Unset');

    const getOut = runAgents(home, ['config', 'get', 'run.claude@*.model']);
    expect(getOut).toContain('(unset)');
  });

  it('lists a device-scope tmux.enabled after it is set', () => {
    const env = { AGENTS_SYNC_MACHINE_ID: 'testbox' };
    runAgents(home, ['config', 'set', 'devices.testbox.tmux', 'off'], env);

    const listOut = runAgents(home, ['config', 'list'], env);
    expect(listOut).toContain('devices.testbox.tmux');
    expect(listOut).toContain('false');

    const jsonOut = runAgents(home, ['config', 'list', '--json'], env);
    expect(jsonOut).toContain('devices.testbox.tmux');
  });

  it('lists browser.profile once for this machine', () => {
    runAgents(home, ['config', 'set', 'browser.profile', 'work']);
    const listOut = runAgents(home, ['config', 'list']);
    const matches = listOut.match(/browser\.profile/g) ?? [];
    expect(matches.length).toBe(1);
    expect(listOut).not.toMatch(/devices\.[\w-]+\.browser\.profile/);
  });

  it('rejects unknown keys', () => {
    expect(() => runAgents(home, ['config', 'get', 'foo.bar'])).toThrow(/Unknown config scope/);
  });

  it('rejects invalid run property', () => {
    expect(() => runAgents(home, ['config', 'set', 'run.claude@*.foo', 'x'])).toThrow(
      /Invalid run config key/,
    );
  });
});

describe('lead.account validation', () => {
  afterEach(async () => {
    const { updateMeta } = await import('../lib/state.js');
    updateMeta((meta) => ({ ...meta, accounts: { ...meta.accounts, native: {} } }));
  });

  it('accepts a Claude account this box knows and refuses any other name', async () => {
    const { updateMeta } = await import('../lib/state.js');
    const { parseLeadAccount } = await import('./config.js');
    updateMeta((meta) => ({
      ...meta,
      accounts: { ...meta.accounts, native: { 'id-1': { id: 'id-1', name: 'work', agent: 'claude' as const, identityKey: 'claude:user=1', scope: 'version' as const } } },
    }));
    expect(parseLeadAccount(' work ')).toBe('work');
    expect(() => parseLeadAccount('wrok')).toThrow(/lead.account 'wrok' is not a Claude account here. Known: work/);
  });
});
