
import type { Command } from 'commander';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import chalk from 'chalk';
import ora from 'ora';
import { getCliVersion } from '../lib/version.js';
import { readAndResolveBundleEnv } from '../lib/secrets-client.js';
import { machineId } from '../lib/session/sync/config.js';
import { assertRegistrableDeviceName } from '../lib/devices/registry.js';
import { isDeviceAuto, resolveDeviceAffinity } from '../lib/smart-launch.js';
import {
  isDeviceInteractive,
  resolveInteractiveDevice,
  interactiveUnsetError,
} from '../lib/devices/interactive-host.js';
import {
  addIgnored,
  getDevice,
  loadDevices,
  loadIgnored,
  loadIgnoredEntries,
  removeDevice,
  removeIgnored,
  upsertDevice,
  writeReachability,
  type DevicePlatform,
  type DeviceProfile,
  type DeviceRegistry,
  type IgnoredDeviceEntry,
} from '../lib/devices/registry.js';
import { resolveDeviceProfile } from '../lib/devices/resolve-profile.js';
import { collectReachabilityWriteBacks, deviceOnlineState } from '../lib/devices/reachability.js';
import {
  nodeToDeviceInput,
  parseTailscaleStatus,
  tailscaleStatusJson,
} from '../lib/devices/tailscale.js';
import { defaultPickerChecked, localLoginUser, planDeviceReconciliation, runDeviceSync, withDefaultUser } from '../lib/devices/sync.js';
import { resolveDeviceTarget, splitUserHost } from '../lib/devices/resolve-target.js';
import { deriveMirroredCwd } from '../lib/project-root.js';
import { clearPendingSentinel } from '../lib/devices/pending.js';
import { getDeviceDiscoveryStatus, setDeviceDiscoveryStatus } from '../lib/devices/discovery-policy.js';
import { isInteractiveTerminal, isPromptCancelled } from './utils.js';
import { hostNameFor, renderSshConfig, SSH_CONFIG_MANAGED_MARK } from '../lib/devices/ssh-config.js';
import {
  ASKPASS_BUNDLE_ENV,
  ASKPASS_KEY_ENV,
  buildSshInvocation,
  deviceIdentityArgs,
  fleetDialTarget,
  isBrowserDrive,
  markFleetRemote,
  writeAskpassShim,
} from '../lib/devices/connect.js';
import { ensureManagedKnownHostsDir, isHostPinned } from '../lib/devices/known-hosts.js';
import { shouldSyncTerminfo, syncTerminfoToDevice, terminfoHostKey } from '../lib/devices/terminfo.js';
import {
  fanOutDevices,
  fleetHealthSkip,
  planFleetTargets,
  remoteFleetTargets,
  peerCommandError,
  type FleetStatusTarget,
} from '../lib/devices/fleet.js';
import {
  fleetCapacity,
  fmtBytes,
  headroom,
  type DeviceStats,
  type Headroom,
} from '../lib/devices/health.js';
import {
  buildFleetHealthReport,
  renderFleetMatrix,
  renderFleetSummary,
  renderFleetWarnings,
  type FleetHealthRow,
} from '../lib/devices/health-report.js';
import { isFreshDeviceStats, loadFleetStats, readStatsCache } from '../lib/devices/stats-cache.js';
import { collectLocalFleetInventory } from '../lib/devices/fleet-inventory.js';
import { checkSyncStatus, countOrphans } from '../lib/drift.js';
import { checkAllClis } from '../lib/teams/agents.js';
import { buildRemoteAgentsInvocation } from '../lib/hosts/remote-cmd.js';
import { stringWidth, stripAnsi, terminalWidth, truncateToWidth } from '../lib/text/width.js';
import { sshExecAsync } from '../lib/ssh-exec.js';
import { crabboxList, crabboxFind, crabboxSshArgv, type CrabboxBox } from '../lib/crabbox/cli.js';
import { boxAddress, boxStatus, fmtIdleShort, fmtExpiresShort, registerLeaseCommand } from './lease.js';
import {
  formatCheckedAge,
  readAuthHealthCache,
  summarizeHostAuth,
} from '../lib/auth-health.js';
import {
  getConfigValue,
  listConfig,
  setConfigValue,
  unsetConfigValue,
  configKeySpec,
  listConfiguredDeviceRoles,
  type ConfigKeySpec,
  type ConfigEntry,
  type ConfiguredDeviceRole,
} from '../lib/device-config.js';
import { autoPoolSkips, autoSkipReason, listWorkerDevices } from '../lib/devices/pool.js';
import { registerCommandGroups, setHelpSections } from '../lib/help.js';

function deviceSummary(
  d: DeviceProfile,
  isSelf = false,
  stats?: DeviceStats,
  isInteractive = false,
  roles?: Record<string, ConfiguredDeviceRole>,
): string {
  d = resolveDeviceProfile(d);
  const addr = hostNameFor(d) ?? chalk.gray('no address');
  const state = deviceOnlineState(d, stats);
  const online =
    state === 'online'
      ? chalk.green('online')
      : state === 'offline'
        ? chalk.gray('offline')
        : chalk.gray('unknown');
  const reach = state === 'online' && d.tailscale && !d.tailscale.direct ? chalk.yellow(' (relayed)') : '';
  const marker = isSelf ? chalk.cyan('▸ ') : '  ';
  const name = isSelf ? chalk.bold.cyan(d.name.padEnd(16)) : chalk.bold(d.name.padEnd(16));
  const here = isSelf ? chalk.cyan('  ← this machine') : '';
  const roleMap = roles ?? listConfiguredDeviceRoles([d.name]);
  const interactive = isInteractive && roleMap[d.name] !== 'personal' ? chalk.yellow('  ★ interactive') : '';
  const role = roleTag(d.name, roleMap);
  return `${marker}${name} ${String(d.platform).padEnd(8)} ${(d.user ? d.user + '@' : '') + addr}  ${online}${reach}${here}${interactive}${role}`;
}

function roleTag(name: string, roles: Record<string, ConfiguredDeviceRole>): string {
  const role = roles[name];
  if (!role) return '';
  if (role === 'worker') return chalk.green('  worker');
  if (role === 'personal') return chalk.yellow('  personal');
  if (role === 'desktop') return chalk.cyan('  desktop');
  return '';
}

const HEADROOM_BADGE: Record<Headroom, string> = {
  idle: chalk.green('○ idle'),
  light: chalk.green('● light'),
  busy: chalk.yellow('● busy'),
  loaded: chalk.red('● loaded'),
  'disk-low': chalk.red('● disk low'),
  unknown: chalk.gray('· —'),
};

function pctCell(v: number | undefined, width: number): string {
  if (v === undefined) return chalk.gray('—'.padStart(width));
  const s = `${Math.round(v)}%`.padStart(width);
  if (v < 40) return chalk.green(s);
  if (v < 75) return chalk.yellow(s);
  return chalk.red(s);
}

const SPEC_WIDTH_MIN = 12;

async function readFleetStatsFromDaemon(devices: string[]): Promise<{ stats: Map<string, DeviceStats>; oldestFetchedAt: number | null; servedFromCache: boolean } | undefined> {
  const { callDaemon, DaemonRpcError } = await import('../lib/feed/hub-server.js');
  try {
    const res = await callDaemon<{ stats: Record<string, DeviceStats>; oldestFetchedAt: number | null; servedFromCache: boolean }>('fleet.list', { devices });
    return { stats: new Map(Object.entries(res.stats)), oldestFetchedAt: res.oldestFetchedAt, servedFromCache: res.servedFromCache };
  } catch (error) {
    if (error instanceof DaemonRpcError && error.code === 'DAEMON_UNAVAILABLE') return undefined;
    throw error;
  }
}

function specText(stats: DeviceStats | undefined): string {
  if (!stats?.ncpu) return '—';
  return `${stats.ncpu}c ${fmtBytes(stats.memTotalBytes)} ${fmtBytes(stats.diskTotalBytes)}`;
}

function specColumnWidth(names: string[], statsMap: Map<string, DeviceStats>): number {
  return Math.max(SPEC_WIDTH_MIN, ...names.map((n) => stringWidth(specText(statsMap.get(n)))));
}

function specCell(stats: DeviceStats | undefined, width: number): string {
  const text = specText(stats);
  return (text === '—' ? chalk.gray : chalk.greenBright)(text.padEnd(width));
}

function listDeviceDescriptions(names: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const n of names) {
    const v = getConfigValue('description', { device: n }).value;
    if (typeof v === 'string' && v.length > 0) out[n] = v;
  }
  return out;
}

