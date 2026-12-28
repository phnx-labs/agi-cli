
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync, spawnSync } from 'child_process';
import { createRequire } from 'module';
import { pathToFileURL } from 'url';
import { startDetached } from './daemon.js';
import { DIST_ENTRY, REPO_ROOT, installKeychainHermeticity } from './daemon.test-fixture.js';

installKeychainHermeticity();

const TSX_IMPORT = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;

function agentsRaw(home: string, args: string[]) {
  return spawnSync('node', ['--import', TSX_IMPORT, path.join(REPO_ROOT, 'src', 'index.ts'), ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, HOME: home, AGENTS_SKIP_MIGRATION: '1', AGENTS_NO_AUTOPULL: '1', AGENTS_CLI_DISABLE_AUTO_UPDATE: '1' },
    encoding: 'utf-8',
    timeout: 30_000,
  });
}

function agents(home: string, args: string[]): string {
  const res = spawnSync('node', ['--import', TSX_IMPORT, path.join(REPO_ROOT, 'src', 'index.ts'), ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, HOME: home, AGENTS_SKIP_MIGRATION: '1', AGENTS_NO_AUTOPULL: '1', AGENTS_CLI_DISABLE_AUTO_UPDATE: '1' },
    encoding: 'utf-8',
    timeout: 30_000,
  });
  if (res.status !== 0) throw new Error(`agents ${args.join(' ')} exited ${res.status}: ${res.stderr}`);
  return res.stdout;
}

function freshHome(): string {
  const tmpRoot = process.platform === 'win32' ? os.tmpdir() : '/tmp';
  const tmpHome = fs.mkdtempSync(path.join(tmpRoot, 'agd-svclive-'));
  const systemDir = path.join(tmpHome, '.agents', '.system');
  fs.mkdirSync(systemDir, { recursive: true });
  execFileSync('git', ['init', '-q', systemDir]);
  return tmpHome;
}

function killAndWait(pid: number): Promise<void> {
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  try {
    if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    else process.kill(pid, 'SIGKILL');
  } catch {  }
  return (async () => {
    for (let i = 0; i < 100 && alive(); i++) await new Promise((r) => setTimeout(r, 50));
  })();
}

async function waitFor(predicate: () => boolean, timeoutMs = 10_000, stepMs = 100): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return predicate();
}

