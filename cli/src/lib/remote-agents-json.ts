import { spawn } from 'child_process';
import { setMaxListeners } from 'node:events';
import chalk from 'chalk';
import {
  SSH_OPTS,
  controlOpts,
  assertValidSshTarget,
  shellQuote,
  REMOTE_STDOUT_MAX_BYTES,
  RemoteUtf8Accumulator,
} from './ssh-exec.js';
import { deviceIdentityArgs, sshTargetFor } from './devices/connect.js';
import { resolveDeviceProfile } from './devices/resolve-profile.js';
import { resolveExplicitTargets } from './devices/resolve-target.js';
import { loadDevices, isDialableDevice, type DeviceProfile } from './devices/registry.js';
import { remoteShellFor, buildWindowsAgentsCommand, buildWindowsToolCommand, stripClixml, type RemoteToolBin } from './hosts/remote-cmd.js';
import { machineId, normalizeHost } from './machine-id.js';

const REMOTE_TIMEOUT_MS = 12_000;

interface RemoteAgentsJsonOptions<T> {
  args: string[];
  bin?: RemoteToolBin;
  noFanoutEnv: string;
  hosts?: string[];
  parse: (stdout: string, machine: string) => T[] | RemoteAgentsJsonParseResult<T>;
  quiet?: boolean;
  onWarning?: (message: string) => void;
  timeoutMs?: number;
  maxAgeMs?: number;
  earlyExit?: {
    isDefinitive: (item: T, machine: string) => boolean;
  };
}

export type SshCaptureFn = (
  target: string,
  remoteCmd: string,
  opts: { timeoutMs: number; signal?: AbortSignal; extraSshArgs?: string[] },
) => Promise<{ code: number | null; stdout: string }>;

export interface GatherRemoteAgentsJsonDeps {
  capture?: SshCaptureFn;
}

export interface RemoteAgentsJsonParseResult<T> {
  items: T[];
  valid: boolean;
}

interface RemoteAgentsJsonResult<T> {
  items: T[];
  deviceCount: number;
  skipped: string[];
  parseFailed: string[];
  answered: string[];
  discoveryFailed: boolean;
  capturedAt: number;
}

export function normalizeRemoteAgentsJsonParse<T>(
  parsed: T[] | RemoteAgentsJsonParseResult<T>,
): RemoteAgentsJsonParseResult<T> {
  return Array.isArray(parsed) ? { items: parsed, valid: true } : parsed;
}

export function parseRemoteAgentsJsonPayload<T>(
  stdout: string,
  machine: string,
  parse: RemoteAgentsJsonOptions<T>['parse'],
): { items: T[]; parseFailed: boolean } {
  const parsed = normalizeRemoteAgentsJsonParse(parse(stripClixml(stdout), machine));
  return parsed.valid
    ? { items: parsed.items, parseFailed: false }
    : { items: [], parseFailed: true };
}

export function remoteAgentsJsonCommand(args: string[], noFanoutEnv: string, os?: string, bin: RemoteToolBin = 'agents'): string {

  if (remoteShellFor(os) === 'powershell') {
    return bin === 'agents'
      ? buildWindowsAgentsCommand({ args, env: { [noFanoutEnv]: '1' } })
      : buildWindowsToolCommand(bin, args, { [noFanoutEnv]: '1' });
  }
  const inner = `${noFanoutEnv}=1 ${bin} ${args.map(shellQuote).join(' ')}`;
  return `bash -lc ${shellQuote(inner)}`;
}

export interface CapturableChild {
  stdout: { on(event: 'data', listener: (chunk: Buffer) => void): unknown } | null;
  on(event: 'error' | 'close', listener: (arg?: number | null) => void): unknown;
  kill(signal?: NodeJS.Signals): unknown;
}

export function captureBoundedStdout(
  child: CapturableChild,
  { timeoutMs, signal }: { timeoutMs: number; signal?: AbortSignal },
): Promise<{ code: number | null; stdout: string }> {

  return new Promise((resolve) => {
    const decoded = new RemoteUtf8Accumulator();
    let stdoutBytes = 0;
    let settled = false;
    const done = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ code, stdout: code === null ? decoded.current() : decoded.end() });
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      done(null);
    }, timeoutMs);
    const onAbort = () => { child.kill('SIGTERM'); done(null); };
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout?.on('data', (data: Buffer) => {
      if (stdoutBytes + data.byteLength > REMOTE_STDOUT_MAX_BYTES) {
        child.kill('SIGKILL');
        done(null);
        return;
      }
      stdoutBytes += data.byteLength;
      decoded.write(data);
    });
    child.on('error', () => done(null));
    child.on('close', (code) => done(code ?? null));
  });
}

const sshCapture: SshCaptureFn = (target, remoteCmd, { timeoutMs, signal, extraSshArgs }) => {
  assertValidSshTarget(target);
  if (signal?.aborted) return Promise.resolve({ code: null, stdout: '' });
  const args = [...SSH_OPTS, ...controlOpts(), ...(extraSshArgs ?? []), target, remoteCmd];
  const child = spawn('ssh', args, { stdio: ['ignore', 'pipe', 'ignore'] });
  return captureBoundedStdout(child, { timeoutMs, signal });
};

export type FanoutTarget = { target: string; machine: string; name: string; os?: string; extraSshArgs?: string[] };
export type FanoutCapture = { code: number | null; stdout: string; capturedAt?: number };