function fitDeviceRow(fixed: string, role: string, desc: string, width: number): string {
  const w = (s: string) => stringWidth(stripAnsi(s));
  let over = w(fixed) + w(role) + w(desc) - width;
  if (over > 0 && desc) {
    const text = stripAnsi(desc).slice(2);
    const budget = w(text) - over;
    desc = budget > 0 ? '  ' + chalk.gray(truncateToWidth(text, budget)) : '';
    over = w(fixed) + w(role) + w(desc) - width;
  }
  if (over > 0 && role) role = '';
  return fixed + role + desc;
}

export function renderDeviceTable(
  reg: DeviceRegistry,
  names: string[],
  self: string | undefined,
  statsMap?: Map<string, DeviceStats>,
  full = false,
  interactiveHost?: string,
  opts: { width?: number; ignoredCount?: number } = {},
): string[] {
  if (!statsMap) {
    const roles = listConfiguredDeviceRoles(names);
    return names.map((n) => deviceSummary(reg[n], n === self, undefined, n === interactiveHost, roles));
  }

  const deviceRoles = listConfiguredDeviceRoles(names);
  const specWidth = specColumnWidth(names, statsMap);
  const descriptions = listDeviceDescriptions(names);
  const width = opts.width ?? terminalWidth();
  const lines: string[] = [];
  const head =
    '  ' +
    chalk.gray('device'.padEnd(16)) +
    chalk.gray('platform'.padEnd(8)) +
    ' ' +
    chalk.gray('spec'.padEnd(specWidth)) +
    chalk.gray('load'.padStart(5)) +
    chalk.gray('mem'.padStart(6)) +
    chalk.gray('disk'.padStart(5)) +
    (full ? '  ' + chalk.gray('free/total'.padEnd(12)) : '') +
    '  ' +
    chalk.gray('headroom') +
    '  ' +
    chalk.gray('role') +
    '  ' +
    chalk.gray('description');
  lines.push(head);

  for (const name of names) {
    const d = resolveDeviceProfile(reg[name]);
    const isSelf = name === self;
    const marker = isSelf ? chalk.cyan('▸ ') : '  ';
    const label = isSelf ? chalk.bold.cyan(name.padEnd(16)) : chalk.bold(name.padEnd(16));
    const plat = String(d.platform).padEnd(8);
    const stats = statsMap.get(name);
    const role = roleTag(name, deviceRoles);
    const desc = descriptions[name] ? '  ' + chalk.gray(descriptions[name]) : '';
    const offline = deviceOnlineState(d, stats) === 'offline';
    if (offline) {
      lines.push(
        fitDeviceRow(
          `${marker}${label}${plat} ${specCell(stats, specWidth)}  ${chalk.gray('offline')}`,
          role,
          desc,
          width,
        ),
      );
      continue;
    }
    const relay = !isSelf && d.tailscale?.online && !d.tailscale.direct ? chalk.yellow(' relay') : '';
    const load = pctCell(stats?.loadPercent, 5);
    const mem = pctCell(stats?.memPercent, 6);
    const disk = pctCell(stats?.diskUsedPercent, 5);
    const freeTotal = full
      ? '  ' +
        (stats?.reachable && stats.memTotalBytes
          ? `${fmtBytes(stats.memFreeBytes)}/${fmtBytes(stats.memTotalBytes)}`.padEnd(12)
          : chalk.gray('—'.padEnd(12)))
      : '';
    const badge = HEADROOM_BADGE[headroom(stats)];
    const here = isSelf ? chalk.cyan('  ← this machine') : '';
    const interactive = name === interactiveHost && deviceRoles[name] !== 'personal' ? chalk.yellow('  ★ interactive') : '';
    lines.push(
      fitDeviceRow(
        `${marker}${label}${plat} ${specCell(stats, specWidth)}${load}${mem}${disk}${freeTotal}  ${badge}${relay}${here}${interactive}`,
        role,
        desc,
        width,
      ),
    );
  }

  const cap = fleetCapacity(statsMap.values());
  if (cap.reachable > 0) {
    const freePct = cap.memTotalBytes > 0 ? Math.round((cap.memFreeBytes / cap.memTotalBytes) * 100) : 0;
    let diskFreeBytes = 0;
    for (const s of statsMap.values()) if (s.reachable) diskFreeBytes += s.diskFreeBytes ?? 0;
    lines.push(
      chalk.gray(
        `  Fleet capacity: ${cap.cores} cores · ${fmtBytes(cap.memFreeBytes)} free / ${fmtBytes(cap.memTotalBytes)} RAM (${freePct}% free) · ${fmtBytes(diskFreeBytes)} disk free across ${cap.reachable} reachable device${cap.reachable === 1 ? '' : 's'}`,
      ),
    );
  }
  if (opts.ignoredCount) {
    lines.push(
      chalk.gray(
        `  ${opts.ignoredCount} ignored node${opts.ignoredCount === 1 ? '' : 's'} not listed — 'agents devices list --ignored'`,
      ),
    );
  }
  return lines;
}

export function renderLeasedBoxesSection(boxes: CrabboxBox[], nowSecs: number): string[] {
  if (boxes.length === 0) return [];
  const lines: string[] = [];
  lines.push('');
  lines.push(chalk.bold('Leased boxes') + chalk.gray(' (ephemeral · via crabbox)'));
  lines.push(
    '  ' +
      chalk.gray('box'.padEnd(16)) +
      chalk.gray('class'.padEnd(10)) +
      chalk.gray('address'.padEnd(24)) +
      chalk.gray('status'.padEnd(9)) +
      chalk.gray('idle'.padEnd(12)) +
      chalk.gray('expires'),
  );
  for (const b of boxes) {
    const addr = boxAddress(b) ?? '—';
    lines.push(
      '  ' +
        chalk.cyan(b.slug.padEnd(16)) +
        (b.class ?? '?').padEnd(10) +
        addr.padEnd(24) +
        boxStatus(b).padEnd(9) +
        chalk.gray(fmtIdleShort(b, nowSecs).padEnd(12)) +
        chalk.gray(fmtExpiresShort(b, nowSecs)),
    );
  }
  lines.push(chalk.gray('  Reuse a box with `agents run --box <slug>` · stop with `agents devices lease stop <slug>`'));
  return lines;
}

function loadLeasedBoxesSection(): string[] {
  try {
    const boxes = crabboxList({ secretsBundle: process.env.AGENTS_LEASE_SECRETS_BUNDLE, timeoutMs: 5000 });
    return renderLeasedBoxesSection(boxes, Math.floor(Date.now() / 1000));
  } catch {
    return [];
  }
}

export function showLeasedBoxesSection(opts: { all?: boolean; stats?: boolean }): boolean {
  return opts.all === true && opts.stats !== false;
}

function trySshLeasedBox(name: string, cmd: string[]): boolean {
  let box: CrabboxBox | null;
  try {
    box = crabboxFind(name, { secretsBundle: process.env.AGENTS_LEASE_SECRETS_BUNDLE, timeoutMs: 5000 });
  } catch {
    return false;
  }
  if (!box) return false;
  const sshArgv = crabboxSshArgv(name, { secretsBundle: process.env.AGENTS_LEASE_SECRETS_BUNDLE, timeoutMs: 8000 });
  if (!sshArgv) {
    console.error(chalk.red(`Leased box '${name}' is not reachable yet (status: ${boxStatus(box)}).`));
    process.exit(1);
  }
  const remoteCmd = leasedBoxRemoteCmd(cmd);
  const res = spawnSync(sshArgv[0], [...sshArgv.slice(1), ...remoteCmd], { stdio: 'inherit' });
  process.exit(res.status ?? 1);
}

export function leasedBoxRemoteCmd(cmd: string[]): string[] {

  return isBrowserDrive(cmd) ? markFleetRemote(cmd, { shell: 'posix' }) : cmd;
}

async function mustGetDevice(name: string): Promise<DeviceProfile> {
  const d = await getDevice(name);
  if (!d) {
    console.error(chalk.red(`Unknown device '${name}'. See 'agents devices list'.`));
    process.exit(1);
  }
  return d;
}