describe('daemon.services.<id> and `daemon restart <id>` live path (integration: real daemon subprocess)', () => {
  it('config set and daemon restart <id> stop, start, and restart a supervised service without a daemon restart', async () => {
    if (!fs.existsSync(DIST_ENTRY)) execFileSync('npm', ['run', 'build'], { cwd: REPO_ROOT, stdio: 'ignore' });

    const tmpHome = freshHome();
    const servicesConfigDir = path.join(tmpHome, '.agents', 'daemon');
    const servicesConfigPath = path.join(servicesConfigDir, 'services.yaml');
    const actionsPath = path.join(servicesConfigDir, 'service-actions.json');
    fs.mkdirSync(servicesConfigDir, { recursive: true });

    const runtimeDir = path.join(tmpHome, '.agents', '.cache', 'helpers', 'daemon');
    const logPath = path.join(tmpHome, 'daemon-stdio.log');
    const daemonLog = path.join(runtimeDir, 'logs.jsonl');
    const healthPath = path.join(runtimeDir, 'health.json');
    const childEnv = { ...process.env, HOME: tmpHome };
    delete childEnv.CLAUDE_CODE_OAUTH_TOKEN;

    const { pid } = startDetached({ agentsBin: DIST_ENTRY, logPath, env: childEnv });
    expect(pid).toBeTruthy();
    if (!pid) throw new Error('daemon did not start');

    const readHealth = (): Record<string, { state?: string; consecutiveFailures?: number; lastOkAt?: string | null }> => {
      try { return JSON.parse(fs.readFileSync(healthPath, 'utf-8')); } catch { return {}; }
    };
    const readLog = (): string => { try { return fs.readFileSync(daemonLog, 'utf-8'); } catch { return ''; } };

    try {
      await waitFor(() => readHealth()['session-index']?.state === 'running');
      expect(readHealth()['session-index']?.state).toBe('running');

      expect(agents(tmpHome, ['config', 'set', 'daemon.services.session-index', 'off'])).toContain('Reload signal sent');
      await waitFor(() => readLog().includes(`Service 'session-index' stopped live (SIGHUP reload)`));
      expect(readLog()).toContain(`Service 'session-index' stopped live (SIGHUP reload)`);
      expect(readHealth()['session-index']?.state).toBe('stopped');

      expect(fs.readFileSync(servicesConfigPath, 'utf-8')).toContain('session-index: false');
      agents(tmpHome, ['config', 'set', 'daemon.services.session-index', 'on']);
      await waitFor(() => readLog().includes(`Service 'session-index' started live (SIGHUP reload)`));
      expect(readLog()).toContain(`Service 'session-index' started live (SIGHUP reload)`);
      expect(readHealth()['session-index']?.state).toBe('running');

      expect(agents(tmpHome, ['daemon', 'restart', 'session-index'])).toContain("Restart requested for 'session-index'");
      await waitFor(() => readLog().includes(`Service 'session-index' restarted live (SIGHUP reload)`));
      expect(readLog()).toContain(`Service 'session-index' restarted live (SIGHUP reload)`);
      expect(readHealth()['session-index']?.state).toBe('running');
      expect(fs.existsSync(actionsPath)).toBe(false);
    } finally {
      if (pid) await killAndWait(pid);
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  }, 30_000);

  it('a single-service restart needs a registered, enabled service on a daemon that reports its services', async () => {
    if (!fs.existsSync(DIST_ENTRY)) execFileSync('npm', ['run', 'build'], { cwd: REPO_ROOT, stdio: 'ignore' });
    const tmpHome = freshHome();
    const servicesConfigDir = path.join(tmpHome, '.agents', 'daemon');
    fs.mkdirSync(servicesConfigDir, { recursive: true });
    fs.writeFileSync(path.join(servicesConfigDir, 'services.yaml'), 'services:\n  device-probe: false\n');
    const runtimeDir = path.join(tmpHome, '.agents', '.cache', 'helpers', 'daemon');
    const childEnv = { ...process.env, HOME: tmpHome };
    delete childEnv.CLAUDE_CODE_OAUTH_TOKEN;
    const { pid } = startDetached({ agentsBin: DIST_ENTRY, logPath: path.join(tmpHome, 'daemon-stdio.log'), env: childEnv });
    if (!pid) throw new Error('daemon did not start');
    try {
      await waitFor(() => fs.existsSync(path.join(runtimeDir, 'registered-services.json')));
      const record = JSON.parse(fs.readFileSync(path.join(runtimeDir, 'registered-services.json'), 'utf-8')) as { pid: number; services: string[] };
      expect(record.pid).toBe(pid);
      expect(record.services).not.toContain('device-probe');
      expect(record.services).toContain('session-index');
      expect(record.services).toContain('state-dir-check');

      expect(agents(tmpHome, ['config', 'set', 'daemon.services.device-probe', 'on'])).toContain('device-probe was off when this daemon started, so it starts on the next restart');
      const restart = agentsRaw(tmpHome, ['daemon', 'restart', 'device-probe']);
      expect(restart.status).toBe(1);
      expect(restart.stderr).toContain("'device-probe' is not running in this daemon");
      expect(fs.existsSync(path.join(servicesConfigDir, 'service-actions.json'))).toBe(false);

      expect(agents(tmpHome, ['daemon', 'restart', 'state-dir-check'])).toContain("Restart requested for 'state-dir-check'");

      agents(tmpHome, ['config', 'set', 'daemon.services.session-index', 'off']);
      const offRestart = agentsRaw(tmpHome, ['daemon', 'restart', 'session-index']);
      expect(offRestart.status).toBe(1);
      expect(offRestart.stderr).toContain("'session-index' is off in the daemon config");

      agents(tmpHome, ['config', 'set', 'daemon.services.session-index', 'on']);
      fs.rmSync(path.join(runtimeDir, 'registered-services.json'));
      const unknownRestart = agentsRaw(tmpHome, ['daemon', 'restart', 'session-index']);
      expect(unknownRestart.status).toBe(1);
      expect(unknownRestart.stderr).toContain('does not report its services');
    } finally {
      await killAndWait(pid);
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  }, 30_000);
});
