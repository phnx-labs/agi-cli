import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AgentProcess, AgentStatus, steerTeammate } from './agents.js';
import type { AgentType } from './parsers.js';
import { buildExecEnv } from '../exec.js';
import { IS_WINDOWS } from '../platform/index.js';

describe.skipIf(IS_WINDOWS)('steerTeammate — remote teammate', () => {
  let dir: string;
  let argsFile: string;
  const priorPath = process.env.PATH;

  function fakeSsh(exitCode: number): void {
    fs.writeFileSync(
      path.join(dir, 'ssh'),
      `#!/bin/sh\nprintf '%s\\n' "$@" > '${argsFile}'\necho 'mailbox is read-only' >&2\nexit ${exitCode}\n`,
      { mode: 0o755 },
    );
  }

  function remoteTeammate(sessionId: string | null, agentType: AgentType = 'claude'): AgentProcess {
    const agent = new AgentProcess(
      'teammate-id', 'steer-team', agentType, 'do a thing',
      null, 'edit', null, AgentStatus.RUNNING, new Date(), null, dir,
    );
    agent.hostName = 'peer';
    agent.hostTarget = 'me@peer.test';
    agent.remoteSessionId = sessionId;
    return agent;
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-steer-test-'));
    argsFile = path.join(dir, 'args');
    process.env.PATH = `${dir}${path.delimiter}${priorPath}`;
  });
  afterEach(() => {
    process.env.PATH = priorPath;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('sends to the session mailbox on the machine the teammate runs on', () => {
    const drained = buildExecEnv({ agent: 'claude', prompt: 'x', mode: 'edit', effort: 'medium', sessionId: 'session-id' }).AGENTS_MAILBOX_DIR;
    expect(path.basename(drained!)).toBe('session-id');
    fakeSsh(0);
    steerTeammate(remoteTeammate('session-id'), '--stop now', 'lead');
    const sent = fs.readFileSync(argsFile, 'utf-8');
    expect(sent).toContain('me@peer.test');
    expect(sent).toContain('agents send --channel mailbox --to session-id');
    expect(sent).toContain('--text=--stop now');
    expect(sent).toContain('--from=lead');
    expect(sent).not.toContain('teammate-id');
  });

  it('reports a message the other machine refused', () => {
    fakeSsh(1);
    expect(() => steerTeammate(remoteTeammate('session-id'), 'hello')).toThrow(/not delivered on peer: mailbox is read-only/);
  });

  it.each(['codex', 'kimi'] as const)('refuses a running %s teammate, which has no mailbox to read', (agentType) => {
    fakeSsh(0);
    expect(() => steerTeammate(remoteTeammate('thread-id', agentType), 'hello')).toThrow(/only a Claude run reads messages while it works there/);
    expect(fs.existsSync(argsFile)).toBe(false);
  });

  it('points a cloud teammate at the cloud command', () => {
    const agent = remoteTeammate('session-id');
    agent.cloudProvider = 'rush';
    agent.cloudSessionId = 'cloud-id';
    expect(() => steerTeammate(agent, 'hello')).toThrow(/agents cloud message cloud-id/);
  });

  it('refuses before the session id is known, without dialing', () => {
    fakeSsh(0);
    expect(() => steerTeammate(remoteTeammate(null), 'hello')).toThrow(/has not reported its session id yet/);
    expect(fs.existsSync(argsFile)).toBe(false);
  });
});
