import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FAKE_CLAUDE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'testdata', 'fake-claude-run.mjs');

describe.skipIf(process.platform === 'win32')('a headless Claude run records what its sign-in proved', () => {
  let home: string;
  let origHome: string | undefined;

  beforeEach(() => {
    origHome = process.env.HOME;
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'run-sign-in-'));
    process.env.HOME = home;
    const binDir = path.join(home, '.agents', '.history', 'versions', 'claude', '9.9.9', 'node_modules', '.bin');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, 'claude'), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_CLAUDE)} "$@"\n`, { mode: 0o755 });
    const systemDir = path.join(home, '.agents', '.system');
    fs.mkdirSync(systemDir, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: systemDir, stdio: 'ignore' });
    vi.resetModules();
  });

  afterEach(() => {
    if (origHome === undefined) delete process.env.HOME; else process.env.HOME = origHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  async function run(signIn: 'fails' | 'works') {
    const { execAgent } = await import('./exec.js');
    const { readAuthHealthCache, authCacheKey } = await import('./auth-health.js');
    const { machineId } = await import('./machine-id.js');
    const exitCode = await execAgent({
      agent: 'claude',
      version: '9.9.9',
      prompt: 'reply ok',
      headless: true,
      mode: 'plan',
      effort: 'auto',
      cwd: home,
      env: { FAKE_CLAUDE_SIGN_IN: signIn, AGENTS_NO_TMUX: '1' },
    });
    return { exitCode, health: readAuthHealthCache()[authCacheKey(machineId(), 'claude', '9.9.9')] };
  }

  it('a sign-in failure Claude reports as completed exits non-zero and is recorded revoked, never live', async () => {
    const { exitCode, health } = await run('fails');
    expect(exitCode).toBe(1);
    expect(health).toMatchObject({ verdict: 'revoked', source: 'run', detail: 'a run could not sign in' });
  });

  it('a run that signs in is recorded live', async () => {
    const { exitCode, health } = await run('works');
    expect(exitCode).toBe(0);
    expect(health).toMatchObject({ verdict: 'live', source: 'run' });
  });
});
