import { describe, expect, it } from 'vitest';
import {
  guardedHome,
  run,
  centralDoc,
  deviceDoc,
  addDevice,
} from './device-config-test-harness.js';

describe('devices config --fleet (fleet-wide defaults layer)', () => {
  it('writes central fleet.defaults.config and every device inherits it', () => {
    guardedHome();
    addDevice('mac-mini', 'muqsit@192.0.2.2');
    addDevice('zion', 'muqsit@192.0.2.1');

    const set = run(['devices', 'config', '--fleet', 'daemon.enabled', 'off']);
    expect(set.status, set.stderr).toBe(0);
    expect(set.stdout).toContain('daemon.enabled = false');

    const central = centralDoc();
    expect(central).toContain('defaults:');
    expect(central).toContain('daemonEnabled: false');
    expect(deviceDoc('mac-mini')).not.toContain('daemonEnabled');

    const self = JSON.parse(run(['devices', 'config', 'mac-mini', 'daemon.enabled', '--json']).stdout);
    expect(self).toEqual({ device: 'mac-mini', key: 'daemon.enabled', value: false, source: 'fleet' });
    const peer = run(['devices', 'config', 'zion', 'daemon.enabled', '--json']);
    expect(peer.status).toBe(1);
    expect(peer.stderr).toContain('machine-local');
  });

  it('a device value wins over the fleet default; unsetting falls back to it', () => {
    guardedHome();
    addDevice('mac-mini', 'muqsit@192.0.2.2');

    expect(run(['devices', 'config', '--fleet', 'agents.max-concurrent', '2']).status).toBe(0);
    expect(run(['devices', 'config', 'mac-mini', 'agents.max-concurrent', '4']).status).toBe(0);
    expect(JSON.parse(run(['devices', 'config', 'mac-mini', 'agents.max-concurrent', '--json']).stdout))
      .toEqual({ device: 'mac-mini', key: 'agents.max-concurrent', value: 4, source: 'device' });

    expect(run(['devices', 'config', 'mac-mini', 'agents.max-concurrent', '--unset']).status).toBe(0);
    expect(JSON.parse(run(['devices', 'config', 'mac-mini', 'agents.max-concurrent', '--json']).stdout))
      .toEqual({ device: 'mac-mini', key: 'agents.max-concurrent', value: 2, source: 'fleet' });

    expect(run(['devices', 'config', '--fleet', 'agents.max-concurrent', '--unset']).status).toBe(0);
    expect(JSON.parse(run(['devices', 'config', 'mac-mini', 'agents.max-concurrent', '--json']).stdout))
      .toEqual({ device: 'mac-mini', key: 'agents.max-concurrent', value: null, source: 'default' });
  });

  it('bare --fleet prints the defaults layer; user-scope keys reject --fleet', () => {
    guardedHome();
    expect(run(['devices', 'config', '--fleet', 'agents.max-concurrent', '2']).status).toBe(0);

    const bare = run(['devices', 'config', '--fleet']);
    expect(bare.status).toBe(0);
    expect(bare.stdout).toContain('Fleet-wide config defaults');
    expect(bare.stdout).toContain('agents.max-concurrent');

    const json = JSON.parse(run(['devices', 'config', '--fleet', '--json']).stdout);
    expect(json.fleet).toBe(true);
    expect(json.config['agents.max-concurrent']).toEqual({ value: 2, source: 'fleet' });

    const userScope = run(['devices', 'config', '--fleet', 'interactive.host', 'zion']);
    expect(userScope.status).toBe(1);
    expect(userScope.stderr).toContain('user-scope');
  });
});

