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

  async function run(signIn: 'fails' | 'works', env: Record<string, string> = {}) {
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
      env: { FAKE_CLAUDE_SIGN_IN: signIn, AGENTS_NO_TMUX: '1', ...env },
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

  it('a run on a credential from its env, not the native login, is never recorded against the native key', async () => {
    const { exitCode, health } = await run('fails', { ANTHROPIC_AUTH_TOKEN: 'proxy-token' });
    expect(exitCode).toBe(1);
    expect(health).toBeUndefined();
  });

  it('an exported ANTHROPIC_API_KEY the run inherits is not the native login\'s verdict', async () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-api-inherited';
    try {
      const { exitCode, health } = await run('fails');
      expect(exitCode).toBe(1);
      expect(health).toBeUndefined();
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
    }
  });

  it('an env credential on a named native account (claude#work --env …) is not that account\'s verdict either', async () => {
    const { updateMeta } = await import('./state.js');
    updateMeta((meta) => ({
      ...meta,
      accounts: { ...meta.accounts, native: { 'id-w': { id: 'id-w', name: 'work', agent: 'claude' as const, identityKey: 'claude:user=w', scope: 'version' as const } } },
    }));
    const { execAgent } = await import('./exec.js');
    const { readAuthHealthCache } = await import('./auth-health.js');
    const exitCode = await execAgent({
      agent: 'claude', version: '9.9.9', accountId: 'id-w', prompt: 'reply ok', headless: true, mode: 'plan', effort: 'auto', cwd: home,
      env: { FAKE_CLAUDE_SIGN_IN: 'fails', AGENTS_NO_TMUX: '1', ANTHROPIC_AUTH_TOKEN: 'proxy-token' },
    });
    expect(exitCode).toBe(1);
    expect(Object.values(readAuthHealthCache())).toEqual([]);
  });
});

describe('claudeRunSignInFailed decides from the final result or Claude\'s own one-line answer', () => {
  const line = (obj: unknown) => JSON.stringify(obj);
  it.each([
    ['an api_retry auth error followed by a successful result', 0,
      [line({ type: 'system', subtype: 'api_retry', error: 'authentication_failed' }), line({ type: 'result', subtype: 'success', is_error: false, result: 'done' })].join('\n')],
    ['error_max_turns where a tool result says run /login', 1,
      [line({ type: 'user', message: { content: [{ type: 'tool_result', content: 'Please run /login' }] } }), line({ type: 'result', subtype: 'error_max_turns', is_error: true })].join('\n')],
    ['exit 130 on free text that mentions Not logged in', 130, 'I fixed the Not logged in message'],
    ['free text that starts like an error on exit 1 but spans lines', 1, 'Not logged in shows on the banner.\nI changed it.'],
  ])('%s is not a sign-in failure', async (_name, exitCode, stdout) => {
    const { claudeRunSignInFailed } = await import('./exec.js');
    expect(claudeRunSignInFailed({ exitCode, stdout })).toBe(false);
  });

  it('unrelated stderr such as an MCP server failing to authenticate is never read', async () => {
    const { claudeRunSignInFailed } = await import('./exec.js');
    expect(claudeRunSignInFailed({ exitCode: 1, stdout: 'partial answer', stderr: 'MCP server linear: Failed to authenticate' } as never)).toBe(false);
  });

  it.each([
    ['a final error result', 0, line({ type: 'result', subtype: 'success', is_error: true, result: 'Failed to authenticate: OAuth session expired and could not be refreshed' })],
    ['the text-mode answer on exit 1', 1, 'Not logged in · Please run /login'],
  ])('%s is a sign-in failure', async (_name, exitCode, stdout) => {
    const { claudeRunSignInFailed } = await import('./exec.js');
    expect(claudeRunSignInFailed({ exitCode, stdout })).toBe(true);
  });
});
