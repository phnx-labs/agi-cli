import { machineId } from '../lib/machine-id.js';
import { describe, it, expect, afterEach, vi } from 'vitest';

import { launchForkSibling, runFork, type ForkDeps, type ForkSource } from './fork.js';

function capture(channel: 'log' | 'error') {
  const lines: string[] = [];
  const spy = vi.spyOn(console, channel).mockImplementation((...a: unknown[]) => {
    lines.push(a.map(String).join(' '));
  });
  return { get text() { return lines.join('\n'); }, restore: () => spy.mockRestore() };
}

type Source = Omit<ForkSource['session'], 'machine'> & { machine?: string };

function found(session: Source, digest: ForkSource['digest'] | null): ForkSource {
  return { session: { ...session, machine: session.machine ?? machineId() }, digest: digest ?? undefined };
}

function fakeDeps(source: ForkSource | { errorLines: string[] }): { deps: ForkDeps; launched: string[][] } {
  const launched: string[][] = [];
  return {
    launched,
    deps: {
      resolveSource: async () => source,
      launch: (sub) => { launched.push(sub); return { status: 0 }; },
    },
  };
}

afterEach(() => { process.exitCode = 0; });

describe('agents sessions fork (recap-seeded sibling)', () => {
  it('resolves the source and launches a same-harness sibling seeded with a recap', async () => {
    const src = {
      id: '11111111-2222-3333-4444-555555555555', shortId: '11111111', agent: 'claude',
      cwd: '/home/u/prix', ticketId: 'PHNX-3397', machine: 'fixture-box-a', label: 'Prix Evals',
    };
    const { deps, launched } = fakeDeps(found(src, { lastAssistant: 'insight widgets need gaps closed', changes: { created: 2, modified: 1, deleted: 0 } }));

    const err = capture('error');
    await runFork(src.id, {}, deps);
    err.restore();

    expect(launched).toHaveLength(1);
    const [args] = launched;
    expect(args[0]).toBe('run');
    expect(args[1]).toBe('claude');
    expect(args).toContain('-i');
    expect(args.slice(args.indexOf('--strategy'))).toEqual(expect.arrayContaining(['--strategy', 'balanced']));
    const recap = args[2];
    expect(recap).toContain('Catch up on a prior claude session ("Prix Evals")');
    expect(recap).toContain('insight widgets need gaps closed');
    expect(recap).toContain('sessions 11111111-2222-3333-4444-555555555555 --markdown');
    expect(args, 'an unnamed fork is titled after its source by the row, never pinned to "fork of …"').not.toContain('--name');
    expect(args).not.toContain('--cwd');
  });

  it('exits 1 and names the OS error when the real launcher cannot start the sibling', async () => {
    const label = 'x'.repeat(3 * 1024 * 1024);
    const src = { id: '11111111-bbbb-3333-4444-555555555555', shortId: '11111111', agent: 'claude', cwd: '/home/u/prix', machine: 'fixture-box-a', label };
    const deps: ForkDeps = { resolveSource: async () => found(src, null), launch: launchForkSibling };
    const err = capture('error');
    await runFork(src.id, {}, deps);
    err.restore();
    expect(process.exitCode).toBe(1);
    expect(err.text).toContain('Could not start the fork: spawnSync');
    expect(err.text).toContain('E2BIG');
  });

  it('starts the sibling in the source cwd, and reads the source without --host, only on the machine that holds it', async () => {
    const remote = { id: '11111111-aaaa-3333-4444-555555555555', shortId: '11111111', agent: 'claude', cwd: '/home/u/prix', machine: 'fixture-box-b', label: 'x' };
    const onDevice = fakeDeps(found(remote, null));
    await runFork(remote.id, { device: 'fixture-box-b' }, onDevice.deps);
    expect(onDevice.launched[0][onDevice.launched[0].indexOf('--cwd') + 1]).toBe('/home/u/prix');
    expect(onDevice.launched[0][2]).not.toContain('--host');

    const elsewhere = fakeDeps(found(remote, null));
    await runFork(remote.id, { device: 'fixture-box-a' }, elsewhere.deps);
    expect(elsewhere.launched[0]).not.toContain('--cwd');
    expect(elsewhere.launched[0][2]).toContain('--markdown --host fixture-box-b`');

    const local = { ...remote, machine: undefined };
    const here = fakeDeps(found(local, null));
    await runFork(remote.id, {}, here.deps);
    expect(here.launched[0][here.launched[0].indexOf('--cwd') + 1]).toBe('/home/u/prix');
    expect(here.launched[0][2]).not.toContain('--host');

    const toOtherBox = fakeDeps(found(local, null));
    await runFork(remote.id, { device: 'fixture-box-a' }, toOtherBox.deps);
    expect(toOtherBox.launched[0]).not.toContain('--cwd');
    expect(toOtherBox.launched[0][2]).toContain(`--markdown --host ${machineId()}\``);
  });

  it('forks a CROSS-DEVICE, non-claude source where the old transcript copy threw "transcript not found"', async () => {
    const src = { id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', shortId: 'aaaaaaaa', agent: 'codex', cwd: '/w', machine: 'fixture-box-c', label: 'remote codex' };
    const { deps, launched } = fakeDeps(found(src, { lastAssistant: 'done step 1', changes: { created: 0, modified: 0, deleted: 0 } }));

    await runFork('aaaaaaaa', {}, deps);

    expect(process.exitCode ?? 0).toBe(0);
    expect(launched[0][1]).toBe('codex');
    expect(launched[0][2]).toContain('Source session aaaaaaaa on fixture-box-c');
  });

  it('honors --name and --device on the launched sibling', async () => {
    const src = { id: 'cccccccc-1111-2222-3333-444444444444', shortId: 'cccccccc', agent: 'claude', label: 'x' };
    const { deps, launched } = fakeDeps(found(src, null));

    await runFork('cccccccc', { name: 'try redis instead', device: 'auto' }, deps);

    const [args] = launched;
    expect(args.slice(args.indexOf('--name'))).toEqual(expect.arrayContaining(['--name', 'try redis instead']));
    expect(args.slice(args.indexOf('--device'))).toEqual(expect.arrayContaining(['--device', 'auto']));
  });

  it("names the recap after the source's topic, not Claude's <folder>-<n> placeholder", async () => {
    const src = { id: 'eeeeeeee-1111-2222-3333-444444444444', shortId: 'eeeeeeee', agent: 'claude', cwd: '/home/u/agents', label: 'agents-92', topic: 'ship the recap row' };
    const { deps, launched } = fakeDeps(found(src, null));

    await runFork('eeeeeeee', {}, deps);

    expect(launched[0][2]).toContain('Catch up on a prior claude session ("ship the recap row")');
  });

  it('falls back to the source topic (not the raw short id) when it has no explicit label', async () => {
    const src = { id: 'dddddddd-1111-2222-3333-444444444444', shortId: 'dddddddd', agent: 'claude', topic: 'wire up the evals console' };
    const { deps, launched } = fakeDeps(found(src, null));

    await runFork('dddddddd', {}, deps);

    const [args] = launched;
    expect(args[2]).toContain('wire up the evals console');
    expect(args[2]).not.toContain('("dddddddd")');
  });

  it('rejects --device + --terminal up front, before launching anything', async () => {
    const src = { id: 'ffffffff-1111-2222-3333-444444444444', shortId: 'ffffffff', agent: 'claude', label: 'x' };
    const { deps, launched } = fakeDeps(found(src, null));

    const err = capture('error');
    await runFork('ffffffff', { device: 'auto', terminal: true }, deps);
    err.restore();

    expect(process.exitCode).toBe(1);
    expect(err.text).toContain('cannot combine');
    expect(launched).toHaveLength(0);
  });

  it('forwards --terminal so the sibling opens in a fresh tab', async () => {
    const src = { id: 'eeeeeeee-1111-2222-3333-444444444444', shortId: 'eeeeeeee', agent: 'claude', label: 'x' };
    const { deps, launched } = fakeDeps(found(src, null));

    await runFork('eeeeeeee', { terminal: true }, deps);
    expect(launched[0]).toContain('--terminal');

    launched.length = 0;
    await runFork('eeeeeeee', { terminal: 'ghostty' }, deps);
    const [args] = launched;
    expect(args.slice(args.indexOf('--terminal'))).toEqual(expect.arrayContaining(['--terminal', 'ghostty']));
  });

  it('propagates a resolution failure and never launches a context-less sibling', async () => {
    const { deps, launched } = fakeDeps({ errorLines: ['No session matching "does-not-exist-zzzz".'] });

    const err = capture('error');
    await runFork('does-not-exist-zzzz', {}, deps);
    err.restore();

    expect(process.exitCode).toBe(1);
    expect(err.text).toContain('No session matching "does-not-exist-zzzz".');
    expect(launched).toHaveLength(0);
  });
});
