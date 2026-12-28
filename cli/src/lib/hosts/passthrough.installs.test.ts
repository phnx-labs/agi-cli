import { afterEach, beforeEach, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';

let home: string;
const modulePath = path.resolve(import.meta.dirname, 'passthrough.ts');
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'installs-peer-'));
  fs.mkdirSync(path.join(home, 'bin'));
  fs.writeFileSync(path.join(home, 'bin/ssh'), `#!/bin/sh
printf '%s\\n' "$*" >> "$HOME/calls"
case "$*" in
  *--help*)
    if [ "$FIXTURE_OLD_PEER" = 1 ]; then printf 'Usage: agents\\n'; else printf '%s\\n' '--update --import --restore --fix budget. daemon.'; fi ;;
  *) printf '{}\\n' ;;
esac
`, { mode: 0o755 });
  const devices = path.join(home, 'devices');
  fs.mkdirSync(devices);
  fs.writeFileSync(path.join(devices, 'registry.json'), JSON.stringify({ peer: {
    name: 'peer', platform: 'linux', shell: 'posix', address: { via: 'manual', dnsName: 'peer.example' }, auth: { method: 'key' },
    createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
  } }));
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

function run(args: string[], old: boolean, fleet = false) {
  const code = fleet
    ? `import { runFleetPassthrough } from ${JSON.stringify(modulePath)}; await runFleetPassthrough(${JSON.stringify(args[0])}, ${JSON.stringify([...args, '--device', 'all', '--json'])}, {}, {self:'self'});`
    : `import { streamAgentsOnHost } from ${JSON.stringify(modulePath)}; process.exitCode=streamAgentsOnHost({name:'peer',provider:'local',source:'inline',address:'peer.example'}, ${JSON.stringify(args)}, {remoteOs:'linux'});`;
  return spawnSync('bun', ['-e', code], {
    cwd: home, encoding: 'utf8', timeout: 20000,
    env: { ...process.env, HOME: home, AGENTS_REAL_HOME: home, AGENTS_DEVICES_DIR: path.join(home, 'devices'), AGENTS_SYNC_MACHINE_ID: 'self', PATH: `${path.join(home, 'bin')}:${process.env.PATH}`, FIXTURE_OLD_PEER: old ? '1' : '0' },
  });
}

it('checks old peers before new installation modes and reports an upgrade without invoking the action', () => {
  for (const args of [['add', '--update'], ['add', '--import', 'codex'], ['remove', '--restore'], ['doctor', '--fix'], ['config', 'set', 'budget.per_day', '3'], ['config', 'set', 'daemon.enabled', 'off']]) {
    const result = run(args, true);
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain('peer: Run agents upgrade');
  }
  const calls = fs.readFileSync(path.join(home, 'calls'), 'utf8').trim().split('\n');
  expect(calls).toHaveLength(6);
  expect(calls.every((line) => line.includes('--help'))).toBe(true);
});

it('forwards supported modes and keeps fleet cleanup output separate from JSON aggregation', () => {
  const updated = run(['add', '--update', '--check', '--json'], false);
  expect(updated.status, updated.stderr).toBe(0);
  expect(JSON.parse(updated.stdout)).toEqual({});
  const cleanup = run(['doctor', '--fix', '--dry-run'], false, true);
  expect(cleanup.status, cleanup.stderr).toBe(0);
  expect(JSON.parse(cleanup.stdout)).toMatchObject({ peer: { output: '{}' } });
  const calls = fs.readFileSync(path.join(home, 'calls'), 'utf8').trim().split('\n');
  expect(calls).toHaveLength(4);
  expect(calls[1]).toContain('--update');
  expect(calls[3]).toContain('--dry-run');
  expect(calls[3]).not.toContain('--json');
  expect(calls[3]).not.toContain('--yes');
});

it('returns an upgrade error in the failed fleet row for an older peer', () => {
  const result = run(['remove', '--restore'], true, true);
  expect(result.status, result.stderr).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({ peer: { error: expect.stringContaining('Run agents upgrade') } });
  expect(fs.readFileSync(path.join(home, 'calls'), 'utf8').trim().split('\n')).toHaveLength(1);
});

it('probes a peer before forwarding a daemon config key, on one device and across the fleet', () => {
  const fleetOld = run(['config', 'set', 'daemon.services.device-probe', 'off'], true, true);
  expect(fleetOld.status, fleetOld.stderr).toBe(1);
  expect(JSON.parse(fleetOld.stdout)).toMatchObject({ peer: { error: expect.stringContaining('config daemon keys') } });
  const current = run(['config', 'set', 'daemon.logLevel', 'debug'], false);
  expect(current.status, current.stderr).toBe(0);
  const calls = fs.readFileSync(path.join(home, 'calls'), 'utf8').trim().split('\n');
  expect(calls).toHaveLength(3);
  expect(calls[2]).toContain('daemon.logLevel');
});
