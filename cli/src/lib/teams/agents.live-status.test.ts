import { afterEach, describe, expect, it } from 'vitest';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { AgentManager, AgentStatus, buildSentinelCommand, captureProcessStartTime } from './agents.js';
import { decideTeamMessageRoute } from '../../commands/teams.js';
import { IS_WINDOWS } from '../platform/index.js';

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'testdata', 'claude-result-then-background-wake.jsonl');

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

async function liveTeammate(exitCode = 0): Promise<{ agentsDir: string; id: string; release: () => Promise<void> }> {
  const agentsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-live-status-'));
  dirs.push(agentsDir);
  const id = 'live-teammate';
  const dir = path.join(agentsDir, id);
  fs.mkdirSync(dir);
  const gate = path.join(dir, 'release');
  const stdout = fs.openSync(path.join(dir, 'stdout.log'), 'w');
  const script = `cat '${FIXTURE}'; while [ ! -f '${gate}' ]; do sleep 0.05; done; exit ${exitCode}`;
  const child = spawn('/bin/sh', ['-c', buildSentinelCommand(['/bin/sh', '-c', script], path.join(dir, 'exit_code'))], {
    stdio: ['ignore', stdout, stdout],
    detached: true,
  });
  const exited = new Promise<void>((resolve) => child.on('exit', () => resolve()));
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
    agent_id: id, task_name: 'live-team', agent_type: 'claude', prompt: 'work', mode: 'edit', status: AgentStatus.RUNNING,
    started_at: new Date().toISOString(), pid: child.pid, start_time: captureProcessStartTime(child.pid!),
  }));
  while (fs.readFileSync(path.join(dir, 'stdout.log'), 'utf-8').split('\n').filter(Boolean).length < 6) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return {
    agentsDir,
    id,
    release: async () => {
      fs.writeFileSync(gate, '');
      await exited;
      fs.closeSync(stdout);
    },
  };
}

describe.skipIf(IS_WINDOWS)('a teammate whose process is still working', () => {
  it('stays RUNNING after a result event and completes when its process exits', async () => {
    const { agentsDir, id, release } = await liveTeammate();
    const agent = (await new AgentManager(50, agentsDir).get(id))!;
    expect(agent.events.filter((e) => e.type === 'result')).toHaveLength(2);
    expect(agent.status).toBe(AgentStatus.RUNNING);
    expect(agent.completedAt).toBeNull();

    await release();
    const done = (await new AgentManager(50, agentsDir).get(id))!;
    expect(done.status).toBe(AgentStatus.COMPLETED);
    expect(done.completedAt).not.toBeNull();
  });

  it('fails when its process exits non-zero after a success result', async () => {
    const { agentsDir, id, release } = await liveTeammate(3);
    await release();
    const done = (await new AgentManager(50, agentsDir).get(id))!;
    expect(done.status).toBe(AgentStatus.FAILED);
    expect(done.failure).toMatchObject({ code: 'process-exit-nonzero', exit_code: 3 });
  });

  it('is steered by teams message instead of resumed into a second process', async () => {
    const { agentsDir, id, release } = await liveTeammate();
    const agent = (await new AgentManager(50, agentsDir).get(id))!;
    expect(decideTeamMessageRoute(agent.status, true)).toEqual({ kind: 'steer' });
    await release();
    const done = (await new AgentManager(50, agentsDir).get(id))!;
    expect(decideTeamMessageRoute(done.status, true)).toEqual({ kind: 'resume' });
  });
});
