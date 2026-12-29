import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';

const WORKER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'auto-pull-worker.ts');

let home: string | undefined;

afterEach(() => {
  if (home) fs.rmSync(home, { recursive: true, force: true });
  home = undefined;
});

function git(dir: string, ...args: string[]): void {
  execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { stdio: 'ignore' });
}

function userRepo(): { user: string; marker: string } {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-pull-worker-'));
  const user = path.join(home, '.agents');
  const remote = path.join(home, 'user.git');
  const other = path.join(home, 'other');
  git(home, 'init', '-q', '--bare', '-b', 'main', remote);
  fs.mkdirSync(user, { recursive: true });
  git(user, 'init', '-q', '-b', 'main');
  git(user, 'commit', '-q', '--allow-empty', '-m', 'c0');
  git(user, 'remote', 'add', 'origin', remote);
  git(user, 'push', '-q', '-u', 'origin', 'main');
  git(home, 'clone', '-q', remote, other);
  git(other, 'commit', '-q', '--allow-empty', '-m', 'theirs');
  git(other, 'push', '-q', 'origin', 'main');
  git(user, 'commit', '-q', '--allow-empty', '-m', 'mine1');
  git(user, 'commit', '-q', '--allow-empty', '-m', 'mine2');
  return { user, marker: path.join(user, '.cache', '.fetch', 'user.status.json') };
}

function runWorker(): void {
  execFileSync('bun', [WORKER], { env: { ...process.env, HOME: home }, stdio: 'ignore' });
}

describe('auto-pull worker status markers', () => {
  it('records how far the user repo is from its upstream after the fetch', () => {
    const { user, marker } = userRepo();
    runWorker();
    expect(JSON.parse(fs.readFileSync(marker, 'utf-8'))).toMatchObject({ alias: 'user', dir: user, ahead: 2, behind: 1, branch: 'origin/main' });
  });

  it('drops the marker once the repo no longer has an upstream, so doctor stops showing an old count', () => {
    const { user, marker } = userRepo();
    runWorker();
    expect(fs.existsSync(marker)).toBe(true);
    git(user, 'branch', '--unset-upstream');
    runWorker();
    expect(fs.existsSync(marker)).toBe(false);
  });
});
