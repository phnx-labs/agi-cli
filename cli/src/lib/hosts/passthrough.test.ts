import { describe, it, expect, afterEach, vi } from 'vitest';
import { flagValue, maybeRunOnHost, summarizeViewInventory, passthroughSshOptions, runFleetPassthrough, buildPassthroughForwardedArgs,
  olderPeerHint, renderForwardDecision, retiredForwardMessage, OWN_HOST_COMMANDS } from './passthrough.js';
import { machineId } from '../session/sync/config.js';
import type { DeviceProfile, DeviceRegistry } from '../devices/registry.js';

function fakeDevice(name: string, platform: DeviceProfile['platform'], overrides?: Partial<DeviceProfile>): DeviceProfile {
  return {
    name,
    platform,
    shell: platform === 'windows' ? 'powershell' : 'posix',
    address: { via: 'tailscale', dnsName: `${name}.tail.ts.net` },
    auth: { method: 'key' },
    tailscale: { online: true, direct: true },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

function fakeRegistry(devices: DeviceProfile[]): DeviceRegistry {
  return Object.fromEntries(devices.map((d) => [d.name, d]));
}

it('pins the configured identity for --device passthrough streams', () => {
  expect(passthroughSshOptions({ name: 'win-mini', target: 'muqsit@win-mini', identityFile: '/keys/fleet' }, true)).toEqual({
    tty: true,
    multiplex: true,
    extraSshArgs: ['-i', '/keys/fleet', '-o', 'IdentitiesOnly=yes'],
  });
});

describe('buildPassthroughForwardedArgs — sync --status does not inherit --yes', () => {
  it('appends --yes to umbrella sync when non-interactive', () => {
    expect(buildPassthroughForwardedArgs('sync', ['sync', '--device', 'peer'], false)).toEqual(['sync', '--yes']);
  });

  it('does not append --yes to sync --status when non-interactive (RUSH-2864)', () => {
    expect(buildPassthroughForwardedArgs('sync', ['sync', '--status', '--device', 'peer'], false)).toEqual(['sync', '--status']);
    expect(buildPassthroughForwardedArgs('sync', ['sync', '--status', '--no-tty', '--device', 'peer'], false)).toEqual(['sync', '--status']);
    expect(buildPassthroughForwardedArgs('sync', ['sync', '-D', 'peer', '--status'], false)).toEqual(['sync', '--status']);
  });

  it('never hands an older peer a flag-first `sync status` with an inherited --yes', () => {
    expect(buildPassthroughForwardedArgs('sync', ['sync', '--json', '--device', 'peer', 'status'], false)).toEqual(['sync', '--json', 'status']);
  });

  it('keeps an explicit --yes on sync --status', () => {
    expect(buildPassthroughForwardedArgs('sync', ['sync', '--status', '--yes', '--device', 'peer'], false)).toEqual(['sync', '--status', '--yes']);
  });

  it('does not append --yes when interactive', () => {
    expect(buildPassthroughForwardedArgs('sync', ['sync', '--device', 'peer'], true)).toEqual(['sync']);
    expect(buildPassthroughForwardedArgs('sync', ['sync', '--status', '--device', 'peer'], true)).toEqual(['sync', '--status']);
  });
});

describe('olderPeerHint', () => {
  it('turns a peer refusing a newer spelling into a row that names agents upgrade', () => {
    expect(olderPeerHint("error: unknown option '--status'\n")).toBe(
      "error: unknown option '--status' (if this device runs an older agents-cli, run 'agents upgrade' there)",
    );
    expect(olderPeerHint('ssh: connect to host peer port 22: Connection refused')).toBeUndefined();
  });
});

describe('renderForwardDecision — read-only renders forward over a pipe, not a PTY (RUSH-3389)', () => {
  const tty = { isTTY: true, noTty: false, columns: 120, rows: 40 };

  it('chooses no PTY and forces color + geometry for view from a real terminal', () => {
    expect(renderForwardDecision('view', ['view', 'claude', '--device', 'yosemite-s0'], tty)).toEqual({
      noPty: true,
      env: { FORCE_COLOR: '1', COLUMNS: '120', LINES: '40' },
    });
  });

  it('drops FORCE_COLOR under --json so machine output is never tainted', () => {
    expect(renderForwardDecision('view', ['view', 'claude', '--device', 'x', '--json'], tty)).toEqual({
      noPty: true,
      env: { COLUMNS: '120', LINES: '40' },
    });
  });

  it('applies to the other pure renders too (inspect / insights / doctor)', () => {
    for (const cmd of ['inspect', 'insights', 'doctor']) {
      expect(renderForwardDecision(cmd, [cmd, '--device', 'x'], tty).noPty).toBe(true);
    }
  });

  it('keeps the PTY for view --prune (interactive confirm) but not with --yes/--dry-run', () => {
    expect(renderForwardDecision('view', ['view', '--prune', '--device', 'x'], tty).noPty).toBe(false);
    expect(renderForwardDecision('view', ['view', '--prune', '--yes', '--device', 'x'], tty).noPty).toBe(true);
    expect(renderForwardDecision('view', ['view', '--prune', '-y', '--device', 'x'], tty).noPty).toBe(true);
    expect(renderForwardDecision('view', ['view', '--prune', '--dry-run', '--device', 'x'], tty).noPty).toBe(true);
  });

  it('keeps the PTY for a routable NON-render command (teams) — pickers must survive', () => {
    expect(renderForwardDecision('teams', ['teams', 'status', '--device', 'x'], tty).noPty).toBe(false);
    expect(renderForwardDecision('config', ['config', '--device', 'x'], tty).noPty).toBe(false);
  });

  it('does nothing when there is no local terminal (already on the working pipe path)', () => {
    expect(renderForwardDecision('view', ['view', '--device', 'x'], { isTTY: false, noTty: false })).toEqual({ noPty: false });
    expect(renderForwardDecision('view', ['view', '--device', 'x'], { isTTY: true, noTty: true })).toEqual({ noPty: false });
  });

  it('omits COLUMNS/LINES when the terminal reports no geometry', () => {
    expect(renderForwardDecision('view', ['view', '--device', 'x'], { isTTY: true, noTty: false })).toEqual({
      noPty: true,
      env: { FORCE_COLOR: '1' },
    });
  });
});

describe('flagValue', () => {
  it('reads the space-separated long form', () => {
    expect(flagValue(['view', '--device', 'mac'], 'device', 'D')).toBe('mac');
  });
  it('reads the --device=value form', () => {
    expect(flagValue(['view', '--device=mac'], 'device', 'D')).toBe('mac');
  });
  it('reads the -D value and glued -Dmac forms', () => {
    expect(flagValue(['view', '-D', 'mac'], 'device', 'D')).toBe('mac');
    expect(flagValue(['view', '-Dmac'], 'device', 'D')).toBe('mac');
  });
  it('reads --remote-cwd (long-only, no short)', () => {
    expect(flagValue(['sync', '--remote-cwd', '/srv'], 'remote-cwd')).toBe('/srv');
  });
  it('returns undefined when absent', () => {
    expect(flagValue(['view', '--json'], 'device', 'D')).toBeUndefined();
  });
});

describe('maybeRunOnHost — local short-circuits (no SSH attempted)', () => {
  const originalArgv = process.argv.slice();

  afterEach(() => {
    delete process.env.AGENTS_SYNC_MACHINE_ID;
    process.argv = originalArgv.slice();
    process.exitCode = 0;
  });

  it('falls through for OWN_HOST commands (ps owns its --device)', async () => {
    expect(await maybeRunOnHost('ps', ['ps', '--device', 'mac'])).toBe(false);
  });

  it('refuses a removed spelling before it reaches a peer, and never reads an option value as one', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await maybeRunOnHost('sync', ['sync', '--device', 'peer', 'status', '--no-tty'])).toBe(true);
      expect(process.exitCode).toBe(1);
      expect(err.mock.calls.map((c) => String(c[0])).join('\n')).toContain("'agents sync status' was removed; use 'agents sync --status'.");
    } finally {
      err.mockRestore();
    }
    expect(retiredForwardMessage(['sync', '--device', 'peer', '--repo', 'status', 'claude'])).toBeUndefined();
  });

  it('leaves feed host lists to the command-level fleet aggregator', async () => {
    expect(await maybeRunOnHost('feed', ['feed', '--device', 'mac', '--json'])).toBe(false);
  });

  it('rejects --device on a non-routable, non-OWN_HOST group with a clear error (not unknown option)', async () => {
    process.env.AGENTS_SYNC_MACHINE_ID = 'mybox';
    expect(await maybeRunOnHost('setup', ['setup', '--device', 'mac'])).toBe(true);
    expect(process.exitCode).toBe(1);
  });

  it('falls through for an UNKNOWN command so commander reports it (RUSH-2022)', async () => {
    process.env.AGENTS_SYNC_MACHINE_ID = 'mybox';
    expect(await maybeRunOnHost('session', ['session', 'resume', '--device', 'mac'])).toBe(false);
    expect(process.exitCode).toBe(0);
    expect(await maybeRunOnHost('zzzznotacommand', ['zzzznotacommand', '--device', 'mac'])).toBe(false);
    expect(process.exitCode).toBe(0);
  });

  it('still rejects --device on a REAL command that has no remote semantics', async () => {
    process.env.AGENTS_SYNC_MACHINE_ID = 'mybox';
    expect(await maybeRunOnHost('menubar', ['menubar', '--device', 'mac'])).toBe(true);
    expect(process.exitCode).toBe(1);
  });

  it('returns false when no --device is given', async () => {
    expect(await maybeRunOnHost('view', ['view', 'claude'])).toBe(false);
  });

  it('returns false when no routing flag is given', async () => {
    expect(await maybeRunOnHost('message', ['message', 'abc', 'hi'])).toBe(false);
  });

  it('returns false when --device names this very machine (runs locally instead)', async () => {
    process.env.AGENTS_SYNC_MACHINE_ID = 'mybox';
    expect(machineId()).toBe('mybox');
    process.argv = ['node', 'agents', 'view', '--device', 'mybox'];
    expect(await maybeRunOnHost('view', ['view', '--device', 'mybox'])).toBe(false);
    expect(process.argv).toEqual(['node', 'agents', 'view']);
    process.argv = ['node', 'agents', 'view', '--device', 'MyBox'];
    expect(await maybeRunOnHost('view', ['view', '--device', 'MyBox'])).toBe(false);
  });

  it('short-circuits to a local run when --device names this machine (no SSH to itself)', async () => {
    process.env.AGENTS_SYNC_MACHINE_ID = 'mybox';
    process.argv = ['node', 'agents', 'send', 'hi', '--device', 'mybox'];
    expect(await maybeRunOnHost('send', ['send', 'hi', '--device', 'mybox'])).toBe(false);
    expect(process.argv).toEqual(['node', 'agents', 'send', 'hi']);
    process.argv = ['node', 'agents', 'send', 'hi', '--device=mybox'];
    expect(await maybeRunOnHost('send', ['send', 'hi', '--device=mybox'])).toBe(false);
  });

  it('resolves `auto` to a local pick and runs locally, not a self-SSH (RUSH-2185)', async () => {
    process.env.AGENTS_SYNC_MACHINE_ID = 'auto-passthrough-test-box';
    process.argv = ['node', 'agents', 'view', '--device', 'auto'];
    expect(await maybeRunOnHost('view', ['view', '--device', 'auto'])).toBe(false);
    expect(process.argv).toEqual(['node', 'agents', 'view']);
  });

  it('routes repos --device to a non-self target (the RUSH-1691 repro path)', async () => {
    process.env.AGENTS_SYNC_MACHINE_ID = 'mybox';
    const cmd = 'repos';
    const result = await maybeRunOnHost(cmd, [cmd, 'list', '--device', '--evil']);
    expect(result).toBe(true);
    expect(process.exitCode).toBeGreaterThan(0);
    process.exitCode = 0;
  });

  it('falls through for OWN_HOST multi-host aggregators (feed handles --device itself)', async () => {
    process.env.AGENTS_SYNC_MACHINE_ID = 'mybox';
    expect(await maybeRunOnHost('feed', ['feed', '--device', 'a', '--json'])).toBe(false);
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('bails on a non-all --devices list (fan-out)', async () => {
    process.env.AGENTS_SYNC_MACHINE_ID = 'mybox';
    expect(await maybeRunOnHost('list', ['list', '--device', '--evil', '--devices'])).toBe(false);
  });

  it('bails on --hosts (fan-out)', async () => {
    process.env.AGENTS_SYNC_MACHINE_ID = 'mybox';
    expect(await maybeRunOnHost('list', ['list', '--device', '--evil', '--hosts'])).toBe(false);
  });

  it('rejects --device all on a non-routable command with a clear error', async () => {
    process.env.AGENTS_SYNC_MACHINE_ID = 'mybox';
    const result = await maybeRunOnHost('setup', ['setup', '--device', 'all']);
    expect(result).toBe(true);
    expect(process.exitCode).toBe(1);
  });
});

describe('maybeRunOnHost — fleet `all` sentinel (injected runners)', () => {
  const originalArgv = process.argv.slice();
  const logs: string[] = [];
  const originalLog = console.log;

  afterEach(() => {
    delete process.env.AGENTS_SYNC_MACHINE_ID;
    process.argv = originalArgv.slice();
    process.exitCode = 0;
    logs.length = 0;
    console.log = originalLog;
  });

  function captureLogs() {
    console.log = (...args: unknown[]) => logs.push(args.join(' '));
  }

  function makeRunner(responses: Record<string, { code: number | null; stdout: string; stderr: string }>) {
    return (device: DeviceProfile, cmd: string[]) => {
      const key = cmd.slice(0, 2).join(' ');
      const hit = responses[`${device.name}:${key}`] ?? responses[device.name] ?? { code: 0, stdout: '[]', stderr: '' };
      return hit;
    };
  }

  function makeLocalRunner(response: { code: number | null; stdout: string; stderr: string } = { code: 0, stdout: '[]', stderr: '' }) {
    return () => response;
  }

  it('fans out view across every device with --device all', async () => {
    process.env.AGENTS_SYNC_MACHINE_ID = 'zion';
    captureLogs();
    const registry = fakeRegistry([
      fakeDevice('zion', 'macos'),
      fakeDevice('mac-mini', 'macos'),
      fakeDevice('yosemite-s0', 'linux'),
    ]);
    const runner = makeRunner({
      'mac-mini:agents view': { code: 0, stdout: JSON.stringify([{ agent: 'kimi', versions: [{ version: '0.4.2', isDefault: true, signedIn: true, email: 'trp.so' }] }]), stderr: '' },
      'yosemite-s0:agents view': { code: 0, stdout: JSON.stringify([{ agent: 'kimi', versions: [{ version: '0.4.1', isDefault: true, signedIn: true, email: 'trp.so' }] }]), stderr: '' },
    });
    const localRunner = makeLocalRunner({
      code: 0,
      stdout: JSON.stringify([{ agent: 'kimi', versions: [{ version: '0.4.3', isDefault: true, signedIn: true, email: 'trp.so' }] }]),
      stderr: '',
    });

    const result = await maybeRunOnHost('view', ['view', 'kimi', '--device', 'all'], {
      self: 'zion',
      loadDevices: async () => registry,
      runner,
      localRunner,
    });

    expect(result).toBe(true);
    const output = logs.join('\n');
    expect(output).toContain('view kimi');
    expect(output).toContain('macOS');
    expect(output).toContain('Linux');
    expect(output).toContain('zion');
    expect(output).toContain('mac-mini');
    expect(output).toContain('yosemite-s0');
    expect(output).toContain('← this machine');
  });

  it('fans out with --devices all and --hosts all too', async () => {
    process.env.AGENTS_SYNC_MACHINE_ID = 'zion';
    captureLogs();
    const registry = fakeRegistry([fakeDevice('mac-mini', 'macos')]);
    const runner = makeRunner({ 'mac-mini:agents view': { code: 0, stdout: '[]', stderr: '' } });

    for (const flag of ['--devices all', '--hosts all']) {
      logs.length = 0;
      const [f, v] = flag.split(' ');
      const result = await maybeRunOnHost('view', ['view', f, v], {
        self: 'zion',
        loadDevices: async () => registry,
        runner,
        localRunner: makeLocalRunner(),
      });
      expect(result).toBe(true);
      expect(logs.join('\n')).toContain('mac-mini');
    }
  });

  it('renders offline / no-address devices as skipped rows, never a hang', async () => {
    process.env.AGENTS_SYNC_MACHINE_ID = 'zion';
    captureLogs();
    const registry = fakeRegistry([
      fakeDevice('zion', 'macos', { tailscale: { online: true, direct: true } }),
      fakeDevice('pinnacles', 'macos', { tailscale: { online: false, direct: false } }),
      fakeDevice('headless', 'linux', { address: { via: 'manual' } }),
    ]);

    const result = await maybeRunOnHost('view', ['view', 'kimi', '--device', 'all'], {
      self: 'zion',
      loadDevices: async () => registry,
      runner: makeRunner({}),
      localRunner: makeLocalRunner({ code: 0, stdout: '[]', stderr: '' }),
    });

    expect(result).toBe(true);
    const output = logs.join('\n');
    expect(output).toContain('pinnacles');
    expect(output).toContain('headless');
    expect(output).toMatch(/offline|no address/);
  });

  it('emits a device-keyed JSON object under --json', async () => {
    process.env.AGENTS_SYNC_MACHINE_ID = 'zion';
    captureLogs();
    const registry = fakeRegistry([fakeDevice('zion', 'macos'), fakeDevice('mac-mini', 'macos')]);
    const remotePayload = { agent: 'kimi', versions: [{ version: '0.4.2', isDefault: true, signedIn: false, email: null }], profiles: [] };
    const runner = makeRunner({ 'mac-mini:agents view': { code: 0, stdout: JSON.stringify(remotePayload), stderr: '' } });

    const result = await maybeRunOnHost('view', ['view', 'kimi', '--device', 'all', '--json'], {
      self: 'zion',
      loadDevices: async () => registry,
      runner,
      localRunner: makeLocalRunner({ code: 0, stdout: '[]', stderr: '' }),
    });

    expect(result).toBe(true);
    const parsed = JSON.parse(logs[0]);
    expect(parsed['mac-mini']).toEqual(remotePayload);
    expect(parsed.zion).toEqual([]);
  });

  it('still bails on non-all --devices', async () => {
    process.env.AGENTS_SYNC_MACHINE_ID = 'mybox';
    expect(await maybeRunOnHost('view', ['view', '--devices', 'mac1,mac2'])).toBe(false);
  });
});

describe('runFleetPassthrough — direct unit tests', () => {
  const logs: string[] = [];
  const originalLog = console.log;

  afterEach(() => {
    logs.length = 0;
    console.log = originalLog;
    process.exitCode = 0;
    delete process.env.AGENTS_SYNC_MACHINE_ID;
  });

  it('uses the output summarizer for insights output command', async () => {
    console.log = (...args: unknown[]) => logs.push(args.join(' '));
    const registry = fakeRegistry([fakeDevice('mac-mini', 'macos')]);
    const runner = (_device: DeviceProfile, cmd: string[]) => {
      if (cmd[1] === 'insights' && cmd[2] === 'output') {
        return {
          code: 0,
          stdout: JSON.stringify({
            machine: 'mac-mini',
            pricingVersion: '2026-01',
            since: '7d',
            burn: { costUsd: 12.5, outputTokens: 3400, tokenCount: 12000, sessionCount: 5, durationMs: 360000 },
            output: { commits: 3, commitShas: [], prsOpened: 0, prsMerged: 0, reposScanned: 2, ghAvailable: true, authors: [], logins: [] },
            breakdown: { by: 'agent', rows: [] },
            uncostedAgents: [],
          }),
          stderr: '',
        };
      }
      return { code: 1, stdout: '', stderr: 'unexpected' };
    };

    await runFleetPassthrough(
      'insights',
      ['insights', 'output', '--device', 'all'],
      {},
      {
        self: 'zion',
        loadDevices: async () => registry,
        runner,
        localRunner: () => ({ code: 0, stdout: '{}', stderr: '' }),
      },
    );

    const output = logs.join('\n');
    expect(output).toContain('mac-mini');
    expect(output).toContain('$12.50 burned');
    expect(output).toContain('3.4K output tokens');
  });

  it('uses the sync summarizer for sync command', async () => {
    console.log = (...args: unknown[]) => logs.push(args.join(' '));
    const registry = fakeRegistry([fakeDevice('mac-mini', 'macos')]);
    const runner = (_device: DeviceProfile, cmd: string[]) => {
      if (cmd[1] === 'sync') {
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: false,
            mode: 'umbrella',
            reconciled: true,
            declined: ['Copilot@1.0.0: mcp: github: cannot write MCP config: copilot: schema not verified'],
          }),
          stderr: '',
        };
      }
      return { code: 1, stdout: '', stderr: 'unexpected' };
    };

    await runFleetPassthrough(
      'sync',
      ['sync', '--device', 'all'],
      {},
      {
        self: 'zion',
        loadDevices: async () => registry,
        runner,
        localRunner: () => ({ code: 0, stdout: '{}', stderr: '' }),
      },
    );

    const output = logs.join('\n');
    expect(output).toContain('mac-mini');
    expect(output).toContain('1 not written');
  });
});


