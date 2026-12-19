import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { currentAgentSession, launchIdentityEnv, launchOrigin, parseProcessTable, type ProcessProbe } from './launch-identity.js';

describe('launchOrigin — only a run a person started in a tab records that tab', () => {
  it('records the tab for a run launched directly from an editor tab', () => {
    expect(launchOrigin(launchIdentityEnv({ AGENT_TERMINAL_ID: 'cl-A' }))?.terminalId).toBe('cl-A');
  });

  it('records no origin for a worker an agent dispatched, so focusing the worker never lands on its orchestrator tab', () => {
    const inherited = { AGENT_TERMINAL_ID: 'cl-A', AGENTS_ORIGIN_TERMINAL_ID: 'cl-A', AGENTS_ORIGIN_DEVICE: 'zion' };
    expect(launchOrigin(launchIdentityEnv({ ...inherited, AGENTS_RUNTIME: 'terminal' }))).toBeUndefined();
    expect(launchOrigin(launchIdentityEnv({ ...inherited, AGENTS_RUNTIME: 'headless' }))).toBeUndefined();
    expect(launchOrigin(launchIdentityEnv({ ...inherited, AGENTS_RUNTIME: 'teams' }))).toBeUndefined();
  });
});

describe('currentAgentSession — the innermost harness names the session', () => {
  const CLAUDE_LAUNCH = 'bb3a8b35-9c95-42e2-92f4-0d237642fb3f';
  const CLAUDE_LIVE = '48bb74ac-9e86-4e89-822b-0b1cf7325e48';
  const INNER_CLAUDE = '5e1d0f2a-1111-4111-8111-111111111111';
  const OPENCODE = 'ses_d70b9c6c2ffe5M9XEcYB5ZSRka';
  const claudeLaunch = {
    AGENT_SESSION_ID: CLAUDE_LAUNCH, AGENTS_SESSION_ID: CLAUDE_LAUNCH, AGENTS_AGENT_NAME: 'claude', AGENTS_RUNTIME: 'terminal',
    CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: CLAUDE_LIVE, CLAUDE_PID: '51436',
  };
  const table = (rows: Record<number, [number, string]>): ProcessProbe => ({
    startPid: 900,
    readProcess: (pid) => (rows[pid] ? { ppid: rows[pid][0], comm: rows[pid][1] } : undefined),
  });

  it('an OpenCode shell whose server inherited a Claude launch resolves to its OpenCode session', () => {
    const env = { ...claudeLaunch, OPENCODE: '1', OPENCODE_SESSION_ID: OPENCODE };
    const probe = table({ 900: [850, 'zsh'], 850: [53114, 'zsh'], 53114: [1, '/Users/u/.agents/.history/versions/opencode/1.18.15/node_modules/@opencode/cli/bin/opencode.exe'] });
    expect(currentAgentSession(env, probe)).toEqual({ sessionId: OPENCODE, agent: 'opencode', harness: 'opencode', source: 'harness' });
    expect(launchIdentityEnv(env, probe).AGENTS_PARENT_SESSION_ID).toBe(OPENCODE);
  });

  it('Claude started by hand in an OpenCode shell resolves to its own session, not OpenCode\'s', () => {
    const env = { AGENT_SESSION_ID: 'oc-launch', AGENTS_AGENT_NAME: 'opencode', AGENTS_RUNTIME: 'terminal', OPENCODE: '1', OPENCODE_SESSION_ID: OPENCODE, CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: INNER_CLAUDE, CLAUDE_PID: '800' };
    const probe = table({ 900: [850, 'bash'], 850: [800, 'bash'], 800: [750, 'claude'], 750: [53114, 'zsh'], 53114: [1, 'opencode.exe'] });
    expect(currentAgentSession(env, probe)).toEqual({ sessionId: INNER_CLAUDE, agent: 'claude', harness: 'claude', source: 'harness' });
    expect(launchIdentityEnv(env, probe).AGENTS_PARENT_SESSION_ID).toBe(INNER_CLAUDE);
  });

  it('a Claude shell resolves to the session agents-cli launched, the one its mailbox is keyed on', () => {
    expect(currentAgentSession(claudeLaunch)).toEqual({ sessionId: CLAUDE_LAUNCH, agent: 'claude', harness: 'claude', source: 'launch' });
    expect(currentAgentSession({ CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: CLAUDE_LIVE })).toMatchObject({ sessionId: CLAUDE_LIVE, agent: 'claude' });
  });

  it('a plain OpenCode shell resolves to its OpenCode session, since one server hosts many', () => {
    const env = { AGENT_SESSION_ID: 'oc-launch', AGENTS_AGENT_NAME: 'opencode', OPENCODE_SESSION_ID: OPENCODE };
    expect(currentAgentSession(env)).toEqual({ sessionId: OPENCODE, agent: 'opencode', harness: 'opencode', source: 'harness' });
  });

  it('when the parent walk finds no harness, the innermost tool shell still names a session: OpenCode first, in table order', () => {
    const env = { CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: INNER_CLAUDE, CLAUDE_PID: '700', OPENCODE_SESSION_ID: OPENCODE, CODEX_THREAD_ID: 'thread-1' };
    expect(currentAgentSession(env, table({ 900: [1, 'node'] }))).toMatchObject({ sessionId: OPENCODE, agent: 'opencode' });
    expect(currentAgentSession(env, { startPid: 900, readProcess: () => undefined })).toMatchObject({ sessionId: OPENCODE });
    const noOpenCode = { CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: INNER_CLAUDE, CODEX_THREAD_ID: 'thread-1' };
    expect(currentAgentSession(noOpenCode, table({ 900: [1, 'node'] }))).toMatchObject({ sessionId: INNER_CLAUDE, agent: 'claude' });
  });

  it('reads a macOS ps snapshot whose comm is a full path with spaces', () => {
    const ps = [
      '    1     0 /sbin/launchd',
      '53114     1 /Users/u/Library/Application Support/OpenCode Beta/bin/opencode.exe',
      '  850 53114 /bin/zsh',
      '  900   850 /Users/u/.bun/bin/bun',
    ].join('\n');
    const processes = parseProcessTable(ps);
    expect(processes.get(53114)).toEqual({ ppid: 1, comm: '/Users/u/Library/Application Support/OpenCode Beta/bin/opencode.exe' });
    const env = { AGENT_SESSION_ID: CLAUDE_LAUNCH, AGENTS_AGENT_NAME: 'claude', CLAUDE_CODE_SESSION_ID: CLAUDE_LIVE, CLAUDE_PID: '51436', OPENCODE_SESSION_ID: OPENCODE };
    expect(currentAgentSession(env, { startPid: 900, readProcess: (pid) => processes.get(pid) })).toMatchObject({ sessionId: OPENCODE, agent: 'opencode' });
  });

  it.skipIf(process.platform === 'win32')('reads the real process tree: the nearer of two harness processes wins', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-harness-'));
    try {
      for (const name of ['opencode', 'claude']) fs.symlinkSync('/bin/sh', path.join(dir, name));
      const script = path.join(dir, 'resolve.ts');
      const source = fileURLToPath(new URL('./launch-identity.ts', import.meta.url));
      fs.writeFileSync(script, `import { currentAgentSession } from ${JSON.stringify(source)};\nprocess.stdout.write(currentAgentSession()?.sessionId ?? 'none');\n`);
      const prefix = (name: string) => (name === 'claude' ? 'CLAUDE_PID=$$; export CLAUDE_PID; ' : '');
      const run = (outer: string, inner: string, launchedAgent: string) => spawnSync(
        path.join(dir, outer),
        ['-c', `${prefix(outer)}${path.join(dir, inner)} -c '${prefix(inner)}bun ${script}; :'; :`],
        { env: { PATH: process.env.PATH, AGENT_SESSION_ID: CLAUDE_LAUNCH, AGENTS_AGENT_NAME: launchedAgent, OPENCODE_SESSION_ID: OPENCODE, CLAUDE_CODE_SESSION_ID: INNER_CLAUDE }, encoding: 'utf8' },
      ).stdout;
      expect(run('claude', 'opencode', 'claude')).toBe(OPENCODE);
      expect(run('opencode', 'claude', 'opencode')).toBe(INNER_CLAUDE);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
