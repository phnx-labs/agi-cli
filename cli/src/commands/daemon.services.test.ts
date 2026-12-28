import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import {
  DAEMON_TESTS_SUPPORTED,
  makeHome,
  run,
  runAgents,
} from './daemon-test-harness.js';
import { DAEMON_SERVICE_IDS } from '../lib/daemon-services.js';

const describeDaemon = DAEMON_TESTS_SUPPORTED ? describe : describe.skip;

describeDaemon('agents daemon — service rows, broker, daemon.services.<id>', () => {
  it('--json reports a reachability-only secrets-broker probe', () => {
    const payload = JSON.parse(String(run(makeHome(), ['--json']).stdout));
    expect(payload.services.secretsBroker.reachable).toBe(false);
    expect(payload.services.secretsBroker.socketPath).toBeNull();
    expect(payload.services.browserIpc).toBeUndefined();
  });
  it('--json reports every registered service with health, live or inferred', () => {
    const payload = JSON.parse(String(run(makeHome(), ['--json']).stdout)) as {
      serviceRows: Array<{ id: string; enabled: boolean; state: string; supervised: boolean; consecutiveFailures: number }>;
    };
    expect(payload.serviceRows.length).toBe(DAEMON_SERVICE_IDS.length);
    const sessionIndex = payload.serviceRows.find((s) => s.id === 'session-index');
    expect(sessionIndex).toMatchObject({ enabled: true, state: 'stopped', supervised: false, consecutiveFailures: 0 });
  });
  it('the text view renders a state column for every registered service', () => {
    const res = run(makeHome(), []);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('Services');
    expect(res.stdout).toContain('session-index');
    expect(res.stdout).toContain('device-probe');
    expect(res.stdout).toContain('Hosted sockets');
  });
  it('config set daemon.services.<id> off writes services.yaml and the status and config list reflect it', () => {
    const home = makeHome();
    const disable = runAgents(home, ['config', 'set', 'daemon.services.device-probe', 'off']);
    expect(disable.status).toBe(0);
    const cfgPath = path.join(home, '.agents', 'daemon', 'services.yaml');
    expect(fs.readFileSync(cfgPath, 'utf-8')).toContain('device-probe: false');

    const rows = JSON.parse(String(run(home, ['--json']).stdout)).serviceRows as Array<{ id: string; enabled: boolean }>;
    expect(rows.find((s) => s.id === 'device-probe')!.enabled).toBe(false);
    expect(String(runAgents(home, ['config', 'list']).stdout)).toContain('daemon.services.device-probe');
  });
  it('config set daemon.services.<id> on and unset both turn the service back on', () => {
    const home = makeHome();
    const cfgPath = path.join(home, '.agents', 'daemon', 'services.yaml');
    expect(runAgents(home, ['config', 'set', 'daemon.services.device-probe', 'off']).status).toBe(0);
    expect(runAgents(home, ['config', 'set', 'daemon.services.device-probe', 'on']).status).toBe(0);
    expect(fs.readFileSync(cfgPath, 'utf-8')).toContain('device-probe: true');
    runAgents(home, ['config', 'set', 'daemon.services.device-probe', 'off']);
    expect(runAgents(home, ['config', 'unset', 'daemon.services.device-probe']).stdout).toContain('Unset daemon.services.device-probe');
    expect(fs.readFileSync(cfgPath, 'utf-8')).toContain('device-probe: true');
  });
  it('a services.yaml that does not parse leaves config list working and config unset daemon.logLevel repairs it', () => {
    const home = makeHome();
    const cfgPath = path.join(home, '.agents', 'daemon', 'services.yaml');
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    const broken = 'services:\n  device-probe: false\n  : [unclosed\n';
    fs.writeFileSync(cfgPath, broken);

    const list = runAgents(home, ['config', 'list', '--json']);
    expect(list.status, String(list.stderr)).toBe(0);
    expect(Array.isArray(JSON.parse(String(list.stdout)))).toBe(true);
    expect(String(list.stderr)).toContain('is not valid YAML');

    const repair = runAgents(home, ['config', 'unset', 'daemon.logLevel']);
    expect(repair.status, String(repair.stderr)).toBe(0);
    const kept = fs.readdirSync(path.dirname(cfgPath)).filter((f) => f.startsWith('services.yaml.broken-'));
    expect(kept).toHaveLength(1);
    expect(fs.readFileSync(path.join(path.dirname(cfgPath), kept[0]), 'utf-8')).toBe(broken);
    expect(String(runAgents(home, ['config', 'list']).stderr)).not.toContain('is not valid YAML');
  });
  it('a services value that is not a map of booleans is kept aside, not overwritten with defaults', () => {
    const home = makeHome();
    const cfgPath = path.join(home, '.agents', 'daemon', 'services.yaml');
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    const malformed = 'services: [device-probe]\nlogLevel: debug\n';
    fs.writeFileSync(cfgPath, malformed);
    expect(String(runAgents(home, ['config', 'list']).stderr)).toContain("'services' value that is not a mapping");
    const set = runAgents(home, ['config', 'set', 'daemon.services.feed-stream', 'off']);
    expect(set.status, String(set.stderr)).toBe(0);
    const kept = fs.readdirSync(path.dirname(cfgPath)).filter((f) => f.startsWith('services.yaml.broken-'));
    expect(kept).toHaveLength(1);
    expect(fs.readFileSync(path.join(path.dirname(cfgPath), kept[0]), 'utf-8')).toBe(malformed);
  });
  it('a partly invalid services map runs every service on its default, and says so', () => {
    const home = makeHome();
    const cfgPath = path.join(home, '.agents', 'daemon', 'services.yaml');
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    fs.writeFileSync(cfgPath, 'services:\n  session-index: false\n  device-probe: sometimes\n');
    const rows = (JSON.parse(String(run(home, ['--json']).stdout)) as { serviceRows: Array<{ id: string; enabled: boolean }> }).serviceRows;
    expect(rows.find((r) => r.id === 'session-index')?.enabled).toBe(true);
    expect(String(runAgents(home, ['config', 'list']).stderr)).toContain("non-boolean value for service 'device-probe'");
    fs.writeFileSync(cfgPath, 'services:\n');
    expect(String(runAgents(home, ['config', 'list']).stderr)).toContain("'services' value that is not a mapping");
  });
  it('an unreadable services.yaml is reported and never replaced', () => {
    if (process.getuid?.() === 0) return;
    const home = makeHome();
    const cfgPath = path.join(home, '.agents', 'daemon', 'services.yaml');
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    fs.writeFileSync(cfgPath, 'services:\n  device-probe: false\n');
    fs.chmodSync(cfgPath, 0o000);
    try {
      const listed = String(runAgents(home, ['config', 'list']).stderr);
      expect(listed).toContain('cannot be read');
      expect(listed).toContain('fix its permissions');
      expect(listed).not.toContain('config unset');
      const set = runAgents(home, ['config', 'set', 'daemon.services.feed-stream', 'off']);
      expect(set.status).not.toBe(0);
      expect(String(set.stderr)).toContain('fix its permissions');
      expect(fs.readdirSync(path.dirname(cfgPath)).filter((f) => f.startsWith('services.yaml'))).toEqual(['services.yaml']);
    } finally {
      fs.chmodSync(cfgPath, 0o644);
    }
  });
  it('config unset of a daemon key that was never set leaves services.yaml unwritten', () => {
    const home = makeHome();
    const cfgPath = path.join(home, '.agents', 'daemon', 'services.yaml');
    expect(runAgents(home, ['config', 'unset', 'daemon.services.device-probe']).stdout).toContain('No value set');
    expect(runAgents(home, ['config', 'unset', 'daemon.logLevel']).stdout).toContain('No value set');
    expect(fs.existsSync(cfgPath)).toBe(false);
  });
  it('config rejects an unknown daemon service id', () => {
    const res = runAgents(makeHome(), ['config', 'set', 'daemon.services.not-a-service', 'off']);
    expect(res.status).toBe(1);
    expect(String(res.stderr)).toContain("Unknown daemon service 'not-a-service'");
  });
});
