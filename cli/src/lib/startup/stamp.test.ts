import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI_ROOT = path.resolve(HERE, '../../..');
const INDEX = path.join(CLI_ROOT, 'src/index.ts');
const VERSION = JSON.parse(fs.readFileSync(path.join(CLI_ROOT, 'package.json'), 'utf-8')).version as string;

let scratch: string | undefined;

afterEach(() => {
  if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
  scratch = undefined;
});

function home(options: { migrated?: boolean; latest?: string } = {}): string {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'startup-stamp-'));
  const agents = path.join(scratch, '.agents');
  fs.mkdirSync(path.join(agents, '.git'), { recursive: true });
  fs.mkdirSync(path.join(agents, '.system', '.git'), { recursive: true });
  fs.mkdirSync(path.join(agents, '.cache'), { recursive: true });
  if (options.migrated ?? true) fs.writeFileSync(path.join(agents, '.cache', '.migrated'), 'v22');
  fs.writeFileSync(
    path.join(agents, '.cache', '.update-check'),
    JSON.stringify({ lastCheck: Date.now(), latestVersion: options.latest ?? VERSION }),
  );
  return scratch;
}

function run(dir: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  const result = spawnSync(process.execPath, ['--import', 'tsx', INDEX, ...args], {
    cwd: CLI_ROOT,
    env: {
      ...process.env,
      HOME: dir,
      USERPROFILE: dir,
      AGENTS_SKIP_MIGRATION: '0',
      AGENTS_NO_AUTOPULL: '1',
      AGENTS_CLI_DISABLE_AUTO_UPDATE: '',
      AGENTS_DISABLE_EVENT_LOG: '1',
      AGENTS_DISABLE_PERF: '1',
      NODE_NO_WARNINGS: '1',
      ...env,
    },
    encoding: 'utf-8',
    timeout: 60_000,
  });
  return { status: result.status, stderr: result.stderr ?? '' };
}

function stamp(dir: string): Record<string, unknown> | null {
  const file = path.join(dir, '.agents', '.cache', 'startup-stamp.json');
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf-8')) : null;
}

describe('the startup stamp tells the Blood binary that startup work is done (PHNX-4818)', () => {
  it('a command that finished its startup work writes its version and start time, private to the user', () => {
    const dir = home();
    const before = Date.now();
    const { status, stderr } = run(dir, ['projects', 'list']);
    expect(status, stderr).toBe(0);
    const written = stamp(dir);
    expect(written?.version).toBe(VERSION);
    expect(written?.at as number).toBeGreaterThanOrEqual(before);
    expect(written?.at as number).toBeLessThanOrEqual(Date.now());
    expect(written?.healed).toBe(false);
    expect(fs.statSync(path.join(dir, '.agents', '.cache', 'startup-stamp.json')).mode & 0o777).toBe(0o600);
  });

  it.each([
    ['help', ['projects', '--help'], {}],
    ['version', ['--version'], {}],
    ['skipped migrations', ['projects', 'list'], { AGENTS_SKIP_MIGRATION: '1' }],
    ['skipped update check', ['projects', 'list'], { AGENTS_CLI_DISABLE_AUTO_UPDATE: '1' }],
  ])('%s writes no stamp', (_name, args, env) => {
    const dir = home();
    run(dir, args as string[], env as NodeJS.ProcessEnv);
    expect(stamp(dir)).toBeNull();
  });

  it('a pending upgrade notice writes no stamp, so every command keeps showing it', () => {
    const dir = home({ latest: '999.0.0' });
    const { stderr } = run(dir, ['projects', 'list']);
    expect(stderr).toContain('Update available');
    expect(stamp(dir)).toBeNull();
  });

  it('the run that migrates writes no stamp; the next one does', () => {
    const dir = home({ migrated: false });
    run(dir, ['projects', 'list']);
    expect(stamp(dir)).toBeNull();
    run(dir, ['projects', 'list']);
    expect(stamp(dir)?.version).toBe(VERSION);
  });

  it('names the actor only when this process resolved it, with the ssh client it was resolved for', () => {
    const dir = home();
    run(dir, ['projects', 'list'], { AGENTS_ACTOR: 'someone' });
    expect(stamp(dir)?.actor).toBeNull();
    run(dir, ['projects', 'list'], { AGENTS_ACTOR: undefined, SSH_CONNECTION: '192.0.2.7 50000 192.0.2.8 22' });
    expect((stamp(dir)?.actor as { ssh: string }).ssh).toBe('192.0.2.7');
  });
});