async function runInteractiveDeviceSync(): Promise<void> {
  const spinner = ora('Reading tailscale status...').start();
  let nodes;
  try {
    nodes = parseTailscaleStatus(tailscaleStatusJson());
  } catch (err: any) {
    spinner.fail(err.message);
    process.exit(1);
  }
  const [reg, ignored] = await Promise.all([loadDevices(), loadIgnored()]);
  const registered = new Set(Object.keys(reg));
  spinner.stop();

  if (nodes.length === 0) {
    console.log(chalk.gray('No tailscale nodes found.'));
    return;
  }

  const { checkbox } = await import('@inquirer/prompts');
  let selected: string[];
  try {
    selected = await checkbox({
      message: 'Your fleet — uncheck a device to remove and stop suggesting it:',
      pageSize: Math.min(nodes.length, 20),
      choices: nodes.map((n) => {
        const flags = [n.platform, n.online ? undefined : 'offline', n.sharee ? 'shared' : undefined, ignored.has(n.name) ? 'ignored' : undefined]
          .filter(Boolean)
          .join(', ');
        return { value: n.name, name: `${n.name}  ${chalk.gray(`(${flags})`)}`, checked: defaultPickerChecked(n, registered, ignored) };
      }),
    });
  } catch (err) {
    if (isPromptCancelled(err)) {
      console.log(chalk.gray('Cancelled — no changes.'));
      return;
    }
    throw err;
  }

  const byName = new Map(nodes.map((n) => [n.name, n]));
  const plan = planDeviceReconciliation(byName.keys(), selected, registered, ignored);
  const localUser = localLoginUser();
  for (const name of plan.toRegister) {
    const input = withDefaultUser(nodeToDeviceInput(byName.get(name)!), reg[name]?.user, localUser);
    await upsertDevice(name, input);
    setDeviceDiscoveryStatus(name, 'approved');
  }
  for (const name of plan.toUnignore) await removeIgnored(name);
  for (const name of plan.toRemove) await removeDevice(name);
  for (const name of plan.toIgnore) {
    await addIgnored(name);
    setDeviceDiscoveryStatus(name, 'ignored');
  }

  const parts = [
    chalk.green(`${plan.toRegister.length} registered`),
    plan.toRemove.length ? chalk.yellow(`${plan.toRemove.length} removed`) : null,
    plan.toIgnore.length ? chalk.gray(`${plan.toIgnore.length} ignored`) : null,
  ].filter(Boolean);
  console.log(parts.join(chalk.gray(' · ')));
}

interface RemoteDoctorJson {
  clis?: FleetHealthRow['clis'];
  sync?: FleetHealthRow['sync'];
  orphans?: FleetHealthRow['orphans'];
  auth?: FleetHealthRow['auth'];
  fleet?: FleetHealthRow['inventory'];
}

async function localHealthRow(self: string, stats?: DeviceStats): Promise<FleetHealthRow> {
  return {
    name: self,
    platform: process.platform === 'darwin' ? 'macos' : process.platform,
    version: getCliVersion(),
    stats,
    clis: checkAllClis(),
    sync: checkSyncStatus(process.cwd()),
    orphans: countOrphans(),
    inventory: await collectLocalFleetInventory(process.cwd()),
  };
}

async function probeRemoteFleetStatus(target: FleetStatusTarget): Promise<import('../lib/fleet-status.js').FleetStatusRow> {
  const isWin = /^win/i.test((target.platform ?? '').trim());
  const env = isWin ? undefined : { PATH: '$HOME/.agents/.cache/shims:$HOME/.local/bin:$PATH' };
  const cmd = buildRemoteAgentsInvocation(['devices', 'list', '--local', '--json'], undefined, isWin ? 'windows' : undefined, env);
  const res = await sshExecAsync(target.dialTarget, cmd, { timeoutMs: 15000, multiplex: true, extraSshArgs: target.extraSshArgs });
  if (res.code !== 0) {
    throw new Error(res.timedOut ? 'timed out' : peerCommandError(target.name, res.stderr, res.code));
  }
  return JSON.parse(res.stdout) as import('../lib/fleet-status.js').FleetStatusRow;
}

async function probeRemoteHealth(target: FleetStatusTarget): Promise<Omit<FleetHealthRow, 'name' | 'platform' | 'stats'>> {
  const isWin = /^win/i.test((target.platform ?? '').trim());
  const env = isWin ? undefined : { PATH: '$HOME/.agents/.cache/shims:$HOME/.local/bin:$PATH' };
  const versionCmd = buildRemoteAgentsInvocation(['--version'], undefined, isWin ? 'windows' : undefined, env);
  const versionRes = await sshExecAsync(target.dialTarget, versionCmd, { timeoutMs: 15000, multiplex: true, extraSshArgs: target.extraSshArgs });
  const version = versionRes.code === 0 ? versionRes.stdout.trim().split(/\s+/)[0] || null : null;

  const doctorCmd = buildRemoteAgentsInvocation(['doctor', '--json'], undefined, isWin ? 'windows' : undefined, env);
  const doctorRes = await sshExecAsync(target.dialTarget, doctorCmd, { timeoutMs: 30000, multiplex: true, extraSshArgs: target.extraSshArgs });
  if (doctorRes.code !== 0) {
    throw new Error(doctorRes.timedOut ? 'timed out' : (doctorRes.stderr.trim() || `exit ${doctorRes.code ?? 'unknown'}`));
  }
  const parsed = JSON.parse(doctorRes.stdout) as RemoteDoctorJson;
  return {
    version,
    clis: parsed.clis ?? {},
    sync: parsed.sync ?? [],
    orphans: parsed.orphans ?? [],
    auth: parsed.auth,
    inventory: parsed.fleet,
  };
}

function deviceConfigJson(name: string): Record<string, unknown> | undefined {
  const config: Record<string, unknown> = {};
  for (const entry of listConfig({ device: name })) {
    if (entry.source !== 'device') continue;
    config[entry.spec.yamlKey] = entry.value;
  }
  return Object.keys(config).length > 0 ? config : undefined;
}

async function runFleetStatus(opts: { json?: boolean; strict?: boolean; stats?: boolean; refresh?: boolean; live?: boolean; local?: boolean; verbose?: boolean }): Promise<void> {
  const reg = await loadDevices();
  const self = machineId();
  const forceRefresh = Boolean(opts.refresh || opts.live);

  if (opts.local) {
    const { publishLocalFleetStatus } = await import('../lib/fleet-status.js');
    const row = await publishLocalFleetStatus(self);
    if (opts.json) console.log(JSON.stringify(row, null, 2));
    else console.log(`${self}: ${row.agents.running} running agent(s), ${row.agents.live} live`);
    return;
  }
  const planned = planFleetTargets(reg);
  const probeable = planned.filter((t) => !t.skip).map((t) => t.device);
  const statsMap = opts.stats === false
    ? new Map<string, DeviceStats>()
    : (await loadFleetStats(probeable, { forceRefresh, selfName: self })).stats;

  await writeReachability(collectReachabilityWriteBacks(reg, statsMap)).catch(() => {});

  const rows: FleetHealthRow[] = [await localHealthRow(self, statsMap.get(self))];
  const remoteTargets: FleetStatusTarget[] = remoteFleetTargets(planned, self)
    .map((t) => ({
      name: t.device.name,
      platform: resolveDeviceProfile(t.device).platform,
      skip: fleetHealthSkip(t.skip, statsMap.get(t.device.name)),
      dialTarget: fleetDialTarget(t.device),
      extraSshArgs: deviceIdentityArgs(t.device),
    }));
  const remote = await fanOutDevices(remoteTargets, probeRemoteHealth);
  for (const result of remote) {
    const profile = reg[result.name];
    if (result.status === 'ok' && result.value) {
      rows.push({
        name: result.name,
        platform: profile?.platform,
        stats: statsMap.get(result.name),
        ...result.value,
      });
    } else {
      rows.push({
        name: result.name,
        platform: profile?.platform,
        stats: statsMap.get(result.name),
        skipped: result.reason ? String(result.reason) : undefined,
        error: result.error,
        clis: {},
        sync: [],
        orphans: [],
      });
    }
  }

  const authCache = readAuthHealthCache();
  for (const row of rows) {
    if (!row.auth) row.auth = summarizeHostAuth(authCache, row.name);
    const profile = reg[row.name];
    if (profile) {
      row.online = deviceOnlineState(profile, statsMap.get(row.name));
      row.lastSeen = profile.tailscale?.lastSeen ?? profile.reachability?.checkedAt;
    }
  }

  const probeErrors: Record<string, string> = {};
  try {
    const { publishLocalFleetStatus, readFleetStatus, writeFleetStatusRows } = await import('../lib/fleet-status.js');
    const selfRow = await publishLocalFleetStatus(self);
    const mirror = readFleetStatus();
    const now = Date.now();
    const AGENT_STATUS_STALE_MS = 3 * 60_000;
    const toRead = remoteTargets.filter((t) => {
      if (t.skip) return false;
      if (forceRefresh) return true;
      const row = mirror[t.name];
      return !row || now - row.capturedAt > AGENT_STATUS_STALE_MS;
    });
    if (toRead.length > 0) {
      const gathered = await fanOutDevices(toRead, probeRemoteFleetStatus, { perDeviceTimeoutMs: 20_000 });
      const updates: Record<string, import('../lib/fleet-status.js').FleetStatusRow> = {};
      for (const g of gathered) {
        if (g.status === 'ok' && g.value) updates[g.name] = { ...g.value, host: g.name };
        else {
          probeErrors[g.name] = g.error ?? g.status;
          if (!opts.json && g.error?.startsWith('older agents-cli')) console.error(chalk.yellow(`${g.name}: ${g.error}`));
        }
      }
      if (Object.keys(updates).length > 0) writeFleetStatusRows(updates);
    }
    const union = readFleetStatus();
    for (const row of rows) {
      const r = row.name === self ? selfRow : union[row.name];
      if (r) row.agents = r.agents;
    }
  } catch {
  }

  const report = buildFleetHealthReport(rows, new Date(), { self });
  if (opts.json) {
    const interactiveHost = getConfigValue('interactive.host').value as string | undefined;
    console.log(JSON.stringify({
      ...report,
      devices: report.devices.map((row) => {
        const registered = reg[row.name];
        const config = deviceConfigJson(row.name);
        return {
          ...row,
          ...(probeErrors[row.name] ? { agentsProbeError: probeErrors[row.name] } : {}),
          profile: registered ? resolveDeviceProfile(registered) : { name: row.name },
          interactive: row.name === interactiveHost,
          ...(config ? { config } : {}),
        };
      }),
    }, null, 2));
  } else if (opts.verbose) {
    for (const line of renderFleetWarnings(report)) console.log(line);
    console.log();
    for (const line of renderFleetMatrix(report)) console.log(line);
  } else {
    for (const line of renderFleetSummary(report, { self })) console.log(line);
  }
  if (opts.strict && report.hasWarnings) process.exitCode = 1;
}

