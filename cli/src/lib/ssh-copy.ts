import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import chalk from 'chalk';
import { isDeviceAuto, resolveDeviceAffinity } from './smart-launch.js';
import {
  interactiveUnsetError,
  isDeviceInteractive,
  resolveInteractiveDevice,
} from './devices/interactive-host.js';
import { type DeviceProfile } from './devices/registry.js';
import { resolveDeviceProfile } from './devices/resolve-profile.js';
import { resolveDeviceTarget } from './devices/resolve-target.js';
import { isSelfHost } from './devices/self-host.js';
import { hostNameFor } from './devices/ssh-config.js';
import { ensureManagedKnownHostsDir, hostKeyCheckingOpts, isHostPinned } from './devices/known-hosts.js';
import {
  ASKPASS_BUNDLE_ENV,
  ASKPASS_KEY_ENV,
  buildSshInvocation,
  deviceIdentityArgs,
  pwshQuote,
  sshTargetFor,
  writeAskpassShim,
} from './devices/connect.js';
import { controlOpts } from './ssh-exec.js';

export const DEFAULT_SSH_COPY_TIMEOUT_SEC = 300;
export const MAX_SSH_COPY_TIMEOUT_SEC = 3600;

const DEVICE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const WIN_DRIVE_RE = /^[A-Za-z]:[\\/]/;
const WIN_DRIVE_ROOT_RE = /^[A-Za-z]:[\\/]?$/;

export type CopyEndpoint =
  | { kind: 'local'; path: string }
  | { kind: 'remote'; device: string; path: string };

export interface ParsedSshCopyArgs {
  src: string;
  dst: string;
  mkdir: boolean;
  recursive: boolean;
  timeoutSec: number;
  json: boolean;
  help: boolean;
}

export interface CopyPlan {
  direction: 'upload' | 'download';
  deviceSpec: string;
  localPath: string;
  remotePath: string;
}

export interface SshCopyResult {
  src: string;
  dst: string;
  bytes: number;
  durationMs: number;
  device: string;
}

export function parseCopyTimeoutSec(raw: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`--timeout expects a positive integer in seconds (1-${MAX_SSH_COPY_TIMEOUT_SEC}), got ${JSON.stringify(raw)}.`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_SSH_COPY_TIMEOUT_SEC) {
    throw new Error(`--timeout must be between 1 and ${MAX_SSH_COPY_TIMEOUT_SEC} seconds, got ${raw}.`);
  }
  return value;
}

export function parseSshCopyArgs(tokens: readonly string[]): ParsedSshCopyArgs {
  let mkdir = false;
  let recursive = false;
  let json = false;
  let help = false;
  let timeoutSec = DEFAULT_SSH_COPY_TIMEOUT_SEC;
  const positionals: string[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok === '--') {
      positionals.push(...tokens.slice(i + 1));
      break;
    }
    if (tok === '-h' || tok === '--help') {
      help = true;
      continue;
    }
    if (tok === '--mkdir') {
      mkdir = true;
      continue;
    }
    if (tok === '-r' || tok === '--recursive') {
      recursive = true;
      continue;
    }
    if (tok === '--json') {
      json = true;
      continue;
    }
    if (tok === '--timeout') {
      const next = tokens[++i];
      if (next === undefined) throw new Error('--timeout requires a value in seconds.');
      timeoutSec = parseCopyTimeoutSec(next);
      continue;
    }
    if (tok.startsWith('--timeout=')) {
      timeoutSec = parseCopyTimeoutSec(tok.slice('--timeout='.length));
      continue;
    }
    if (tok.startsWith('-')) {
      throw new Error(`Unknown option ${JSON.stringify(tok)} for 'agents ssh cp'.`);
    }
    positionals.push(tok);
  }

  if (help) {
    return { src: '', dst: '', mkdir, recursive, timeoutSec, json, help: true };
  }
  if (positionals.length !== 2) {
    throw new Error('Usage: agents ssh cp <src> <dst> [--mkdir] [-r|--recursive] [--timeout <sec>] [--json]');
  }
  return { src: positionals[0]!, dst: positionals[1]!, mkdir, recursive, timeoutSec, json, help: false };
}

export function parseCopyEndpoint(spec: string): CopyEndpoint {
  if (!spec || WIN_DRIVE_RE.test(spec)) return { kind: 'local', path: spec };
  const colon = spec.indexOf(':');
  if (colon <= 0) return { kind: 'local', path: spec };
  const prefix = spec.slice(0, colon);
  if (!DEVICE_NAME_RE.test(prefix)) return { kind: 'local', path: spec };
  const remotePath = spec.slice(colon + 1);
  if (!remotePath) {
    throw new Error(`Remote endpoint ${JSON.stringify(spec)} is missing a path after ':'.`);
  }
  return { kind: 'remote', device: prefix, path: remotePath };
}

