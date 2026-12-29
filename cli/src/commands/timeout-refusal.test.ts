import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const INDEX = path.join(REPO_ROOT, 'src', 'index.ts');
const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});

function agents(args: string[]): { status: number | null; stderr: string; started: boolean } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-timeout-home-'));
  homes.push(home);
  const systemDir = path.join(home, '.agents', '.system');
  fs.mkdirSync(path.join(systemDir, '.git'), { recursive: true });
  fs.writeFileSync(path.join(systemDir, '.update-check'), JSON.stringify({ lastCheck: 4102444800000, latestVersion: '0.0.0' }));
  const binDir = path.join(home, 'bin');
  fs.mkdirSync(binDir);
  const marker = path.join(home, 'started');
  fs.writeFileSync(path.join(binDir, 'amp'), `#!/bin/sh\ntouch '${marker}'\n`);
  fs.chmodSync(path.join(binDir, 'amp'), 0o755);
  const r = spawnSync('bun', [INDEX, ...args], {
    encoding: 'utf-8',
    env: {
      ...process.env,
      HOME: home,
      PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
      AGENTS_NO_HEAL: '1',
      AGENTS_NO_TMUX: '1',
      AGENTS_NO_UPDATE_CHECK: '1',
      AGENTS_NO_USAGE_TRACK: '1',
      AGENTS_SKIP_MIGRATION: '1',
      AGENTS_EVENTS_PATH: path.join(home, '.agents', 'events.jsonl'),
    },
  });
  return { status: r.status, stderr: r.stderr ?? '', started: fs.existsSync(marker) };
}

describe.skipIf(process.platform === 'win32')('--timeout is refused before anything starts', () => {
  it('agents run refuses a value it cannot read and never starts the harness', () => {
    const r = agents(['run', 'amp', 'do the task', '--headless', '--timeout', '80x']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('Invalid --timeout "80x": use a positive duration up to 1w, such as 90s, 30m, 2h30m or 1d');
    expect(r.started).toBe(false);

    const remote = agents(['run', 'amp', 'do the task', '--device', 'nowhere-box', '--timeout', '80x']);
    expect(remote.status).toBe(1);
    expect(remote.stderr).toContain('Invalid --timeout "80x"');
  }, 30_000);

  it('agents cloud run refuses an unreadable value and a provider that would ignore it', () => {
    const bad = agents(['cloud', 'run', 'do the task', '--device', 'nowhere-box', '--timeout', '0']);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain('Invalid --timeout "0"');

    const ignored = agents(['cloud', 'run', 'do the task', '--provider', 'rush', '--timeout', '30m']);
    expect(ignored.status).toBe(1);
    expect(ignored.stderr).toContain('--timeout is applied only on your own machines (--provider host or --device); rush would run the task with no time limit.');
  }, 30_000);
});