describe('devices config <name> role', () => {
  it('a fleet-default worker role reaches a doc-less device, and the set reports the --device auto pool', () => {
    guardedHome();
    addDevice('mac-mini', 'muqsit@192.0.2.2');
    addDevice('yosemite-s0', 'muqsit@192.0.2.3');

    expect(run(['devices', 'config', '--fleet', 'role', 'worker']).status).toBe(0);

    const setRole = run(['devices', 'config', 'yosemite-s0', 'role', 'worker']);
    expect(setRole.status, setRole.stderr).toBe(0);
    expect(setRole.stdout).toMatch(/--device auto` now picks only from: .*mac-mini/);
    expect(setRole.stdout).toContain('yosemite-s0');
    expect(deviceDoc('yosemite-s0')).toContain('role: worker');

    const asJson = JSON.parse(run(['devices', 'config', 'yosemite-s0', 'role', '--json']).stdout);
    expect(asJson).toEqual({ device: 'yosemite-s0', key: 'role', value: 'worker', source: 'device' });

    const cleared = run(['devices', 'config', 'yosemite-s0', 'role', '--unset']);
    expect(cleared.status, cleared.stderr).toBe(0);
    expect(cleared.stdout).toContain('--device auto');
    expect(deviceDoc('yosemite-s0')).not.toContain('role: worker');

    const bad = run(['devices', 'config', 'yosemite-s0', 'role', 'boss']);
    expect(bad.status).toBe(1);
  });
});

describe('devices config <name> description (RUSH-3062 surface)', () => {
  it('sets, reads back, and unsets the one-line description', () => {
    guardedHome();
    addDevice('mac-mini', 'muqsit@192.0.2.2');

    const set = run(['devices', 'config', 'mac-mini', 'description', 'signing + notarize box']);
    expect(set.status, set.stderr).toBe(0);
    expect(set.stdout).toContain('description');
    expect(deviceDoc('mac-mini')).toContain('description: signing + notarize box');

    const viaConfig = JSON.parse(run(['devices', 'config', 'mac-mini', 'description', '--json']).stdout);
    expect(viaConfig).toEqual({ device: 'mac-mini', key: 'description', value: 'signing + notarize box', source: 'device' });

    expect(run(['devices', 'config', 'mac-mini', 'description', 'gpu', 'box', '-', 'cuda', '12.4']).status).toBe(0);
    expect(deviceDoc('mac-mini')).toContain('description: gpu box - cuda 12.4');

    const unset = run(['devices', 'config', 'mac-mini', 'description', '--unset']);
    expect(unset.status, unset.stderr).toBe(0);
    expect(deviceDoc('mac-mini')).not.toContain('description:');

    const unknown = run(['devices', 'config', 'zoin', 'description', 'nope']);
    expect(unknown.status).toBe(1);
    expect(unknown.stderr).toMatch(/Unknown device 'zoin'/);

    const tooLong = run(['devices', 'config', 'mac-mini', 'description', 'x'.repeat(81)]);
    expect(tooLong.status).toBe(1);
    expect(tooLong.stderr).toContain('at most 80 characters');
  });

  it('end-to-end: description + ignore reach both the human table and --json', () => {
    guardedHome();
    addDevice('mac-mini', 'muqsit@192.0.2.2');
    expect(run(['devices', 'config', 'mac-mini', 'description', 'signing box']).status).toBe(0);
    expect(run(['devices', 'ignore', 'old-laptop']).status).toBe(0);

    const json = run(['devices', 'list', '--json']);
    expect(json.status, json.stderr).toBe(0);
    const row = (JSON.parse(json.stdout) as Array<Record<string, any>>).find((r) => r.name === 'mac-mini');
    expect(row).toBeDefined();
    expect(row!.description).toBe('signing box');
    expect(row!.health.diskTotalBytes).toBeGreaterThan(0);
    expect(row!.health.diskFreeBytes).toBeGreaterThan(0);
    expect(row!.health.diskUsedPercent).toBeGreaterThanOrEqual(0);
    expect(row!.health.memTotalBytes).toBeGreaterThan(0);
    expect(row!.interactive).toBe(false);
    expect(row!.autoPool).toBeDefined();

    const list = run(['devices', 'list'], { COLUMNS: '200' });
    expect(list.status, list.stderr).toBe(0);
    const plain = list.stdout.replace(/\x1b\[[0-9;]*m/g, '');
    expect(plain).toMatch(/device\s+platform\s+spec\s+load\s+mem\s+disk\s+headroom/);
    expect(plain).toContain('signing box');
    expect(plain).toContain('disk free');
    expect(plain).toContain("1 ignored node not listed — 'agents devices list --ignored'");
    expect(plain).toMatch(/\d+c \d+(\.\d+)?[KMGTP] \d+(\.\d+)?[KMGTP]/);
  });
});