export function planSshCopy(src: string, dst: string): CopyPlan {
  const from = parseCopyEndpoint(src);
  const to = parseCopyEndpoint(dst);
  if (from.kind === 'remote' && to.kind === 'remote') {
    throw new Error('Transferring between two remote devices is not supported; pass one local path and one <device>:<path>.');
  }
  if (from.kind === 'local' && to.kind === 'local') {
    throw new Error('One of <src> or <dst> must be remote (<device>:<path>).');
  }
  if (from.kind === 'local' && to.kind === 'remote') {
    return { direction: 'upload', deviceSpec: to.device, localPath: from.path, remotePath: to.path };
  }
  const remoteFrom = from as { kind: 'remote'; device: string; path: string };
  const localTo = to as { kind: 'local'; path: string };
  return { direction: 'download', deviceSpec: remoteFrom.device, localPath: localTo.path, remotePath: remoteFrom.path };
}

export function looksLikeSshCopyInvocation(tokens: readonly string[]): boolean {
  try {
    const parsed = parseSshCopyArgs(tokens);
    if (parsed.help) return true;
    planSshCopy(parsed.src, parsed.dst);
    return true;
  } catch {
    return false;
  }
}

export function remoteParentDir(remotePath: string, shell: DeviceProfile['shell']): string | null {
  const isWin = shell === 'powershell';
  const endsWithSep = isWin ? /[\\/]$/.test(remotePath) : remotePath.endsWith('/');
  const trimmed = remotePath.replace(isWin ? /[\\/]+$/ : /\/+$/, '');
  if (!trimmed || trimmed === '~' || trimmed === '/' || trimmed === '.') return null;
  if (isWin && WIN_DRIVE_ROOT_RE.test(trimmed)) return null;
  if (endsWithSep) return trimmed;
  const parent = isWin ? path.win32.dirname(trimmed) : path.posix.dirname(trimmed);
  if (!parent || parent === '.' || parent === '~' || parent === '/' || parent === trimmed) return null;
  if (isWin && WIN_DRIVE_ROOT_RE.test(parent)) return null;
  return parent;
}

export function normalizeScpLocalPath(localPath: string): string {
  if (!localPath || WIN_DRIVE_RE.test(localPath) || path.isAbsolute(localPath)) return localPath;
  const colon = localPath.indexOf(':');
  if (colon === -1) return localPath;
  const slash = localPath.indexOf('/');
  const backslash = localPath.indexOf('\\');
  const firstSep = slash === -1 ? backslash : backslash === -1 ? slash : Math.min(slash, backslash);
  if (firstSep === -1 || colon < firstSep) return `./${localPath}`;
  return localPath;
}

export function buildRemoteMkdirInvocation(
  device: DeviceProfile,
  remotePath: string,
  askpassShimPath: string,
  hostKey: { pinned?: boolean; knownHostsFile?: string } = {},
): { args: string[]; env: Record<string, string> } | null {
  const dir = remoteParentDir(remotePath, device.shell);
  if (!dir) return null;
  if (device.shell === 'powershell') {
    const homePrefix = dir.startsWith('~/') || dir.startsWith('~\\');
    const expr = homePrefix
      ? `Join-Path -Path $HOME -ChildPath ${pwshQuote(dir.slice(2))}`
      : pwshQuote(dir);
    const script = `$__d = ${expr}; New-Item -ItemType Directory -Force -Path $__d | Out-Null`;
    return buildSshInvocation(device, [script], askpassShimPath, hostKey, { multiplex: true });
  }
  if (dir.startsWith('~/')) {
    return buildSshInvocation(
      device,
      ['sh', '-c', 'mkdir -p -- "$HOME/$1"', 'sh', dir.slice(2)],
      askpassShimPath,
      hostKey,
      { argv: true, multiplex: true },
    );
  }
  return buildSshInvocation(device, ['mkdir', '-p', '--', dir], askpassShimPath, hostKey, { argv: true, multiplex: true });
}

