import { spawnSync } from 'child_process';
import { emit } from '../feed/events.js';

function repoLabel(cwd: string): string {
  try {
    const res = spawnSync('git', ['-C', cwd, 'config', '--get', 'remote.origin.url'], {
      encoding: 'utf-8',
      timeout: 2000,
    });
    const url = res.status === 0 ? res.stdout.trim() : '';
    return url || cwd;
  } catch {
    return cwd;
  }
}

export function recordDispatchedRun(run: {
  agent:    string;
  version:  string;
  mode:     string;
  cwd:      string;
  exitCode: number;
}): void {
  try {
    const outcome = run.exitCode === 0 ? 'ok' : 'fail';
    emit('run.dispatched', {
      module: 'run',
      agent: run.agent,
      version: run.version,
      mode: run.mode,
      repo: repoLabel(run.cwd),
      cwd: run.cwd,
      outcome,
      exitCode: run.exitCode,
      status: outcome,
    });
  } catch (err) {
    process.stderr.write(`[agents] run.dispatched emit failed: ${(err as Error).message}\n`);
  }
}
