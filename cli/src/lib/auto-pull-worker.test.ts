import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';

const WORKER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'auto-pull-worker.ts');
const STAMP = '.last-sync';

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

  it('still finishes the run when the marker cannot be deleted', () => {
    const { user, marker } = userRepo();
    fs.mkdirSync(path.join(marker, 'blocker'), { recursive: true });
    git(user, 'branch', '--unset-upstream');
    runWorker();
    expect(fs.existsSync(path.join(path.dirname(marker), STAMP))).toBe(true);
  });

  it('drops the marker once the upstream branch is gone from the remote', () => {
    const { user, marker } = userRepo();
    runWorker();
    expect(fs.existsSync(marker)).toBe(true);
    git(path.join(home!, 'user.git'), 'update-ref', '-d', 'refs/heads/main');
    git(user, 'fetch', '-q', '--prune', 'origin');
    runWorker();
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('keeps the marker while a rebase is stopped on a conflict and HEAD is detached', () => {
    const { user, marker } = userRepo();
    const other = path.join(home!, 'other');
    fs.writeFileSync(path.join(other, 'f.txt'), 'theirs\n');
    git(other, 'add', 'f.txt');
    git(other, 'commit', '-q', '-m', 'theirs f');
    git(other, 'push', '-q', 'origin', 'main');
    fs.writeFileSync(path.join(user, 'f.txt'), 'mine\n');
    git(user, 'add', 'f.txt');
    git(user, 'commit', '-q', '-m', 'mine f');
    runWorker();
    const before = fs.readFileSync(marker, 'utf-8');
    git(user, 'fetch', '-q', 'origin');
    expect(() => git(user, 'rebase', 'origin/main')).toThrow();
    expect(fs.existsSync(path.join(user, '.git', 'rebase-merge')) || fs.existsSync(path.join(user, '.git', 'rebase-apply'))).toBe(true);
    runWorker();
    expect(fs.readFileSync(marker, 'utf-8')).toBe(before);
  });
});