export function buildScpInvocation(
  device: DeviceProfile,
  localPath: string,
  remotePath: string,
  direction: 'upload' | 'download',
  askpassShimPath: string,
  hostKey: { pinned?: boolean; knownHostsFile?: string } = {},
  opts: { recursive?: boolean; multiplex?: boolean } = {},
): { args: string[]; env: Record<string, string> } {
  const resolved = resolveDeviceProfile(device);
  const target = sshTargetFor(resolved);
  const env: Record<string, string> = {};
  const args: string[] = [
    ...hostKeyCheckingOpts(hostKey.pinned ?? false, hostKey.knownHostsFile),
    '-o', 'ConnectTimeout=10',
  ];

  if (resolved.auth.method === 'password') {
    if (!resolved.auth.bundle) {
      throw new Error(`Device '${resolved.name}' uses password auth but has no secrets bundle. Set one with \`agents devices config ${resolved.name} ssh.bundle <name>\`.`);
    }
    env.SSH_ASKPASS = askpassShimPath;
    env.SSH_ASKPASS_REQUIRE = 'force';
    env[ASKPASS_BUNDLE_ENV] = resolved.auth.bundle;
    env[ASKPASS_KEY_ENV] = resolved.auth.bundleKey ?? 'password';
    args.push('-o', 'PreferredAuthentications=password', '-o', 'PubkeyAuthentication=no', '-o', 'NumberOfPasswordPrompts=1');
  } else {
    args.push('-o', 'BatchMode=yes');
    args.push(...deviceIdentityArgs(resolved));
  }

  const mux = opts.multiplex !== false ? controlOpts() : [];
  if (mux.length > 0) args.push(...mux);
  else args.push('-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3');
  if (opts.recursive) args.push('-r');

  const safeLocalPath = normalizeScpLocalPath(localPath);
  const remoteArg = `${target}:${remotePath}`;
  args.push('--');
  if (direction === 'upload') args.push(safeLocalPath, remoteArg);
  else args.push(remoteArg, safeLocalPath);
  return { args, env };
}

export function measureLocalBytes(localPath: string): number {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(localPath);
  } catch {
    return 0;
  }
  if (!stat.isDirectory()) return stat.size;
  let total = 0;
  for (const entry of fs.readdirSync(localPath, { withFileTypes: true })) {
    const full = path.join(localPath, entry.name);
    if (entry.isDirectory()) total += measureLocalBytes(full);
    else if (entry.isFile()) {
      try {
        total += fs.statSync(full).size;
      } catch {
      }
    }
  }
  return total;
}

function sshCopyHelpText(): string {
  return [
    'Usage: agents ssh cp <src> <dst> [options]',
    '',
    'Copy a file or directory to or from a registered device using its SSH config and auth.',
    'One endpoint must be local and the other <device>:<remotePath>.',
    '',
    'Options:',
    '  --mkdir            Create the parent directory before copying (remote on upload, local on download)',
    '  -r, --recursive    Copy directories recursively',
    `  --timeout <sec>    Bound transfer time in seconds (default ${DEFAULT_SSH_COPY_TIMEOUT_SEC}, max ${MAX_SSH_COPY_TIMEOUT_SEC})`,
    '  --json             Print { src, dst, bytes, durationMs, device }',
    '  -h, --help         Show this help',
    '',
    'Examples:',
    "  agents ssh cp zion:'~/Screenshots/CleanShot 2026.png' /tmp/clip.png",
    "  agents ssh cp ./dist/out.html yosemite-s0:'~/artifacts/out.html' --mkdir --json",
  ].join('\n');
}

