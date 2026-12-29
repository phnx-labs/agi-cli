import { fork } from 'node:child_process';
import type { DaemonMethods } from '../feed/hub-server.js';
import { writableKeys } from '../config-write.js';

function compatible(params: Record<string, unknown>): boolean {
  return !!process.env.HOME && params.home === process.env.HOME &&
    (!process.env.AGENTS_REAL_HOME || process.env.AGENTS_REAL_HOME === process.env.HOME) &&
    !Object.keys(process.env).some(k => k.startsWith('GIT_') ||
      ['EMAIL', 'XDG_CONFIG_HOME', 'AGENTS_DEVICES_DIR', 'AGENTS_SYNC_MACHINE_ID', 'AGENTS_SKIP_MIGRATION', 'AGENTS_NO_AUTOPULL'].includes(k));
}

function runWriter(params: Record<string, unknown>): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const worker = new URL(import.meta.url.endsWith('.ts') ? 'config-worker.ts' : 'config-worker.js', import.meta.url);
    const child = fork(worker, [], { silent: true, cwd: process.env.HOME });
    let result: unknown;
    let warnings = '';
    child.stdout!.resume();
    child.stderr!.setEncoding('utf8').on('data', chunk => { warnings += chunk; });
    child.on('message', message => { result = message; });
    child.on('error', reject);
    child.on('close', code => {
      if (code === 0 && result) resolve({ result, warnings });
      else reject(new Error('Config write outcome unknown'));
    });
    child.send({ key: params.key, value: params.value });
  });
}

export function configMethods(): DaemonMethods {
  let pending = Promise.resolve();
  return {
    'config.write': async (params) => {
      if (!compatible(params) || typeof params.key !== 'string' || !writableKeys.includes(params.key) ||
          !(params.action === 'unset' && params.value === undefined || params.action === 'set' && typeof params.value === 'string')) return { refused: true };
      const write = pending.then(() => runWriter(params));
      pending = write.then(() => {}, () => {});
      return write;
    },
  };
}