describe('sync fan-out roster surfaces a refused write', () => {
  async function syncRoster(payload: unknown): Promise<string> {
    const captured: string[] = [];
    console.log = (...args: unknown[]) => captured.push(args.join(' '));
    const registry = fakeRegistry([fakeDevice('mac-mini', 'macos')]);
    await runFleetPassthrough(
      'sync',
      ['sync', '--device', 'all'],
      {},
      {
        self: 'zion',
        loadDevices: async () => registry,
        runner: (_d: DeviceProfile, cmd: string[]) =>
          cmd[1] === 'sync'
            ? { code: 0, stdout: JSON.stringify(payload), stderr: '' }
            : { code: 1, stdout: '', stderr: 'unexpected' },
        localRunner: () => ({ code: 0, stdout: '{}', stderr: '' }),
      },
    );
    return captured.join('\n');
  }

  it('reports the count for an umbrella payload', async () => {
    const out = await syncRoster({
      mode: 'umbrella',
      ok: false,
      declined: ['Copilot@1.0.0: mcp: github: cannot write MCP config: copilot: ...'],
    });
    expect(out).toContain('1 not written');
  });

  it('reports the count across versions for an agent-all payload', async () => {
    const out = await syncRoster({
      mode: 'agent-all',
      ok: false,
      versions: [
        { version: '1.0.0', declined: ['mcp: a: cannot write MCP config: copilot: ...'] },
        { version: '1.1.0', declined: ['mcp: b: cannot write MCP config: copilot: ...'] },
      ],
    });
    expect(out).toContain('2 not written');
  });

  it('stays ok when nothing was refused', async () => {
    expect(await syncRoster({ mode: 'umbrella', ok: true, declined: [] })).not.toContain('not written');
    expect(await syncRoster({ mode: 'agent-all', ok: true, versions: [{ declined: [] }] })).not.toContain('not written');
  });

  it('stays ok for a peer whose payload predates the field', async () => {
    expect(await syncRoster({ mode: 'umbrella', ok: true })).not.toContain('not written');
    expect(await syncRoster(null)).not.toContain('not written');
  });
});