export async function runSshCopy(tokens: readonly string[]): Promise<void> {
  let parsed: ParsedSshCopyArgs;
  try {
    parsed = parseSshCopyArgs(tokens);
  } catch (err: any) {
    console.error(chalk.red(err?.message ?? String(err)));
    process.exit(1);
  }
  if (parsed.help) {
    console.log(sshCopyHelpText());
    return;
  }

  let plan: CopyPlan;
  try {
    plan = planSshCopy(parsed.src, parsed.dst);
  } catch (err: any) {
    console.error(chalk.red(err?.message ?? String(err)));
    process.exit(1);
  }

  let targetSpec = plan.deviceSpec;
  if (isDeviceInteractive(targetSpec)) {
    const pinned = resolveInteractiveDevice();
    if (!pinned) {
      console.error(chalk.red(interactiveUnsetError()));
      process.exit(1);
    }
    if (!parsed.json) process.stderr.write(chalk.gray(`[agents] device=interactive → ${pinned}\n`));
    targetSpec = pinned;
  } else if (isDeviceAuto(targetSpec)) {
    const affinity = resolveDeviceAffinity({});
    if (!affinity.host) {
      console.error(chalk.red("'auto' picked this machine — pass a remote device name; see 'agents devices list'."));
      process.exit(1);
    }
    if (!parsed.json) process.stderr.write(chalk.gray(`[agents] device=auto → ${affinity.host}\n`));
    targetSpec = affinity.host;
  }

  const resolvedTarget = await resolveDeviceTarget(targetSpec);
  if (!resolvedTarget) {
    console.error(chalk.red(`Unknown device '${targetSpec}'. See 'agents devices list'.`));
    process.exit(1);
  }
  const device = resolveDeviceProfile(resolvedTarget);

  if (isSelfHost(device.name) || isSelfHost(targetSpec)) {
    console.error(chalk.red(`Refusing to copy to this machine ('${device.name}'). Use local cp instead.`));
    process.exit(1);
  }
  if (device.tailscale && !device.tailscale.online) {
    console.error(chalk.red(`Device '${device.name}' is offline (Tailscale last saw it ${device.tailscale.lastSeen ?? 'a while ago'}).`));
    console.error(chalk.gray("Run 'agents devices sync' to refresh reachability."));
    process.exit(1);
  }

  if (plan.direction === 'upload') {
    if (!fs.existsSync(plan.localPath)) {
      console.error(chalk.red(`Local source does not exist: ${plan.localPath}`));
      process.exit(1);
    }
    if (fs.statSync(plan.localPath).isDirectory() && !parsed.recursive) {
      console.error(chalk.red(`Local source '${plan.localPath}' is a directory; pass -r/--recursive.`));
      process.exit(1);
    }
  } else if (parsed.mkdir) {
    const endsWithSep = plan.localPath.endsWith('/') || plan.localPath.endsWith(path.sep);
    const dirToCreate = endsWithSep ? plan.localPath : path.dirname(plan.localPath);
    if (dirToCreate && dirToCreate !== '.') fs.mkdirSync(dirToCreate, { recursive: true });
  }

  const localDstExistedAsDir =
    plan.direction === 'download' &&
    fs.existsSync(plan.localPath) &&
    fs.statSync(plan.localPath).isDirectory();

  const startedAt = Date.now();
  const timeoutMs = parsed.timeoutSec * 1000;
  try {
    const shim = writeAskpassShim();
    ensureManagedKnownHostsDir();
    const addr = hostNameFor(device);
    const pinned = addr ? isHostPinned(addr) : false;

    if (plan.direction === 'upload' && parsed.mkdir) {
      const mkdirInv = buildRemoteMkdirInvocation(device, plan.remotePath, shim, { pinned });
      if (mkdirInv) {
        const mk = spawnSync('ssh', mkdirInv.args, {
          encoding: 'utf-8',
          timeout: timeoutMs,
          env: { ...process.env, ...mkdirInv.env },
        });
        if (mk.error?.message?.includes('ETIMEDOUT') || mk.signal === 'SIGTERM') {
          console.error(chalk.red(`Timed out after ${parsed.timeoutSec}s creating remote directory on '${device.name}'.`));
          process.exit(1);
        }
        if (mk.status !== 0) {
          console.error(chalk.red(mk.stderr?.trim() || `Failed to create remote directory on '${device.name}' (exit ${mk.status ?? 1}).`));
          process.exit(mk.status ?? 1);
        }
      }
    }

    const scpInv = buildScpInvocation(
      device,
      plan.localPath,
      plan.remotePath,
      plan.direction,
      shim,
      { pinned },
      { recursive: parsed.recursive },
    );
    const remainingMs = Math.max(1000, timeoutMs - (Date.now() - startedAt));
    const res = spawnSync('scp', scpInv.args, {
      encoding: 'utf-8',
      timeout: remainingMs,
      env: { ...process.env, ...scpInv.env },
    });
    if (res.error?.message?.includes('ETIMEDOUT') || res.signal === 'SIGTERM') {
      console.error(chalk.red(`Copy timed out after ${parsed.timeoutSec}s.`));
      process.exit(1);
    }
    if (res.status !== 0) {
      const msg = res.stderr?.trim() || res.error?.message || `scp exited with code ${res.status ?? 1}`;
      console.error(chalk.red(msg));
      process.exit(res.status ?? 1);
    }

    const measuredPath = plan.direction === 'download' && localDstExistedAsDir
      ? path.join(plan.localPath, path.posix.basename(plan.remotePath.replace(/\\/g, '/')))
      : plan.localPath;
    const result: SshCopyResult = {
      src: parsed.src,
      dst: parsed.dst,
      bytes: measureLocalBytes(measuredPath),
      durationMs: Date.now() - startedAt,
      device: device.name,
    };
    if (parsed.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`Copied ${result.src} → ${result.dst} (${result.bytes} B in ${result.durationMs} ms)`);
    }
  } catch (err: any) {
    console.error(chalk.red(err?.message ?? String(err)));
    process.exit(1);
  }
}
