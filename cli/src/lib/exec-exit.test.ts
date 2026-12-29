import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { isAlive } from './platform/index.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EXEC = path.join(HERE, 'exec.ts');
const TSX = path.join(HERE, '..', '..', 'node_modules', 'tsx', 'dist', 'loader.mjs');
const tmpDirs: string[] = [];
const startedPids: number[] = [];

afterEach(() => {
  for (const pid of startedPids.splice(0)) {
    try { process.kill(pid, 'SIGKILL'); } catch {  }
  }
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function fakeHarness(body: string): { binDir: string; root: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'exec-exit-'));
  tmpDirs.push(root);
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(binDir);
  const bin = path.join(binDir, 'amp');
  fs.writeFileSync(bin, `#!/usr/bin/env node\nconst { spawn } = require('child_process');\nconst out = (name) => require('path').join(${JSON.stringify(root)}, name);\n${body}\n`);
  fs.chmodSync(bin, 0o755);
  return { binDir, root };
}

const LEFTOVER = `spawn('sh', ['-c', 'sleep 60 & echo $! > ' + out('leftover')], { stdio: ['ignore', 'inherit', 'inherit'] });`;

function runAgent(binDir: string, readAfterMs = 0): Promise<{ code: number | null; stdout: Buffer; stderr: string; ms: number }> {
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

describe.skipIf(process.platform === 'win32')('a run whose harness exits while something it started holds the output', () => {
  it('ends with the harness exit code and says the leftover was left running', async () => {
    const { binDir, root } = fakeHarness(`${LEFTOVER}\nprocess.stdout.write('done\\n', () => process.exit(3));`);
    const r = await runAgent(binDir);

    expect(r.code).toBe(3);
    expect(r.ms).toBeLessThan(15_000);
    expect(r.stdout.toString()).toBe('done\n');
    expect(r.stderr).toContain('amp had exited, but something it started still held its output; closed the output and left it running');
    expect(r.stderr).not.toContain('timed out');
    const leftover = Number(fs.readFileSync(path.join(root, 'leftover'), 'utf-8'));
    startedPids.push(leftover);
    expect(isAlive(leftover)).toBe(true);
  }, 30_000);

  it('prints all the output the harness wrote before it exited to a slow reader', async () => {
    const { binDir, root } = fakeHarness(`${LEFTOVER}\nprocess.stdout.write('x'.repeat(4 * 1024 * 1024) + '\\n', () => process.exit(0));`);
    const r = await runAgent(binDir, 7_000);

    expect(r.code).toBe(0);
    expect(r.stdout.length).toBe(4 * 1024 * 1024 + 1);
    expect(r.stderr).toContain('still held its output; closed the output and left it running');
    startedPids.push(Number(fs.readFileSync(path.join(root, 'leftover'), 'utf-8')));
  }, 40_000);
});
