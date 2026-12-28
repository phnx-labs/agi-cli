import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Command } from 'commander';

let home: string;

async function program(): Promise<Command> {
  vi.resetModules();
  const { registerVersionsCommands } = await import('./versions.js');
  const p = new Command();
  p.exitOverride();
  p.configureOutput({ writeOut: () => {}, writeErr: () => {} });
  registerVersionsCommands(p);
  return p;
}

async function run(args: string[]): Promise<{ out: string; err: string; exitCode: number | undefined }> {
  const out: string[] = [];
  const err: string[] = [];
  const logSpy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { out.push(String(a[0])); });
  const errSpy = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { err.push(String(a[0])); });
  process.exitCode = undefined;
  try {
    const p = await program();
    await p.parseAsync(['node', 'agents', ...args]);
    return { out: out.join('\n'), err: err.join('\n'), exitCode: process.exitCode };
  } finally {
    logSpy.mockRestore();
    errSpy.mockRestore();
    process.exitCode = undefined;
  }
}

async function expectFailure(args: string[], pattern: RegExp): Promise<void> {
  const result = await run(args);
  expect(result.err).toMatch(pattern);
  expect(result.err).not.toMatch(/\bat Command\b/);
  expect(result.exitCode).toBe(1);
}

describe('agents add --update', () => {
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-update-cmd-'));
    process.env.HOME = home;
  });

  afterEach(() => {
    delete process.env.HOME;
    fs.rmSync(home, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('rejects an unknown agent by name', async () => {
    await expectFailure(['add', '--update', 'notanagent'], /notanagent/);
  });

  it('takes the run-style <agent>#<account> selector and names an unknown account, not the agent (PHNX-4116)', async () => {
    await expectFailure(['add', '--update', 'claude#work'], /Unknown Claude account 'work'.*agents accounts list claude/);
    await expectFailure(['add', '--update', 'claude#'], /Select an account after #/);
    await expectFailure(['add', '--update', 'claude#work@2.0.65'], /before the account/);
  });

  it('rejects a bare @ with no installation', async () => {
    await expectFailure(['add', '--update', 'claude@'], /Missing installation/);
  });

  it('refuses a pinned --to for a harness whose installer takes no version', async () => {
    await expectFailure(['add', '--update', 'droid', '--to', '1.2.3'], /no pinnable releases/);
  });

  it('reports that nothing is installed rather than failing obscurely', async () => {
    await expectFailure(['add', '--update', 'claude@2.0.65'], /agents add claude\b/);
  });

  it('names the installations a bare update leaves untouched (PHNX-3940)', async () => {
    vi.resetModules();
    const { createInstallation, recordRelease } = await import('../lib/installations/index.js');
    const { markVersionIsolated } = await import('../lib/installations/versions.js');
    const { describeSkippedInstallations } = await import('./add-update.js');
    for (const label of ['main', '2.1.112', 'iso']) {
      fs.mkdirSync(path.join(home, '.agents', '.history', 'versions', 'claude', label, 'home'), { recursive: true });
      recordRelease(createInstallation('claude', label, label), label);
    }
    markVersionIsolated('claude', 'iso');
    const { resolveManagedInstallation } = await import('../lib/installations/index.js');
    const managed = resolveManagedInstallation('claude')!;
    expect(managed.label).toBe('main');

    const line = describeSkippedInstallations('claude', managed.id);
    expect(line).toContain('2 other Claude installations');
    expect(line).toContain('claude@2.1.112');
    expect(line).toContain('claude@iso');
    expect(line).not.toContain('claude@main');
    expect(line).toContain('agents add --update claude@<label>');
  });

  it('returns null when a bare update leaves nothing behind', async () => {
    vi.resetModules();
    const { createInstallation } = await import('../lib/installations/index.js');
    const { describeSkippedInstallations } = await import('./add-update.js');
    fs.mkdirSync(path.join(home, '.agents', '.history', 'versions', 'claude', 'main', 'home'), { recursive: true });
    const managed = createInstallation('claude', 'main', 'main');
    expect(describeSkippedInstallations('claude', managed.id)).toBeNull();
  });

  it('a bare target with no installations names the one managed install to create', async () => {
    await expectFailure(['add', '--update', 'claude'], /No managed Claude installation\. Install one with: agents add claude/);
  });

  it('a bare target ignores isolated copies — they are not the managed installation (PHNX-3940)', async () => {
    vi.resetModules();
    const { createInstallation } = await import('../lib/installations/index.js');
    const { markVersionIsolated } = await import('../lib/installations/versions.js');
    fs.mkdirSync(path.join(home, '.agents', '.history', 'versions', 'claude', '2.1.112', 'home'), { recursive: true });
    createInstallation('claude', '2.1.112', '2.1.112');
    markVersionIsolated('claude', '2.1.112');

    await expectFailure(['add', '--update', 'claude'], /No managed Claude installation/);
  });

  it('names both candidates when two installations share a release', async () => {
    vi.resetModules();
    const { createInstallation, recordRelease } = await import('../lib/installations/index.js');
    for (const label of ['1.0.0', '1.0.1']) {
      fs.mkdirSync(path.join(home, '.agents', '.history', 'versions', 'claude', label, 'home'), { recursive: true });
      recordRelease(createInstallation('claude', label, label), '2.1.220');
    }

    const result = await run(['add', '--update', 'claude@2.1.220']);
    expect(result.err).toContain('1.0.0 (release 2.1.220)');
    expect(result.err).toContain('1.0.1 (release 2.1.220)');
    expect(result.err).toContain('installation label');
    expect(result.exitCode).toBe(1);
  });

});