interface ListOptions {
  json?: boolean;
  stats?: boolean;
  full?: boolean;
  refresh?: boolean;
  live?: boolean;
  all?: boolean;
  health?: boolean;
  verbose?: boolean;
  strict?: boolean;
  local?: boolean;
  ignored?: boolean;
}

function printIgnored(json: boolean): void {
  const entries: IgnoredDeviceEntry[] = loadIgnoredEntries();
  if (json) {
    process.stdout.write(JSON.stringify(entries, null, 2) + '\n');
    return;
  }
  if (entries.length === 0) {
    console.log(chalk.gray("No ignored nodes. 'agents devices ignore <name>' dismisses one — it won't be re-suggested."));
    return;
  }
  console.log(chalk.bold(`Ignored nodes (${entries.length})`));
  for (const e of entries) {
    const age = formatCheckedAge(Date.parse(e.ignoredAt));
    console.log(`  ${chalk.bold(e.name.padEnd(24))} ${chalk.gray(`${age} · dismissed on ${e.ignoredOn}`)}`);
  }
  console.log(chalk.gray("Undo one with 'agents devices register <name>'."));
}

async function reportRolePool(): Promise<void> {
  const roles = listConfiguredDeviceRoles(Object.keys(await loadDevices()));
  const workers = listWorkerDevices({ roles });
  if (workers.length > 0) {
    console.log(chalk.gray(`\`--device auto\` now picks only from: ${workers.join(', ')}`));
  } else {
    console.log(chalk.gray('No device is marked worker, so `--device auto` still considers every online device.'));
  }
  console.log(chalk.gray('Sync it to the fleet with `agents repos push`.'));
}

function warnDismissedElsewhere(name: string): boolean {
  const otherDismissals = loadIgnoredEntries().filter((e) => e.name === name);
  if (otherDismissals.length === 0 && getDeviceDiscoveryStatus(name) !== 'ignored') return false;
  const boxes = [...new Set(otherDismissals.map((e) => e.ignoredOn))].sort().join(', ') || 'another box';
  console.error(
    chalk.yellow(`'${name}' is still dismissed on: ${boxes}, so it stays ignored fleet-wide`) +
      chalk.gray(` until you run \`agents devices register ${name}\` there.`),
  );
  return true;
}

export function writeSshConfigInclude(
  reg: DeviceRegistry,
  home: string = os.homedir(),
): { file: string; included: boolean; skipped?: string } {
  const dir = path.join(home, '.ssh', 'config.d');
  const file = path.join(dir, 'agents');
  let existing: string | undefined;
  try {
    existing = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      return { file, included: false, skipped: `could not read ${file} to confirm agents-cli owns it: ${(err as Error).message}` };
    }
  }
  if (existing !== undefined && !existing.includes(SSH_CONFIG_MANAGED_MARK)) {
    return { file, included: false, skipped: `${file} was not written by agents-cli; left it unchanged` };
  }
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, renderSshConfig(reg), { mode: 0o600 });
  } catch (err) {
    return { file, included: false, skipped: `could not write ${file}: ${err instanceof Error ? err.message : String(err)}` };
  }
  let included = false;
  try {
    included = /^\s*Include\s+\S*config\.d\/agents\b/m.test(fs.readFileSync(path.join(home, '.ssh', 'config'), 'utf8'));
  } catch {
  }
  return { file, included };
}

async function reportSshConfigInclude(): Promise<void> {
  const { file, included, skipped } = writeSshConfigInclude(await loadDevices());
  if (skipped) {
    console.error(chalk.yellow(`SSH config not updated: ${skipped}.`));
    return;
  }
  console.log(chalk.gray(`Wrote ${file}`) + (included ? '' : chalk.gray('  (add `Include config.d/agents` to ~/.ssh/config once to use it from plain ssh)')));
}

