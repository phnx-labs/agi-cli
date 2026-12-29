import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execAgent, TIMEOUT_EXIT_CODE } from './exec.js';
import { isAlive } from './platform/index.js';

const tmpDirs: string[] = [];
const startedPids: number[] = [];

afterEach(() => {
  for (const pid of startedPids.splice(0)) {
    try { process.kill(pid, 'SIGKILL'); } catch {  }
  }
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function fakeHarness(body: string): { binDir: string; pidsFile: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'exec-timeout-'));
  tmpDirs.push(root);
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(binDir);
  const pidsFile = path.join(root, 'pids');
  const bin = path.join(binDir, 'amp');
  fs.writeFileSync(bin, `#!/usr/bin/env node\n${body}\n`);
  fs.chmodSync(bin, 0o755);
  return { binDir, pidsFile };
}

async function run(binDir: string, pidsFile: string, timeout?: string): Promise<number> {
  return execAgent({
    agent: 'amp',
    prompt: 'do the task',
    mode: 'edit',
    effort: 'auto',
    headless: true,
    cwd: binDir,
    timeout,
    env: {
      PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
      AGENTS_NO_TMUX: '1',
      REPRO_PIDS: pidsFile,
    },
  });
}

function readPids(pidsFile: string): number[] {
  const pids = fs.readFileSync(pidsFile, 'utf-8').trim().split(/\s+/).map(Number);
  startedPids.push(...pids);
  return pids;
}

const SPAWNS_GRANDCHILD = [
  "const { spawn } = require('child_process');",
  "const g = spawn('sleep', ['300'], { stdio: 'ignore' });",
  "require('fs').writeFileSync(process.env.REPRO_PIDS, `${process.pid} ${g.pid}`);",
  'setInterval(() => {}, 1000);',
].join('\n');

describe.skipIf(process.platform === 'win32')('a run ended by --timeout', () => {
  it('exits 124, says it timed out, and stops the harness and its children', async () => {
    const { binDir, pidsFile } = fakeHarness(SPAWNS_GRANDCHILD);
    const stderr: string[] = [];
    const write = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderr.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    let code: number;
    try {
      code = await run(binDir, pidsFile, '2s');
    } finally {
      process.stderr.write = write;
    }

    expect(code).toBe(TIMEOUT_EXIT_CODE);
    expect(stderr.join('')).toContain('amp timed out after 2s');
    const [harness, grandchild] = readPids(pidsFile);
    expect(isAlive(harness)).toBe(false);
    expect(isAlive(grandchild)).toBe(false);
  }, 20_000);

  it('a harness killed by a signal is not reported as success', async () => {
    const { binDir, pidsFile } = fakeHarness("process.kill(process.pid, 'SIGKILL');");
    expect(await run(binDir, pidsFile)).toBe(128 + os.constants.signals.SIGKILL);
  }, 20_000);

  it('a timeout the parser cannot read is refused before the harness starts', async () => {
    const { binDir, pidsFile } = fakeHarness(SPAWNS_GRANDCHILD);
    await expect(run(binDir, pidsFile, '80x')).rejects.toThrow(/Invalid --timeout "80x".*90s, 30m, 2h30m/);
    expect(fs.existsSync(pidsFile)).toBe(false);
  });
});
