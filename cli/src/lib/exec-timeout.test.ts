import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn, spawnSync } from 'child_process';
import { execAgent, runWithFallback, TIMEOUT_EXIT_CODE } from './exec.js';
import { isAlive } from './platform/index.js';
import { REMOTE_INTERACTIVE_ENV } from './types.js';

const tmpDirs: string[] = [];
const startedPids: number[] = [];

afterEach(() => {
  for (const pid of startedPids.splice(0)) {
    try { process.kill(pid, 'SIGKILL'); } catch {  }
  }
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function fakeHarness(body: string): { binDir: string; root: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'exec-timeout-'));
  tmpDirs.push(root);
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(binDir);
  const bin = path.join(binDir, 'amp');
  fs.writeFileSync(bin, `#!/usr/bin/env node\nconst { spawn } = require('child_process');\nconst fs = require('fs');\nconst out = (name) => require('path').join(${JSON.stringify(root)}, name);\n${body}\n`);
  fs.chmodSync(bin, 0o755);
  return { binDir, root };
}

async function run(binDir: string, timeout?: string, env: Record<string, string> = {}): Promise<{ code: number; stderr: string; ms: number }> {
  const stderr: string[] = [];
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  const started = Date.now();
  try {
    const code = await execAgent({
      agent: 'amp',
      prompt: 'do the task',
      mode: 'edit',
      effort: 'auto',
      headless: true,
      cwd: binDir,
      timeout,
      env: { PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`, AGENTS_NO_TMUX: '1', ...env },
    });
    return { code, stderr: stderr.join(''), ms: Date.now() - started };
  } finally {
    process.stderr.write = write;
  }
}

function pidFrom(root: string, name: string): number {
  const pid = Number(fs.readFileSync(path.join(root, name), 'utf-8').trim());
  startedPids.push(pid);
  return pid;
}

const KEEP_ALIVE = 'setInterval(() => {}, 1000);';
const hasTmux = spawnSync('tmux', ['-V']).status === 0;

describe.skipIf(process.platform === 'win32')('a run ended by --timeout', () => {
  it('exits 124, says it timed out, and stops the harness and its children', async () => {
    const { binDir, root } = fakeHarness(`
      const g = spawn('sleep', ['300'], { stdio: 'ignore' });
      fs.writeFileSync(out('pids'), process.pid + ' ' + g.pid);
      ${KEEP_ALIVE}`);
    const r = await run(binDir, '2s');

    expect(r.code).toBe(TIMEOUT_EXIT_CODE);
    expect(r.stderr).toContain('amp timed out after 2s');
    const [harness, grandchild] = fs.readFileSync(path.join(root, 'pids'), 'utf-8').split(' ').map(Number);
    startedPids.push(harness, grandchild);
    expect(isAlive(harness)).toBe(false);
    expect(isAlive(grandchild)).toBe(false);
  }, 20_000);

  it('ends on time when a process that left the tree holds the output, and says it is still running', async () => {
    const { binDir, root } = fakeHarness(`
      spawn('sh', ['-c', 'sleep 30 & echo $! > ' + out('leftover')], { stdio: ['ignore', 'inherit', 'inherit'] });
      ${KEEP_ALIVE}`);
    const r = await run(binDir, '2s');

    expect(r.code).toBe(TIMEOUT_EXIT_CODE);
    expect(r.ms).toBeLessThan(9_000);
    expect(r.stderr).toContain('amp timed out after 2s and was stopped (exit 124)');
    expect(r.stderr).toContain('something amp started is still running and holds its output; closed the output without stopping it');
    expect(isAlive(pidFrom(root, 'leftover'))).toBe(true);
  }, 40_000);

  it('leaves alone a process outside the tree that carries the same AGENT_LAUNCH_ID', async () => {
    const { binDir } = fakeHarness(KEEP_ALIVE);
    const launchId = `timeout-test-${process.pid}-${Date.now()}`;
    const outsider = spawn('sleep', ['300'], { stdio: 'ignore', env: { ...process.env, AGENT_LAUNCH_ID: launchId } });
    startedPids.push(outsider.pid!);
    const r = await run(binDir, '2s', { AGENT_LAUNCH_ID: launchId });

    expect(r.code).toBe(TIMEOUT_EXIT_CODE);
    expect(isAlive(outsider.pid!)).toBe(true);
  }, 20_000);

  it('gives a child the grace period to clean up before it is killed', async () => {
    const { binDir, root } = fakeHarness(`
      spawn('sh', ['-c', 'trap "sleep 1; echo cleaned > ' + out('cleaned') + '; exit 0" TERM; while :; do sleep 0.1; done'], { stdio: 'ignore' });
      ${KEEP_ALIVE}`);
    const r = await run(binDir, '2s');

    expect(r.code).toBe(TIMEOUT_EXIT_CODE);
    expect(fs.readFileSync(path.join(root, 'cleaned'), 'utf-8').trim()).toBe('cleaned');
  }, 20_000);

  it('keeps the exit code of a harness that already finished, ends on time, and says what it left is still running', async () => {
    const { binDir, root } = fakeHarness(`
      spawn('sh', ['-c', 'sleep 30 & echo $! > ' + out('leftover')], { stdio: ['ignore', 'inherit', 'inherit'] });
      setTimeout(() => process.exit(0), 200);`);
    const r = await run(binDir, '2s');

    expect(r.code).toBe(0);
    expect(r.ms).toBeLessThan(9_000);
    expect(r.stderr).toContain('amp had exited, but something it started still held its output at --timeout 2s; closed the output without stopping it');
    expect(r.stderr).not.toContain('timed out');
    expect(isAlive(pidFrom(root, 'leftover'))).toBe(true);
  }, 40_000);

  it('ends a fallback chain with 124 instead of rerunning the work, even when the output names a rate limit', async () => {
    const { binDir, root } = fakeHarness(`
      const count = out('runs');
      const n = fs.existsSync(count) ? Number(fs.readFileSync(count, 'utf-8')) + 1 : 1;
      fs.writeFileSync(count, String(n));
      if (n > 1) process.exit(0);
      process.stderr.write('API request failed: 429 Too Many Requests (rate limit exceeded)\\n');
      ${KEEP_ALIVE}`);
    const write = process.stderr.write.bind(process.stderr);
    process.stderr.write = (() => true) as typeof process.stderr.write;
    let code: number;
    try {
      code = await runWithFallback({
        agent: 'amp',
        prompt: 'do the task',
        mode: 'edit',
        effort: 'auto',
        headless: true,
        cwd: binDir,
        timeout: '2s',
        env: { PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`, AGENTS_NO_TMUX: '1' },
        fallback: [{ agent: 'amp' }],
      });
    } finally {
      process.stderr.write = write;
    }
    expect(code).toBe(TIMEOUT_EXIT_CODE);
    expect(fs.readFileSync(path.join(root, 'runs'), 'utf-8')).toBe('1');
  }, 20_000);

  it.skipIf(!hasTmux)('leaves alone a tmux server the harness started and the sessions others added to it', async () => {
    const { binDir, root } = fakeHarness(`
      require('child_process').execFileSync('tmux', ['-S', out('tmux.sock'), 'new-session', '-d', '-s', 'harness', 'sleep 300']);
      fs.writeFileSync(out('ready'), '1');
      ${KEEP_ALIVE}`);
    const sock = path.join(root, 'tmux.sock');
    const pending = run(binDir, '3s');
    while (!fs.existsSync(path.join(root, 'ready'))) await new Promise((r) => setTimeout(r, 50));
    const env = { ...process.env };
    delete env.AGENT_LAUNCH_ID;
    spawnSync('tmux', ['-S', sock, 'new-session', '-d', '-s', 'sibling', 'sleep 300'], { env });
    try {
      const r = await pending;
      expect(r.code).toBe(TIMEOUT_EXIT_CODE);
      expect(spawnSync('tmux', ['-S', sock, 'has-session', '-t', 'sibling']).status).toBe(0);
    } finally {
      spawnSync('tmux', ['-S', sock, 'kill-server']);
    }
  }, 20_000);

  it('says so when it cannot list the processes the harness started', async () => {
    const { binDir } = fakeHarness(KEEP_ALIVE);
    const noPs = path.join(path.dirname(binDir), 'no-ps');
    fs.mkdirSync(noPs);
    fs.writeFileSync(path.join(noPs, 'ps'), '#!/bin/sh\nexit 1\n');
    fs.chmodSync(path.join(noPs, 'ps'), 0o755);
    const savedPath = process.env.PATH;
    process.env.PATH = `${noPs}${path.delimiter}${savedPath ?? ''}`;
    try {
      const r = await run(binDir, '2s');
      expect(r.code).toBe(TIMEOUT_EXIT_CODE);
      expect(r.stderr).toContain('could not list the processes amp started, so they may still be running');
    } finally {
      process.env.PATH = savedPath;
    }
  }, 20_000);

  it('ends a fallback chain when the harness is stopped by a signal, even when its output names a rate limit', async () => {
    const { binDir, root } = fakeHarness(`
      const count = out('runs');
      const n = fs.existsSync(count) ? Number(fs.readFileSync(count, 'utf-8')) + 1 : 1;
      fs.writeFileSync(count, String(n));
      if (n > 1) process.exit(0);
      process.stderr.write('editing the rate limit middleware\\n');
      setTimeout(() => process.kill(process.pid, 'SIGTERM'), 100);
      ${KEEP_ALIVE}`);
    const write = process.stderr.write.bind(process.stderr);
    process.stderr.write = (() => true) as typeof process.stderr.write;
    let code: number;
    try {
      code = await runWithFallback({
        agent: 'amp',
        prompt: 'do the task',
        mode: 'edit',
        effort: 'auto',
        headless: true,
        cwd: binDir,
        env: { PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`, AGENTS_NO_TMUX: '1' },
        fallback: [{ agent: 'amp' }],
      });
    } finally {
      process.stderr.write = write;
    }
    expect(code).toBe(128 + os.constants.signals.SIGTERM);
    expect(fs.readFileSync(path.join(root, 'runs'), 'utf-8')).toBe('1');
  }, 20_000);

  it('a harness killed by a signal is not reported as success', async () => {
    const { binDir } = fakeHarness("process.kill(process.pid, 'SIGKILL');");
    expect((await run(binDir)).code).toBe(128 + os.constants.signals.SIGKILL);
  }, 20_000);

  it('a timeout the parser cannot read is refused before the harness starts', async () => {
    const { binDir, root } = fakeHarness(`fs.writeFileSync(out('started'), '1');`);
    await expect(run(binDir, '80x')).rejects.toThrow(/Invalid --timeout "80x".*90s, 30m, 2h30m/);
    expect(fs.existsSync(path.join(root, 'started'))).toBe(false);
  });
});


describe.skipIf(process.platform === 'win32' || !hasTmux)('--timeout on a tmux-wrapped run', () => {
  it('is refused rather than ignored', async () => {
    const { binDir, root } = fakeHarness(`fs.writeFileSync(out('started'), '1');`);
    const saved = { remote: process.env[REMOTE_INTERACTIVE_ENV], tmux: process.env.TMUX, noTmux: process.env.AGENTS_NO_TMUX };
    process.env[REMOTE_INTERACTIVE_ENV] = '1';
    delete process.env.TMUX;
    delete process.env.AGENTS_NO_TMUX;
    const stderr: string[] = [];
    const write = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderr.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      const code = await execAgent({
        agent: 'amp',
        prompt: 'do the task',
        mode: 'edit',
        effort: 'auto',
        interactive: true,
        cwd: binDir,
        timeout: '1m',
        env: { PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}` },
      });
      expect(code).toBe(1);
    } finally {
      process.stderr.write = write;
      for (const [key, value] of [[REMOTE_INTERACTIVE_ENV, saved.remote], ['TMUX', saved.tmux], ['AGENTS_NO_TMUX', saved.noTmux]] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    expect(stderr.join('')).toContain('--timeout cannot stop a run inside tmux');
    expect(fs.existsSync(path.join(root, 'started'))).toBe(false);
  });
});