function registerDevicesCommands(program: Command): void {
  const devicesCmd = program
    .command('devices')
    .description('Registry of SSH device profiles (platform, user, address, auth), self-populated from Tailscale.');

  setHelpSections(devicesCmd, {
    examples: `
      Discover & register:
        agents devices sync            # pick which tailscale nodes to keep (TTY); writes ~/.ssh/config.d/agents
        agents devices sync --yes      # register all non-ignored nodes
        agents devices register box user@box.example  # add a machine tailscale does not know
        agents devices ignore ipad165  # dismiss a node so it's never re-suggested
        agents devices register ipad165               # undo a dismissal
        agents devices list --ignored  # list dismissed nodes (when / which machine)

      Inspect:
        agents devices list            # what's registered (★ = interactive host)
        agents devices list --health   # online/offline rollup + what needs attention
        agents devices lease list      # disposable crabbox devices available for reuse

      Configure a device:
        agents devices config mac-mini                       # settings menu (TTY) / print (piped)
        agents devices config mac-mini role worker           # where --device auto may place agents
        agents devices config mark-1 description "gpu box"   # one-line purpose, shown in the list
        agents devices config mac-mini agents.max-concurrent 4
        agents devices disable mac-mini                       # leave the auto-placement pool (auto-launch.enabled off)
        agents devices enable mac-mini                        # rejoin it

      Across the fleet:
        agents upgrade --all             # roll out the latest agents-cli everywhere
        agents ssh --all uname -a        # run a command on every online device
        agents view --device all         # every box: installed harnesses, accounts, usage
        agents doctor --devices --refresh  # live sign-in check for every account on every box
    `,
  });

  registerLeaseCommand(devicesCmd);

  registerCommandGroups(devicesCmd, [
    { title: 'Discover & register', names: ['sync', 'register', 'ignore', 'remove'] },
    { title: 'Inspect', names: ['list', 'show', 'pick'] },
    { title: 'Disposable devices', names: ['lease'] },
    { title: 'Configure a device', names: ['config', 'enable', 'disable'] },
  ]);

  devicesCmd
    .command('sync')
    .description('Ingest `tailscale status --json` into device profiles and write the ~/.ssh/config.d/agents include. In a terminal, opens a checkbox to register/unregister nodes; with --yes, registers every non-ignored node.')
    .option('--yes', 'skip the picker; register all discovered non-ignored nodes')
    .action(async (opts: { yes?: boolean }) => {
      if (isInteractiveTerminal() && !opts.yes) {
        await runInteractiveDeviceSync();
        await reportSshConfigInclude();
        return;
      }
      const spinner = ora('Reading tailscale status...').start();
      try {
        const res = await runDeviceSync();
        for (const name of res.syncedNames) setDeviceDiscoveryStatus(name, 'approved');
        const extra = res.pending.length ? chalk.gray(` (${res.pending.length} new)`) : '';
        spinner.succeed(`Synced ${res.synced} device${res.synced === 1 ? '' : 's'} from Tailscale${extra}`);
      } catch (err: any) {
        spinner.fail(err.message);
        process.exit(1);
      }
      await reportSshConfigInclude();
    });

  const registerCmd = devicesCmd
    .command('register <name> [target]')
    .description("Register a device: a discovered tailscale node by name, or any machine by address with [target] (user@host or host). Clears a dismissal made with `ignore`, and records the approval in this box's device doc (fleet.discovery), unioned fleet-wide.")
    .option('--platform <platform>', 'windows | linux | macos (with [target]; default: probed on first dial)')
    .action(async (name: string, target: string | undefined, opts: { platform?: string }) => {
      try {
        const wasIgnored = getDeviceDiscoveryStatus(name) === 'ignored' || loadIgnoredEntries().some((e) => e.name === name);
        if (target) {
          assertRegistrableDeviceName(name);
          const { host, user } = splitUserHost(target);
          const isIp = /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
          await removeIgnored(name);
          const d = await upsertDevice(name, {
            platform: (opts.platform as DevicePlatform) ?? undefined,
            user,
            address: { via: 'manual', dnsName: isIp ? undefined : host, ip: isIp ? host : undefined },
          });
          setDeviceDiscoveryStatus(name, 'approved');
          clearPendingSentinel(name);
          console.log(chalk.green(`Registered '${name}'`) + chalk.gray(` (${d.platform}, ${user ? user + '@' : ''}${host})`));
        } else {
          if (opts.platform) throw new Error('--platform applies only with a [target] address; a tailscale node reports its own platform.');
          let node: ReturnType<typeof parseTailscaleStatus>[number] | undefined;
          let tailscaleError: unknown;
          try {
            node = parseTailscaleStatus(tailscaleStatusJson()).find((n) => n.name === name);
          } catch (err) {
            tailscaleError = err;
          }
          if (!node) {
            if (wasIgnored) {
              await removeIgnored(name);
              setDeviceDiscoveryStatus(name, undefined);
              clearPendingSentinel(name);
              if (warnDismissedElsewhere(name)) return;
              console.log(chalk.green(`No longer ignoring '${name}'`) + chalk.gray(" — it is not a current tailscale node; 'agents devices sync' registers it once it appears."));
              return;
            }
            if (tailscaleError) throw tailscaleError;
            console.error(chalk.red(`'${name}' is not a current tailscale node. Pass its address to add it by hand: agents devices register ${name} <user@host>`));
            process.exit(1);
          }
          await removeIgnored(name);
          const d = await upsertDevice(name, nodeToDeviceInput(node));
          setDeviceDiscoveryStatus(name, 'approved');
          clearPendingSentinel(name);
          console.log(chalk.green(`Registered '${name}'`) + chalk.gray(` (${d.platform})`));
        }
        warnDismissedElsewhere(name);
      } catch (err: any) {
        console.error(chalk.red(err.message));
        process.exit(1);
      }
    });
  setHelpSections(registerCmd, {
    examples: `
      agents devices register mac-mini                    # a node 'agents devices sync' discovered
      agents devices register lab user@lab.example.com    # a machine tailscale does not know
      agents devices register win --platform windows admin@10.0.0.7
      agents devices register old-laptop                  # undo 'agents devices ignore old-laptop'
    `,
  });

  devicesCmd
    .command('ignore <name>')
    .description("Dismiss a node and record the decision in this box's device doc (fleet.ignored), unioned fleet-wide (also removes it locally).")
    .action(async (name: string) => {
      try {
        await removeDevice(name);
        await addIgnored(name);
        setDeviceDiscoveryStatus(name, 'ignored');
        clearPendingSentinel(name);
        console.log(chalk.green(`Ignored '${name}'`) + chalk.gray(" — it won't be suggested again. Undo with `agents devices register " + name + "`."));
      } catch (err: any) {
        console.error(chalk.red(err.message));
        process.exit(1);
      }
    });

  const parseConfigValueInput = (spec: ConfigKeySpec, raw: string): unknown => {
    switch (spec.type) {
      case 'int': {
        const n = Number(raw);
        if (!Number.isInteger(n)) throw new Error(`Config key '${spec.name}' expects an integer, got '${raw}'.`);
        return n;
      }
      case 'bool': {
        if (raw === 'on' || raw === 'true') return true;
        if (raw === 'off' || raw === 'false') return false;
        throw new Error(`Config key '${spec.name}' expects on/off (or true/false), got '${raw}'.`);
      }
      default:
        return raw;
    }
  };

  const writeJson = (payload: unknown): void => {
    process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
  };

  const deviceConfigEntries = (name: string) =>
    listConfig({ device: name }).filter((e) => e.spec.scope === 'device');

  const entryValueText = (e: ConfigEntry): string => {
    if (e.source === 'default') return chalk.gray('— (default)');
    const tag = e.source === 'fleet' ? chalk.yellow('  (fleet default)') : e.source === 'user' ? chalk.gray('  (user scope)') : '';
    return chalk.cyan(JSON.stringify(e.value)) + tag;
  };

  const printDevicesConfig = (name: string, json: boolean): void => {
    const entries = deviceConfigEntries(name);
    if (json) {
      const config: Record<string, unknown> = {};
      for (const e of entries) config[e.spec.name] = { value: e.value ?? null, source: e.source };
      writeJson({ device: name, config });
      return;
    }
    console.log(chalk.bold(`Config for '${name}'`));
    for (const e of entries) {
      console.log(`  ${e.spec.name.padEnd(24)} ${entryValueText(e)}${chalk.gray(`  ${e.spec.description}`)}`);
    }
  };

  const printFleetConfig = (json: boolean): void => {
    const entries = listConfig({ fleet: true }).filter((e) => e.spec.scope === 'device');
    if (json) {
      const config: Record<string, unknown> = {};
      for (const e of entries) config[e.spec.name] = { value: e.value ?? null, source: e.source };
      writeJson({ fleet: true, config });
      return;
    }
    console.log(chalk.bold('Fleet-wide config defaults') + chalk.gray('  (every device inherits these unless it overrides the key)'));
    for (const e of entries) {
      const value = e.value === undefined ? chalk.gray('— (default)') : chalk.cyan(JSON.stringify(e.value));
      console.log(`  ${e.spec.name.padEnd(24)} ${value}${chalk.gray(`  ${e.spec.description}`)}`);
    }
  };

  const runDevicesConfig = async (
    name: string | undefined,
    key: string | undefined,
    valueParts: string[],
    opts: { unset?: boolean; json?: boolean; quiet?: boolean; fleet?: boolean },
  ): Promise<void> => {
    const spec = key ? configKeySpec(key) : undefined;

    if (opts.fleet) {
      if (spec && spec.scope === 'user') {
        throw new Error(`Config key '${spec.name}' is user-scope (already fleet-wide) — --fleet does not apply.`);
      }
      if (opts.unset) {
        if (!spec) throw new Error('--unset needs a key: agents devices config --fleet <key> --unset');
        unsetConfigValue(spec!.name, { fleet: true });
        if (opts.quiet) return;
        if (opts.json) writeJson({ fleet: true, key: spec!.name, value: null, source: 'default' });
        else console.log(chalk.green(`Unset ${spec!.name}`) + chalk.gray(' in the fleet defaults.'));
        return;
      }
      if (spec && valueParts.length > 0) {
        let value: unknown;
        if (spec.type === 'string-list') {
          const existing = (getConfigValue(spec.name, { fleet: true }).value as string[] | undefined) ?? [];
          value = [...existing, valueParts.join(' ')];
        } else {
          value = parseConfigValueInput(spec, valueParts.join(' '));
        }
        setConfigValue(spec.name, value, { fleet: true });
        if (opts.quiet) return;
        if (opts.json) writeJson({ fleet: true, key: spec.name, value, source: 'fleet' });
        else console.log(chalk.green(`Set ${spec.name} = ${JSON.stringify(value)}`) + chalk.gray(' as the fleet-wide default.'));
        return;
      }
      if (spec) {
        const entry = getConfigValue(spec.name, { fleet: true });
        if (opts.quiet) return;
        if (opts.json) writeJson({ fleet: true, key: spec.name, value: entry.value ?? null, source: entry.source });
        else console.log(`  ${spec.name.padEnd(24)} ${entryValueText(entry)}${chalk.gray(`  ${spec.description}`)}`);
        return;
      }
      printFleetConfig(Boolean(opts.json));
      return;
    }

    if (!spec || spec.scope === 'device') await mustGetDevice(name!);

    if (opts.unset) {
      if (!spec) throw new Error('--unset needs a key: agents devices config <name> <key> --unset');
      unsetConfigValue(spec.name, { device: name });
      if (opts.quiet) return;
      if (opts.json) writeJson({ device: name, key: spec.name, value: null, source: 'default' });
      else console.log(chalk.green(`Unset ${spec.name}`) + chalk.gray(` on '${name}' — falls back to the fleet default / built-in behavior.`));
      if (spec.name === 'role' && !opts.json) {
        await reportRolePool();
      }
      return;
    }

    if (spec && valueParts.length > 0) {
      let value: unknown;
      if (spec.type === 'string-list') {
        const existing = (getConfigValue(spec.name, { device: name }).value as string[] | undefined) ?? [];
        value = [...existing, valueParts.join(' ')];
      } else {
        value = parseConfigValueInput(spec, valueParts.join(' '));
      }
      setConfigValue(spec.name, value, { device: name });
      if (opts.quiet) return;
      if (opts.json) writeJson({ device: name, key: spec.name, value, source: 'device' });
      else console.log(chalk.green(`Set ${spec.name} = ${JSON.stringify(value)}`) + chalk.gray(` on '${name}'.`));
      if (spec.name === 'role' && !opts.json) {
        await reportRolePool();
      }
      return;
    }

    if (spec) {
      const entry = getConfigValue(spec.name, { device: name });
      if (opts.quiet) return;
      if (opts.json) {
        writeJson({ device: name, key: spec.name, value: entry.value ?? null, source: entry.source });
      } else {
        console.log(`  ${spec.name.padEnd(24)} ${entryValueText(entry)}${chalk.gray(`  ${spec.description}`)}`);
      }
      return;
    }

    if (opts.json || !isInteractiveTerminal()) {
      printDevicesConfig(name!, Boolean(opts.json));
      return;
    }
    await runDevicesConfigMenu(name!);
  };

  const runDevicesConfigMenu = async (name: string): Promise<void> => {
    const { select, input, confirm } = await import('@inquirer/prompts');
    const DONE = '__done__';
    try {
      for (;;) {
        const entries = deviceConfigEntries(name);
        const picked = await select<string>({
          message: `Config for '${name}' — pick a key to edit (writes the device layer):`,
          pageSize: Math.min(entries.length + 1, 20),
          choices: [
            ...entries.map((e) => {
              const value =
                e.source !== 'default'
                  ? entryValueText(e)
                  : chalk.gray(
                      e.spec.defaultValue !== undefined
                        ? `default: ${JSON.stringify(e.spec.defaultValue)}`
                        : 'unset (default)',
                    );
              return { value: e.spec.name, name: `${e.spec.name.padEnd(24)} ${value}  ${chalk.gray(e.spec.description)}` };
            }),
            { value: DONE, name: 'Done' },
          ],
        });
        if (picked === DONE) return;
        const spec = configKeySpec(picked);
        if (spec.type === 'bool') {
          const current = getConfigValue(picked, { device: name }).value as boolean | undefined;
          const next = await confirm({
            message: `${picked} — enable?`,
            default: current ?? (spec.defaultValue as boolean | undefined) ?? true,
          });
          setConfigValue(picked, next, { device: name });
          console.log(chalk.green(`Set ${picked} = ${next}`) + chalk.gray(` on '${name}'.`));
        } else if (spec.type === 'string-list') {
          const text = await input({ message: `${picked} — append an entry (empty to go back):` });
          if (text.trim().length > 0) {
            const existing = (getConfigValue(picked, { device: name }).value as string[] | undefined) ?? [];
            setConfigValue(picked, [...existing, text.trim()], { device: name });
            console.log(chalk.green(`Noted on '${name}':`) + ` ${text.trim()}`);
          }
        } else {
          const current = getConfigValue(picked, { device: name }).value;
          const raw = await input({
            message: `${picked}:`,
            default: current === undefined ? undefined : String(current),
          });
          if (raw.trim().length === 0) continue;
          const value = parseConfigValueInput(spec, raw.trim());
          setConfigValue(spec.name, value, { device: name });
          console.log(chalk.green(`Set ${spec.name} = ${JSON.stringify(value)}`) + chalk.gray(` on '${name}'.`));
        }
      }
    } catch (err) {
      if (isPromptCancelled(err)) return;
      throw err;
    }
  };

  const configCmd = devicesCmd
    .command('config [name] [key] [value...]')
    .description(
      'Get, set, or unset a device’s settings (agent cap, ssh overrides, auto-launch, notes). ' +
        'Bare opens an interactive settings menu (TTY) or prints the resolved config (piped). ' +
        'Per-device values live in the tracked devices/<name>/agents.yaml config: block; --fleet targets the ' +
        'fleet-wide defaults (central fleet.defaults.config) every device inherits unless it overrides the key.',
    )
    .option('--fleet', 'target the fleet-wide defaults layer instead of a device (first positional is the key)')
    .option('--unset', 'reset the key at that layer (a device key then inherits the fleet default)')
    .option('--json', 'output machine-readable JSON (each key carries its source: device | fleet | default)')
    .action(async (name: string | undefined, key: string | undefined, valueParts: string[] | undefined, opts: { fleet?: boolean; unset?: boolean; json?: boolean }) => {
      try {
        if (opts.fleet) {
          const fleetValue = [key, ...(valueParts ?? [])].filter((v): v is string => v !== undefined);
          await runDevicesConfig(undefined, name, fleetValue, opts);
          return;
        }
        if (!name) {
          throw new Error('Missing device name. Usage: agents devices config <name> [key] [value] — or --fleet <key> <value> for the fleet-wide defaults.');
        }
        await runDevicesConfig(name, key, valueParts ?? [], opts);
      } catch (err: any) {
        console.error(chalk.red(err.message));
        process.exit(1);
      }
    });
  setHelpSections(configCmd, {
    examples: `
      agents devices config mac-mini                            # settings menu (TTY) / print config (piped)
      agents devices config mac-mini agents.max-concurrent 4    # cap concurrent agents on mac-mini
      agents devices config mac-mini auto-launch.enabled        # read the effective value back
      agents devices config mac-mini auto-launch.enabled --unset # inherit the fleet default again
      agents devices config --fleet auto-launch.enabled off     # fleet-wide default (all devices)
      agents devices config --fleet agents.max-concurrent 2     # every box caps at 2 unless it overrides
      agents devices config --fleet                             # print the fleet defaults layer
      agents devices config mac-mini notes "runs the releases"  # append an operator note
      agents devices config win-mini ssh.auth password          # password auth…
      agents devices config win-mini ssh.bundle muqsit          # …from this secrets bundle
      agents devices config worker ssh.identity-file ~/.ssh/worker_ed25519
      agents devices config mac-mini role worker                 # where --device auto may place agents (--unset clears it)
      agents devices config mark-1 description "gpu box — cuda 12.4"  # one line, shown in the devices list
      agents devices config mac-mini auto-launch.enabled off    # exclude from AGI EXT auto-launch
      agents devices config mac-mini auto-launch.preferred on   # boost in auto-launch ranking
      agents devices config zion interactive.host zion          # user scope: where agents show YOU artifacts
      agents devices config mac-mini --json                     # machine-readable, per-key source
    `,
    notes: `
      Keys: role (worker|personal|desktop; marking any device worker makes
      --device auto pick only the marked workers, and personal/desktop boxes
      are never picked; --unset clears it), description (one line saying
      what the box is for, 80 characters, shown in the devices list),
      agents.max-concurrent, daemon.enabled,
      tmux.enabled, browser.remote-control,
      browser.task-idle-minutes, browser.profile,
      notes, ssh.user, ssh.auth (key|password), ssh.bundle, ssh.bundle-key,
      ssh.identity-file, platform (windows|linux|macos|unknown),
      auto-launch.enabled, auto-launch.preferred — plus the user-scope
      interactive.host (stored centrally; the device name is syntax only).

      Three layers, read in order — built-in default < fleet default
      (--fleet, central fleet.defaults.config) < per-device value
      (devices/<name>/agents.yaml config:). Both files are tracked and sync
      with 'agents repos push/pull'; per-device files are conflict-free because
      each machine writes only its own folder. --unset removes the value at
      the targeted layer, so a device key falls back to the fleet default.

      Booleans take on/off (or true/false). 'notes' appends one entry per
      invocation. ssh.* / platform / user overlay the discovered registry
      profile at dial time. daemon.enabled takes effect
      when the daemon reloads or restarts on that device. Machine-local keys
      (daemon.enabled, tmux.enabled, browser.remote-control,
      browser.task-idle-minutes, browser.profile) can only be read or set on
      the device itself; --fleet still writes a fleet-wide default those boxes
      inherit until they override.

      configure, note, set, set-interactive, prefer, and unprefer are deleted;
      use this command directly (auto-launch.preferred, interactive.host, or
      any other key). enable/disable stay as first-class sugar over
      auto-launch.enabled.
    `,
  });

  const runList = async (opts: ListOptions = {}, cmd?: Command) => {
    if (opts.ignored) {
      printIgnored(Boolean(opts.json));
      return;
    }
    if (opts.local || opts.health || opts.strict || opts.verbose) {
      const verbose = opts.verbose ?? Boolean(cmd?.optsWithGlobals().verbose);
      await runFleetStatus({ ...opts, verbose });
      return;
    }
    const reg = await loadDevices();
    const names = Object.keys(reg).sort();
    const interactiveHost = getConfigValue('interactive.host').value as string | undefined;
    if (names.length === 0) {
      if (opts.json) {
        process.stdout.write('[]\n');
        return;
      }
      console.log(chalk.gray("No devices. Run 'agents devices sync' or 'agents devices register <name> <user@host>'."));
      return;
    }
    const self = machineId();
    const forceRefresh = Boolean(opts.refresh || opts.live);

    let statsMap: Map<string, DeviceStats> | undefined;
    let freshness: { oldestFetchedAt: number | null; servedFromCache: boolean } | undefined;
    if (opts.stats !== false) {
      const probeable = planFleetTargets(reg)
        .filter((t) => !t.skip)
        .map((t) => t.device);
      const cache = readStatsCache();
      const willSsh = forceRefresh || probeable.some((d) => d.name !== self && (!cache[d.name] || !isFreshDeviceStats(cache[d.name])));
      const spinner = willSsh && isInteractiveTerminal()
        ? ora(`Probing ${probeable.length} device${probeable.length === 1 ? '' : 's'}…`).start()
        : undefined;
      try {
        const res = (forceRefresh ? undefined : await readFleetStatsFromDaemon(probeable.map((d) => d.name)))
          ?? await loadFleetStats(probeable, { forceRefresh, selfName: self });
        statsMap = res.stats;
        freshness = res;
      } finally {
        spinner?.stop();
      }
      if (statsMap) await writeReachability(collectReachabilityWriteBacks(reg, statsMap)).catch(() => {});
    }

    if (opts.json) {
      const jsonRoles = listConfiguredDeviceRoles(names);
      const poolSkips = autoPoolSkips(names, { roles: jsonRoles });
      process.stdout.write(JSON.stringify(names.map((name) => {
        const config = deviceConfigJson(name);
        const health = statsMap?.get(name);
        const description = getConfigValue('description', { device: name }).value;
        return {
          ...resolveDeviceProfile(reg[name]),
          interactive: name === interactiveHost,
          ...(jsonRoles[name] ? { role: jsonRoles[name] } : {}),
          ...(typeof description === 'string' && description ? { description } : {}),
          autoPool: poolSkips.get(name) === null,
          autoSkip: autoSkipReason(poolSkips.get(name) ?? null, health, reg[name].tailscale?.online !== false),
          ...(config ? { config } : {}),
          ...(health ? { health: { ...health, headroom: headroom(health) } } : {}),
        };
      }), null, 2) + '\n');
      return;
    }

    console.log(chalk.bold(`Devices (${names.length})`));
    const ignoredCount = loadIgnoredEntries().length;
    for (const line of renderDeviceTable(reg, names, self, statsMap, opts.full, interactiveHost, { ignoredCount })) console.log(line);
    if (freshness?.servedFromCache && freshness.oldestFetchedAt != null) {
      console.log(chalk.gray(`  updated ${formatCheckedAge(freshness.oldestFetchedAt)} — pass --refresh (--live) for a live probe`));
    }
    if (showLeasedBoxesSection(opts)) {
      for (const line of loadLeasedBoxesSection()) console.log(line);
    }
  };

  devicesCmd.action(runList);

  devicesCmd
    .command('enable <name>')
    .description('Put a device back in the automatic-placement pool (clears auto-launch.enabled)')
    .action(async (name: string) => {
      try {
        await mustGetDevice(name);
        await runDevicesConfig(name, 'auto-launch.enabled', [], { unset: true, quiet: true });
        console.log(chalk.green(`Enabled '${name}'`) + chalk.gray(' for automatic placement.'));
      } catch (err: any) {
        console.error(chalk.red(err.message));
        process.exit(1);
      }
    });

  devicesCmd
    .command('disable <name>')
    .description('Drop a device from every automatic-placement path (sets auto-launch.enabled off)')
    .action(async (name: string) => {
      try {
        await mustGetDevice(name);
        await runDevicesConfig(name, 'auto-launch.enabled', ['off'], { quiet: true });
        console.log(chalk.green(`Disabled '${name}'`) + chalk.gray(' for automatic placement.'));
      } catch (err: any) {
        console.error(chalk.red(err.message));
        process.exit(1);
      }
    });

  const listCmd = devicesCmd
    .command('list')
    .alias('ls')
    .description('List registered devices with platform, spec (cores/RAM/disk), live load/mem/disk headroom, role, and description. --health adds the fleet health rollup; --ignored lists dismissed nodes.')
    .option('--json', 'output effective device profiles, config, and health as a JSON array (with --health: the health report; with --ignored: the dismissals)')
    .option('--no-stats', 'skip the live resource probe (instant; names/addresses only)')
    .option('--refresh', 'force a live probe of every device, bypassing the cache')
    .option('--live', 'alias of --refresh (shorter to type)')
    .option('-f, --full', 'full mode: add per-device core count and free/total memory')
    .option('--all', 'also show ephemeral leased boxes (live crabbox call; may need bundle secrets)')
    .option('--health', 'fleet health at a glance: online/offline rollup and a NEEDS ATTENTION list, each with its fix command')
    .option('--verbose', 'with --health: the full per-device auth/CLI/sync/version grid')
    .option('--strict', 'with --health: exit non-zero when any device has drift or is unreachable')
    .option('--local', "this machine only: print THIS host's status row (resource stats + live-agent workload) — what the health rollup reads from each peer over ssh")
    .option('--ignored', 'list dismissed tailscale nodes — what was dismissed, when, and on which machine')
    .action(runList);
  setHelpSections(listCmd, {
    examples: `
      agents devices list                    # devices, spec, load/mem/disk, role, description
      agents devices list --health           # what is offline, drifted, or signed out, with the fix
      agents devices list --health --verbose # the full auth/CLI/sync/version grid
      agents devices list --health --strict  # exit 1 when anything needs attention (CI / scripts)
      agents devices list --ignored          # dismissed nodes; 'agents devices register <name>' undoes one
      agents devices list --json             # machine-readable profiles + config + health
    `,
    notes: `
      Dismissals live in each box's tracked device doc
      (devices/<host>/agents.yaml fleet.ignored) and sync with 'agents repo
      push/pull'; the effective list is their cross-box union. An ignored
      node never enters the registry, so only --ignored shows it.
    `,
  });

  const csvList = (s?: string): string[] | undefined =>
    s ? s.split(',').map((x) => x.trim()).filter(Boolean) : undefined;

  devicesCmd
    .command('pick')
    .description('Print the device automatic placement would choose for offloaded machine work (the suite, a build) — least-loaded, reachable, POSIX, never the box you are sitting at. Writes just the name to stdout so scripts can consume it.')
    .option('--json', 'output the pick plus every candidate and exclusion reason')
    .option('--platform <list>', 'comma-separated platforms to allow (default: linux,macos)')
    .action(async (opts: { json?: boolean; platform?: string }) => {
      const { resolveWorkerDevice } = await import('../lib/devices/worker-pick.js');
      let plan;
      try {
        plan = await resolveWorkerDevice({ platforms: csvList(opts.platform) });
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exitCode = 1;
        return;
      }
      if (opts.json) {
        console.log(JSON.stringify(plan, null, 2));
        return;
      }
      const detail = plan.candidates
        .map((c) => `${c.device}:${c.loadPercent === undefined ? '?' : `${Math.round(c.loadPercent)}%`}`)
        .join(' ');
      console.error(chalk.gray(`[agents] worker=${plan.device}${plan.isLocal ? ' (this machine)' : ''}  candidates: ${detail}`));
      console.log(plan.device);
    });
  devicesCmd
    .command('show <name>')
    .description('Show the full profile for one device.')
    .action(async (name: string) => {
      const d = await mustGetDevice(name);
      console.log(JSON.stringify(d, null, 2));
    });

  devicesCmd
    .command('remove <name>')
    .alias('rm')
    .description('Remove a device from the registry.')
    .action(async (name: string) => {
      const ok = await removeDevice(name);
      if (!ok) {
        console.error(chalk.red(`Unknown device '${name}'.`));
        process.exit(1);
      }
      setDeviceDiscoveryStatus(name, undefined);
      console.log(chalk.green(`Removed device '${name}'`));
    });

}