export async function fanoutTargets(hosts?: string[]): Promise<{ targets: FanoutTarget[]; discoveryFailed: boolean }> {
  const self = machineId();
  const targets: FanoutTarget[] = [];

  if (hosts && hosts.length > 0) {
    targets.push(...await resolveExplicitTargets(hosts));
  } else {
    let devices: Record<string, DeviceProfile>;
    try {
      devices = await loadDevices();
    } catch {
      return { targets, discoveryFailed: true };
    }
    for (const device of Object.values(devices)) {
      if (!isDialableDevice(device)) continue;
      if (normalizeHost(device.name) === self) continue;
      const platform = resolveDeviceProfile(device).platform;
      if (!['windows', 'linux', 'macos'].includes(platform)) continue;
      try {
        targets.push({
          target: sshTargetFor(device),
          machine: normalizeHost(device.name),
          name: device.name,
          os: platform,
          extraSshArgs: deviceIdentityArgs(device),
        });
      } catch {
      }
    }
  }
  return { targets, discoveryFailed: false };
}

export function captureFanoutTarget(
  target: FanoutTarget,
  options: { args: string[]; noFanoutEnv: string; bin?: RemoteToolBin; timeoutMs?: number },
  signal?: AbortSignal,
  capture: SshCaptureFn = sshCapture,
): Promise<FanoutCapture> {
  return capture(target.target, remoteAgentsJsonCommand(options.args, options.noFanoutEnv, target.os, options.bin), {
    timeoutMs: options.timeoutMs ?? REMOTE_TIMEOUT_MS,
    signal,
    extraSshArgs: target.extraSshArgs,
  });
}

export const WARM_FANOUT_READS = new Set(['ps --local --json|AGENTS_SESSIONS_LOCAL', 'feed --json|AGENTS_FEED_LOCAL']);

export function warmFanoutKey(args: string[], noFanoutEnv: string): string {
  return `${args.join(' ')}|${noFanoutEnv}`;
}

type DaemonFanout = { targets: FanoutTarget[]; discoveryFailed: boolean; captures: Record<string, FanoutCapture> };

async function readFanoutFromDaemon(args: string[], noFanoutEnv: string, maxAgeMs?: number): Promise<DaemonFanout | undefined> {
  const { callDaemon, DaemonRpcError } = await import('./feed/hub-server.js');
  try {
    return await callDaemon<DaemonFanout>('fleet.fanout', { args, noFanoutEnv, ...(maxAgeMs !== undefined ? { maxAgeMs } : {}) });
  } catch (error) {
    if (error instanceof DaemonRpcError && (error.code === 'DAEMON_UNAVAILABLE' || error.code === 'METHOD_NOT_FOUND')) return undefined;
    throw error;
  }
}

export async function gatherRemoteAgentsJson<T>(
  options: RemoteAgentsJsonOptions<T>,
  deps: GatherRemoteAgentsJsonDeps = {},
): Promise<RemoteAgentsJsonResult<T>> {
  const warn = options.onWarning ?? ((message: string) => process.stderr.write(chalk.gray(message)));
  const capture = deps.capture ?? sshCapture;
  const startedAt = Date.now();
  const warm = !deps.capture && !options.earlyExit && options.timeoutMs === undefined && options.bin === undefined
    && !options.hosts?.length && options.maxAgeMs !== 0
    && WARM_FANOUT_READS.has(warmFanoutKey(options.args, options.noFanoutEnv))
    ? await readFanoutFromDaemon(options.args, options.noFanoutEnv, options.maxAgeMs)
    : undefined;
  const { targets, discoveryFailed } = warm ?? await fanoutTargets(options.hosts);
  if (discoveryFailed) return { items: [], deviceCount: 0, skipped: [], parseFailed: [], answered: [], discoveryFailed: true, capturedAt: startedAt };
  let capturedAt = startedAt;

  const skipped: string[] = [];
  const parseFailed: string[] = [];
  const answered: string[] = [];

  const controller = options.earlyExit ? new AbortController() : undefined;
  if (controller) setMaxListeners(targets.length + 1, controller.signal);
  let earlyResolved = false;

  const results = await Promise.all(targets.map(async (target) => {
    const result = warm ? warm.captures[target.name]! : await captureFanoutTarget(target, options, controller?.signal, capture);
    const cancelled = controller?.signal.aborted ?? false;
    if (result.code !== 0) {
      if (!cancelled) {
        skipped.push(target.name);
        if (!options.quiet) {
          warn(`  ${target.name}: unreachable or no ${options.bin ?? 'agents'} CLI — skipped\n`);
        }
      }
      return [] as T[];
    }
    const parsed = parseRemoteAgentsJsonPayload(result.stdout, target.machine, options.parse);
    if (parsed.parseFailed) {
      if (!cancelled) {
        parseFailed.push(target.name);
        if (!options.quiet) {
          warn(`  ${target.name}: invalid response data — skipped\n`);
        }
      }
      return [] as T[];
    }
    answered.push(target.machine);
    if (result.capturedAt !== undefined) capturedAt = Math.min(capturedAt, result.capturedAt);
    if (controller && options.earlyExit && !earlyResolved
      && parsed.items.some((item) => options.earlyExit!.isDefinitive(item, target.machine))) {
      earlyResolved = true;
      controller.abort();
    }
    return parsed.items;
  }));

  return { items: results.flat(), deviceCount: targets.length, skipped, parseFailed, answered, discoveryFailed: false, capturedAt };
}
