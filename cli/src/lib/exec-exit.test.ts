import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { isAlive } from './platform/index.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EXEC = path.join(HERE, 'exec.ts');
const TSX = path.join(HERE, '..', '..', 'node_modules', 'tsx', 'dist', 'loader.mjs');

interface Run { code: number | null; stdout: Buffer; stderr: string; ms: number; leftover: number }

async function withHarness(body: string, readAfterMs: number, check: (r: Run) => void): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'exec-exit-'));
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(binDir);
  const bin = path.join(binDir, 'amp');
  fs.writeFileSync(bin, `#!/usr/bin/env node\nconst { spawn } = require('child_process');\nconst out = (name) => require('path').join(${JSON.stringify(root)}, name);\n${body}\n`);
  fs.chmodSync(bin, 0o755);
  let leftover = 0;
  try {
    const r = await runAgent(binDir, readAfterMs);
    leftover = Number(fs.readFileSync(path.join(root, 'leftover'), 'utf-8'));
    check({ ...r, leftover });
  } finally {
    if (leftover) try { process.kill(leftover, 'SIGKILL'); } catch {  }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function runAgent(binDir: string, readAfterMs: number): Promise<Omit<Run, 'leftover'>> {
  const script = `
    const { execAgent } = await import(${JSON.stringify(EXEC)});
    process.exitCode = await execAgent({
      agent: 'amp', prompt: 'do the task', mode: 'edit', effort: 'auto', headless: true, cwd: process.argv[1],
      env: { PATH: process.argv[1] + ':' + process.env.PATH, AGENTS_NO_TMUX: '1' },
    });
  `;
  const started = Date.now();
  const child = spawn(process.execPath, ['--import', TSX, '--input-type=module', '-e', script, binDir], { stdio: ['ignore', 'pipe', 'pipe'] });
  const chunks: Buffer[] = [];
  let stderr = '';
  child.stderr.on('data', (c) => { stderr += c; });
  child.stdout.pause();
  setTimeout(() => {
    child.stdout.on('data', (c: Buffer) => chunks.push(c));
    child.stdout.resume();
  }, readAfterMs);
  return new Promise((resolve) => {
    child.on('close', (code) => resolve({ code, stdout: Buffer.concat(chunks), stderr, ms: Date.now() - started }));
  });
}

const leftover = (loop: string) => `spawn('sh', ['-c', '(${loop}) & echo $! > ' + out('leftover')], { stdio: ['ignore', 'inherit', 'inherit'] });`;
const LEFT_RUNNING = 'amp had exited, but something it started still held its output; closed the output and left it running';

describe.skipIf(process.platform === 'win32')('a run whose harness exits while something it started holds the output', () => {
  it.concurrent('ends with the harness exit code and says the leftover was left running', async () => {
    await withHarness(`${leftover('sleep 60')}\nprocess.stdout.write('done\\n', () => process.exit(3));`, 0, (r) => {
      expect(r.code).toBe(3);
      expect(r.ms).toBeLessThan(15_000);
      expect(r.stdout.toString()).toBe('done\n');
      expect(r.stderr).toContain(LEFT_RUNNING);
      expect(r.stderr).not.toContain('timed out');
      expect(isAlive(r.leftover)).toBe(true);
    });
  }, 30_000);

  it.concurrent('prints all the output the harness wrote before it exited to a slow reader', async () => {
    await withHarness(`${leftover('sleep 60')}\nprocess.stdout.write('x'.repeat(4 * 1024 * 1024) + '\\n', () => process.exit(0));`, 7_000, (r) => {
      expect(r.code).toBe(0);
      expect(r.stdout.length).toBe(4 * 1024 * 1024 + 1);
      expect(r.stderr).toContain(LEFT_RUNNING);
    });
  }, 40_000);

  it.concurrent('ends 30 seconds after the harness exits when what it left keeps writing', async () => {
    await withHarness(`${leftover('while :; do echo tick; sleep 0.2; done')}\nprocess.stdout.write('done\\n', () => process.exit(0));`, 0, (r) => {
      expect(r.code).toBe(0);
      expect(r.ms).toBeGreaterThanOrEqual(30_000);
      expect(r.ms).toBeLessThan(40_000);
      expect(r.stdout.toString().split('\n')).toContain('done');
      expect(r.stderr).toContain(LEFT_RUNNING);
      expect(isAlive(r.leftover)).toBe(true);
    });
  }, 60_000);
});