export function parseArgvJson(raw: string, log: (line: string) => void = (line) => console.error(line)): string[] | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch (error) {
    log(`--argv is not valid JSON: ${(error as Error).message}`);
    log(`Expected a JSON array of strings, e.g. --argv '["uptime","-p"]'`);
    return undefined;
  }
  if (!Array.isArray(parsed)) {
    log('--argv must be a JSON ARRAY of strings.');
    return undefined;
  }
  const bad = parsed.findIndex((token) => typeof token !== 'string');
  if (bad >= 0) {
    log(`--argv element ${bad} is ${typeof parsed[bad]}, not a string.`);
    log('Every element is one argv token; numbers and objects have no argv meaning.');
    return undefined;
  }
  return parsed as string[];
}

function registerSshWrapper(program: Command): void {
  const sshCmd = program
    .command('ssh [name] [cmd...]')
    .description('Connect to a registered device, or run a command on every online one with --all. Preflights reachability, picks the right shell, and authenticates (key or password-from-bundle).')
    .allowUnknownOption()
    .option('--argv <json>', 'run a JSON array of argv tokens with exact per-token fidelity (no shell splitting)')
    .option('--all', 'run the command on every online registered device (this one included) and print one row per device; offline devices are skipped')
    .addHelpText('after', `
Examples:
  agents ssh yosemite-s0                     # interactive login (mirrors your project dir)
  agents ssh win-mini                        # interactive login
  agents ssh win-mini hostname               # run a command (PowerShell on Windows)
  agents ssh yosemite-s0 uptime              # run a command (POSIX)
  agents ssh auto                            # affinity-pick a device (same engine as 'agents run --device auto')
  agents ssh --all uname -a                  # run on every online device, one result row each
  agents ssh box --argv '["agents","feed","post","--title","two words","a & b"]'
                                             # exact tokens: spaces and metacharacters survive

Devices come from 'agents devices'. Password auth pulls the secret from a
secrets bundle via an askpass shim — the password never touches argv.
'auto' picks a remote device by 14-day usage; a pick landing on this machine
is refused with a clear message instead of self-dialing.

An interactive login with no command mirrors the home-relative directory you
launched from — 'agents ssh yosemite-s0' from ~/src/app lands in ~/src/app on
the target when it exists, else the remote home. Same portable-cwd rule as
'agents run --device'. Passing a command keeps the remote home.

A 'browser …' command is stamped AGENTS_FLEET_REMOTE so the target's
browser.remote-control consent gate applies, same as 'browser <verb> --device <name>'.

--argv takes a JSON array of strings and delivers each element as exactly ONE
token on the peer, so a token containing a space, '&', '|', '$' or a quote
arrives intact. The positional form keeps its existing semantics — the remote
shell parses it — so the two are mutually exclusive rather than interchangeable.
`)
    .action(async (name: string | undefined, cmd: string[], opts: { argv?: string; all?: boolean }) => {
      if (opts.all) {
        const words = name === undefined ? cmd : [name, ...cmd];
        if (opts.argv !== undefined && words.length > 0) {
          console.error(chalk.red('Pass either --argv <json> or a positional command, not both.'));
          process.exit(1);
        }
        const tokens = opts.argv !== undefined ? parseArgvJson(opts.argv) : words;
        if (!tokens || tokens.length === 0) {
          console.error(chalk.red('Usage: agents ssh --all <cmd...>'));
          process.exit(1);
        }
        const { runOnEveryDevice } = await import('../lib/devices/fleet-rollout.js');
        await runOnEveryDevice(tokens, { argv: opts.argv !== undefined });
        return;
      }
      if (name === undefined) {
        console.error(chalk.red("Name a device: agents ssh <name> [cmd...], or run on every device with 'agents ssh --all <cmd...>'."));
        process.exit(1);
      }
      if (opts.argv !== undefined && cmd.length > 0) {
        console.error(chalk.red('Pass either --argv <json> or a positional command, not both.'));
        console.error(chalk.gray('--argv delivers exact tokens; the positional form is parsed by the remote shell.'));
        process.exit(1);
      }
      let argvTokens: string[] | undefined;
      if (opts.argv !== undefined) {
        argvTokens = parseArgvJson(opts.argv);
        if (!argvTokens) process.exit(1);
        if (argvTokens.length === 0) {
          console.error(chalk.red('--argv needs at least one token (the program to run).'));
          process.exit(1);
        }
        cmd = argvTokens;
      }
      if (name === '__askpass') {
        await runAskpass();
        return;
      }
      let target = name;
      if (isDeviceInteractive(name)) {
        const pinned = resolveInteractiveDevice();
        if (!pinned) {
          console.error(chalk.red(interactiveUnsetError()));
          process.exit(1);
        }
        process.stderr.write(chalk.gray(`[agents] device=interactive → ${pinned}\n`));
        target = pinned;
      }
      if (isDeviceAuto(name)) {
        const plan = resolveDeviceAffinity({});
        if (!plan.host) {
          console.error(chalk.red(`'auto' picked this machine — 'agents ssh' connects to a remote device. Pass a device name; see 'agents devices list'.`));
          process.exit(1);
        }
        process.stderr.write(chalk.gray(`[agents] device=auto → ${plan.host}\n`));
        target = plan.host;
      }
      const resolvedTarget = await resolveDeviceTarget(target);
      if (!resolvedTarget) {
        trySshLeasedBox(target, cmd);
        console.error(chalk.red(`Unknown device '${target}'. See 'agents devices list'.`));
        process.exit(1);
      }
      const device = resolveDeviceProfile(resolvedTarget);

      if (device.tailscale && !device.tailscale.online) {
        console.error(chalk.red(`Device '${device.name}' is offline (Tailscale last saw it ${device.tailscale.lastSeen ?? 'a while ago'}).`));
        console.error(chalk.gray("Run 'agents devices sync' to refresh reachability."));
        process.exit(1);
      }
      if (device.tailscale?.online && !device.tailscale.direct) {
        console.error(chalk.yellow(`Note: connection to '${device.name}' is relayed (DERP ${device.tailscale.relay ?? '?'}) — expect higher latency.`));
      }

      try {
        const shim = writeAskpassShim();
        ensureManagedKnownHostsDir();
        const addr = hostNameFor(device);
        const pinned = addr ? isHostPinned(addr) : false;
        const mirrorCwd = cmd.length === 0 ? deriveMirroredCwd(process.cwd()) : undefined;
        const { args, env } = buildSshInvocation(device, cmd, shim, { pinned }, { interactiveCwd: mirrorCwd, ...(argvTokens ? { argv: true } : {}) });

        if (cmd.length === 0 && shouldSyncTerminfo({ term: process.env.TERM, shell: device.shell, interactive: process.stdout.isTTY ?? false })) {
          const { args: tinfoArgs, env: tinfoEnv } = buildSshInvocation(device, ['tic', '-x', '-'], shim, { pinned });
          syncTerminfoToDevice({ device, host: terminfoHostKey(device, addr), term: process.env.TERM, sshArgs: tinfoArgs, sshEnv: tinfoEnv });
        }

        const res = spawnSync('ssh', args, {
          stdio: 'inherit',
          env: { ...process.env, ...env },
        });
        process.exit(res.status ?? 1);
      } catch (err: any) {
        console.error(chalk.red(err.message));
        process.exit(1);
      }
    });

  void sshCmd;
}

async function runAskpass(): Promise<void> {
  const bundle = process.env[ASKPASS_BUNDLE_ENV];
  const key = process.env[ASKPASS_KEY_ENV] ?? 'password';
  if (!bundle) {
    console.error(`askpass: ${ASKPASS_BUNDLE_ENV} not set`);
    process.exit(1);
  }
  const agentOnly = true;
  try {
    const { env } = await readAndResolveBundleEnv(bundle, { caller: 'agents ssh', keys: [key], keyMode: 'storage', agentOnly });
    const value = env[key];
    if (value === undefined) {
      console.error(`askpass: key '${key}' not found in bundle '${bundle}'`);
      process.exit(1);
    }
    process.stdout.write(value);
  } catch (err: any) {
    console.error(`askpass: ${err?.message ?? err}`);
    process.exit(1);
  }
}

export function registerSshCommands(program: Command): void {
  registerSshWrapper(program);
  registerDevicesCommands(program);
}
