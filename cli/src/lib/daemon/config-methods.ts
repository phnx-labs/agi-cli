import { fork, spawn } from 'node:child_process';
import type { Socket } from 'node:net';
import type { DaemonMethods } from '../feed/hub-server.js';
import { writableKeys } from '../config-write.js';

const checkPeer = `
import os, socket, struct, sys
if sys.platform == 'darwin':
    import ctypes as c
    uid, gid = c.c_uint(), c.c_uint()
    if c.CDLL(None).getpeereid(3, c.byref(uid), c.byref(gid)) != 0:
        sys.exit(1)
    peer = uid.value
else:
    s = socket.socket(fileno=3)
    peer = struct.unpack('iII', s.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))[1]
sys.exit(0 if peer == os.geteuid() else 1)
`;

function owner(socket?: Socket): Promise<boolean> {
  if (!socket || socket.destroyed || !['linux', 'darwin'].includes(process.platform)) return Promise.resolve(false);
  return new Promise(resolve => {
    const child = spawn('/usr/bin/python3', ['-I', '-S', '-c', checkPeer], {
      stdio: ['ignore', 'ignore', 'ignore', socket], timeout: 2000,
    });
    child.on('error', () => resolve(false));
    child.on('exit', code => resolve(code === 0));
  });
}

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
    'config.prepare': async (params, socket) => ({
      ready: compatible(params) && await owner(socket), keys: writableKeys,
    }),
    'config.write': async (params, socket) => {
      if (!compatible(params) || typeof params.key !== 'string' || !writableKeys.includes(params.key) ||
          !(params.action === 'unset' && params.value === undefined || params.action === 'set' && typeof params.value === 'string') ||
          !await owner(socket)) return { refused: true };
      const write = pending.then(() => runWriter(params));
      pending = write.then(() => {}, () => {});
      return write;
    },
  };
}
