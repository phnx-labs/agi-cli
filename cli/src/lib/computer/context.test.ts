import { describe, expect, it, afterEach } from 'vitest';
import { buildComputerContext } from './context.js';

const ENV_KEYS = [
  'CODEX_THREAD_ID',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_SESSION_ID',
  'AGENTS_SESSION_ID',
  'AGENT_SESSION_ID',
  'OPENCODE_SESSION_ID',
  'AGENTS_AGENT_NAME',
  'AGENT_LAUNCH_ID',
] as const;
const saved = new Map<string, string | undefined>();

function setEnv(key: string, value: string | undefined): void {
  if (!saved.has(key)) saved.set(key, process.env[key]);
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  saved.clear();
});

describe('buildComputerContext', () => {
  it('carries exactly the keys the engine accepts', async () => {
    const context = await buildComputerContext();
    expect(Object.keys(context).sort()).toEqual(['peers', 'permissions', 'session', 'version']);
    expect(context.version).toBe(1);
  });

  it('renders the permission and peer allow lists as string arrays', async () => {
    const context = await buildComputerContext({ computerBin: '/usr/local/bin/computer' });
    expect(Array.isArray(context.permissions!.allow)).toBe(true);
    expect(context.permissions!.allow.every((id) => typeof id === 'string')).toBe(true);
    expect(context.peers.allow).toContain('/usr/local/bin/computer');
  });

  it('keeps Mac bundle permissions out of VNC and TCP contexts', async () => {
    setEnv('COMPUTER_HELPER_VNC', 'localhost:5901');
    expect((await buildComputerContext()).permissions).toBeUndefined();
    setEnv('COMPUTER_HELPER_VNC', undefined);
    setEnv('COMPUTER_HELPER_TCP', 'localhost:8765');
    expect((await buildComputerContext()).permissions).toBeUndefined();
  });

  it('names the acting session the way feed posts and events do', async () => {
    for (const key of ENV_KEYS) setEnv(key, undefined);
    setEnv('AGENTS_SESSION_ID', 'agents-own');
    setEnv('AGENTS_AGENT_NAME', 'claude');
    setEnv('CLAUDE_CODE_SESSION_ID', 'claude-native');
    setEnv('AGENT_LAUNCH_ID', 'launch-7');
    const context = await buildComputerContext();
    expect(context.session.sessionId).toBe('agents-own');
    expect(context.session.launchId).toBe('launch-7');
    expect(typeof context.session.actor).toBe('string');
    setEnv('CLAUDE_CODE_SESSION_ID', undefined);
    setEnv('OPENCODE_SESSION_ID', 'ses_opencode');
    expect((await buildComputerContext()).session.sessionId).toBe('ses_opencode');
  });
});
