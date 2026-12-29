import { fork } from 'node:child_process';
import type { DaemonMethods } from '../feed/hub-server.js';
import { canWriteSetting, defaultKey } from '../config-write.js';

function compatible(params: Record<string, unknown>): boolean {
  return !!process.env.HOME && params.home === process.env.HOME &&
    (!process.env.AGENTS_REAL_HOME || process.env.AGENTS_REAL_HOME === process.env.HOME) &&
    !Object.keys(process.env).some(k => k.startsWith('GIT_') ||
      ['EMAIL', 'XDG_CONFIG_HOME', 'AGENTS_DEVICES_DIR', 'AGENTS_SYNC_MACHINE_ID', 'AGENTS_SKIP_MIGRATION', 'AGENTS_NO_AUTOPULL'].includes(k));
}

function runWriter(params: Record<string, unknown>): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const worker = new URL(import.meta.url.endsWith('.ts') ? 'config-worker.ts' : 'config-worker.js', import.meta.url);
    const child = fork(worker, [], { silent: true, detached: true, cwd: process.env.HOME });
    const stop = (signal: NodeJS.Signals) => {
      if (!child.pid) return;
      try { process.kill(-child.pid, signal); }
      catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ESRCH') child.kill(signal); }
    };
    let expired = false;
    let force: NodeJS.Timeout | undefined;
    const deadline = setTimeout(() => {
      expired = true;
      stop('SIGTERM');
      force = setTimeout(() => stop('SIGKILL'), 500);
    }, 8000);
    let result: unknown;
    let warnings = '';
    child.stdout!.resume();
    child.stderr!.setEncoding('utf8').on('data', chunk => { warnings += chunk; });
    child.on('message', message => { result = message; });
    child.on('error', reject);
    child.on('exit', () => {
      if (!expired) return;
      clearTimeout(force);
      stop('SIGKILL');
    });
    child.on('close', code => {
      clearTimeout(deadline);
      clearTimeout(force);
      if (!expired && code === 0 && result) resolve({ result, warnings });
      else reject(new Error('Config write outcome unknown'));
    });
    child.send({ key: params.key, value: params.value, cwd: params.cwd });
  });
}

export function configMethods(): DaemonMethods {
  let pending = Promise.resolve();
  let outstanding = 0;
  const busy = { result: { status: 'error', message: 'Config write queue busy. No change made. Try again later.' }, warnings: '' };
  return {
    'config.write': async (params, connected) => {
      if (process.platform === 'win32' || !compatible(params) || typeof params.key !== 'string' ||
          !(params.action === 'unset' && params.value === undefined || params.action === 'set' && typeof params.value === 'string')) return { refused: true };
      if (!canWriteSetting(params.key, params.action === 'unset', params.typed === true)) {
        if (params.typed !== true || typeof params.cwd !== 'string' || !params.cwd.startsWith('/') ||
            params.cwd.includes('\0') || !defaultKey(params.key)) return { refused: true };
      }
      if (outstanding >= 5) return busy;
      outstanding++;
      const queued = performance.now();
      const write = pending.then(async () => {
        if (!connected?.() || performance.now() - queued >= 9000) return busy;
        return runWriter(params);
      }).finally(() => { outstanding--; });
      pending = write.then(() => {}, () => {});
      return write;
    },
  };
}