describe('OWN_HOST_COMMANDS', () => {
  it('does NOT list view — `agents view --device <name>` still SSHes the whole command, not a --host rewrite', () => {
    expect(OWN_HOST_COMMANDS.has('view')).toBe(false);
  });
});

describe('summarizeViewInventory — `agents view --device all` per-harness readiness', () => {
  const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, '');

  it('names each installed harness with its version count and whether a run can start, from the peer view --json', () => {
    const text = strip(summarizeViewInventory([
      { agent: 'claude', versions: [{}, {}], runReady: { ready: true, reason: 'ready (work)', accounts: [{ name: 'work', ready: true }, { name: 'dev', ready: false, reason: 'rate_limited' }] } },
      { agent: 'kimi', versions: [{}], runReady: { ready: false, reason: 'all signed_out', accounts: [{ name: '0.29.0', ready: false }] } },
      { agent: 'amp', versions: [] },
    ]));
    const [head, ...rows] = text.split('\n');
    expect(head).toBe('3 versions · 1/2 harnesses ready');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatch(/claude\s+2 versions\s+ready work$/);
    expect(rows[1]).toMatch(/kimi\s+1 version\s+not ready: all signed_out$/);
  });

  it('says so when a peer predates runReady, and when nothing is installed', () => {
    expect(strip(summarizeViewInventory([{ agent: 'codex', versions: [{}] }]))).toContain('readiness unknown (older agents-cli)');
    expect(summarizeViewInventory([])).toBe('no agents installed');
  });
});
