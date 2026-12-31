
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'yaml';
import { getDaemonConfigDir } from './state.js';
import { atomicWriteFileSync } from './fs-atomic.js';
import { LOG_LEVELS, parseLogLevel, type LogLevel } from './daemon/diagnostics.js';

export type DaemonServiceId =
  | 'self-heal'
  | 'self-update'
  | 'account-state'
  | 'account-auth'
  | 'device-probe'
  | 'state-dir-check'
  | 'session-index'
  | 'session-title'
  | 'auth-sync'
  | 'usage-sync'
  | 'daemon-heartbeat'
  | 'tmux-reap'
  | 'session-state'
  | 'feed-stream'
  | 'session-summarizer'
  | 'attention-notify'
  | 'page-comments'
  | 'harness-update';

interface DaemonServiceDef {
  id: DaemonServiceId;
  title: string;
  description: string;
}

export const DAEMON_SERVICES: DaemonServiceDef[] = [
  {
    id: 'self-heal',
    title: 'Self-heal registry',
    description: 'Repairs shims, PATH, shadowing, and resource drift on a schedule.',
  },
  {
    id: 'self-update',
    title: 'Self-update',
    description: 'Checks npm for a newer agents-cli, installs + verifies it, then exits so the OS supervisor relaunches onto the new code (PHNX-3695).',
  },
  {
    id: 'account-state',
    title: 'Account usage refresh',
    description: 'Refreshes account quota/usage on its own tick (PHNX-3608: independent circuit breaker from account-auth).',
  },
  {
    id: 'account-auth',
    title: 'Account auth refresh',
    description: 'Publishes this host\'s fleet-status row and refreshes auth health on its own slower tick (PHNX-3608: independent circuit breaker from account-state).',
  },
  {
    id: 'device-probe',
    title: 'Device probe',
    description: 'Discovers Tailscale devices and surfaces pending ones for registration, and keeps the placement snapshot `--device auto` reads current while placement was used in the last day.',
  },
  {
    id: 'state-dir-check',
    title: 'State-dir self-check',
    description: 'Self-terminates the daemon if its state directory is removed.',
  },
  {
    id: 'daemon-heartbeat',
    title: 'Daemon heartbeat',
    description: 'Publishes daemon liveness.',
  },
  {
    id: 'tmux-reap',
    title: 'Tmux reap',
    description: 'Reaps dead managed tmux sessions and their orphaned helper processes.',
  },
  {
    id: 'session-state',
    title: 'Live session state',
    description: 'Publishes this host\'s active session metadata for sessions watch and fleet consumers.',
  },
  {
    id: 'feed-stream',
    title: 'Shared feed stream',
    description: 'Owns the one fleet feed fan-out and serves it to every reader over a socket, so N consumers cost one ssh per peer instead of N.',
  },
  {
    id: 'session-index',
    title: 'Session-index warm',
    description: 'Keeps this host\'s transcript index current so a locally-started session is discoverable within seconds.',
  },
  {
    id: 'session-summarizer',
    title: 'Session summarizer',
    description: 'Computes a per-session goal / progress checkpoints / checklist off the request path and delivers them on the session stream. Off unless summarizer.enabled and a local model endpoint are configured (PHNX-3939).',
  },
  {
    id: 'attention-notify',
    title: 'Attention desktop banners',
    description: 'Posts one actionable desktop banner per new attention item (question / permission / plan review / stall) so the macOS helper can answer it through agents feed answer (PHNX-4004).',
  },
  {
    id: 'page-comments',
    title: 'Page comments',
    description: 'Types the owner\'s comment on a page a live session published into that session once it is idle, so an agent hears a comment without being asked (PHNX-4836).',
  },
  {
    id: 'session-title',
    title: 'Session titles',
    description: 'Generates the short technical title shown as each session row\'s headline, once per session, with a cheap model — so a row is named by what the user asked for, never by the agent\'s latest message.',
  },
  {
    id: 'auth-sync',
    title: 'Auth bundle sync',
    description: 'Pushes the reserved file-backed auth bundle (setup-tokens) to pinned fleet devices that do not yet have it.',
  },
  {
    id: 'usage-sync',
    title: 'Usage snapshot sync',
    description: 'Bidirectional per-account usage sync: a headed personal/desktop box pushes its snapshot to worker peers, and a worker with a stale cache pulls from the primary — so workers that cannot read the endpoint themselves still route by real capacity.',
  },
  {
    id: 'harness-update',
    title: 'Harness auto-update',
    description: 'Moves eligible, non-pinned npm-package harness installations (Claude, Codex, …) to their latest release via a bounded child process, subject to updates.auto / updates.<agent>.auto and each installation\'s own update policy (PHNX-3940).',
  },
];

export const DAEMON_SERVICE_IDS: DaemonServiceId[] = DAEMON_SERVICES.map((s) => s.id);

export interface DaemonServicesConfig {
  services: Record<DaemonServiceId, boolean>;
}

function defaultServicesConfig(): DaemonServicesConfig {
  return { services: Object.fromEntries(DAEMON_SERVICE_IDS.map((id) => [id, true])) as Record<DaemonServiceId, boolean> };
}

export function getDaemonServicesConfigPath(): string {
  return path.join(getDaemonConfigDir(), 'services.yaml');
}

export function readDaemonServicesConfig(): DaemonServicesConfig {
  const cfg = defaultServicesConfig();
  const read = readServicesDoc();
  if (!('doc' in read)) return cfg;
  const services = (read.doc.services ?? {}) as Record<string, boolean>;
  for (const id of DAEMON_SERVICE_IDS) {
    if (typeof services[id] === 'boolean') cfg.services[id] = services[id];
  }
  return cfg;
}

export function writeDaemonServicesConfig(cfg: DaemonServicesConfig): string | undefined {
  const { doc, movedTo } = writableServicesDoc();
  const services: Record<string, boolean> = {};
  for (const service of DAEMON_SERVICES) {
    services[service.id] = cfg.services[service.id] ?? true;
  }
  atomicWriteFileSync(getDaemonServicesConfigPath(), yaml.stringify({ ...doc, services }, { sortMapEntries: false }), 'utf-8');
  return movedTo;
}

function readServicesConfigText(): string | undefined {
  try {
    return fs.readFileSync(getDaemonServicesConfigPath(), 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

type ServicesDocRead = { doc: Record<string, unknown> } | { broken: string; unreadable?: true };

function readServicesDoc(): ServicesDocRead {
  let raw: string | undefined;
  try {
    raw = readServicesConfigText();
  } catch (err) {
    return { broken: `cannot be read (${(err as NodeJS.ErrnoException).code ?? (err as Error).message})`, unreadable: true };
  }
  if (raw === undefined) return { doc: {} };
  let parsed: unknown;
  try {
    parsed = yaml.parse(raw);
  } catch (err) {
    return { broken: `is not valid YAML (${(err as Error).message.split('\n')[0]})` };
  }
  if (parsed === null) return { doc: {} };
  if (typeof parsed !== 'object' || Array.isArray(parsed)) return { broken: 'is not a YAML mapping' };
  const services = (parsed as Record<string, unknown>).services;
  if (services !== undefined && services !== null) {
    if (typeof services !== 'object' || Array.isArray(services)) return { broken: "has a 'services' value that is not a mapping of service ids to true or false" };
    const bad = Object.entries(services).find(([, value]) => typeof value !== 'boolean');
    if (bad) return { broken: `has a non-boolean value for service '${bad[0]}'` };
  }
  return { doc: parsed as Record<string, unknown> };
}

function writableServicesDoc(): { doc: Record<string, unknown>; movedTo?: string } {
  fs.mkdirSync(getDaemonConfigDir(), { recursive: true });
  const read = readServicesDoc();
  if ('doc' in read) return { doc: read.doc };
  if (read.unreadable) throw new Error(`${getDaemonServicesConfigPath()} ${read.broken}; fix its permissions, then retry`);
  const movedTo = `${getDaemonServicesConfigPath()}.broken-${Date.now()}`;
  fs.renameSync(getDaemonServicesConfigPath(), movedTo);
  return { doc: {}, movedTo };
}

export function daemonServicesConfigProblem(): string | undefined {
  const read = readServicesDoc();
  if (!('broken' in read)) return undefined;
  const repair = read.unreadable ? 'fix its permissions' : 'edit it to keep its settings, or start a new file with: agents config unset daemon.logLevel (the old one is kept beside it as services.yaml.broken-<time>)';
  return `${getDaemonServicesConfigPath()} ${read.broken}; ${repair}`;
}

export function readStoredDaemonLogLevel(): string | undefined {
  const read = readServicesDoc();
  if (!('doc' in read) || read.doc.logLevel === undefined) return undefined;
  return String(read.doc.logLevel).toLowerCase();
}

export function readDaemonLogLevel(): LogLevel {
  const read = readServicesDoc();
  if (!('doc' in read) || read.doc.logLevel === undefined) return 'INFO';
  const level = parseLogLevel(read.doc.logLevel);
  if (!level) throw new Error(`${getDaemonServicesConfigPath()}: logLevel '${String(read.doc.logLevel)}' is not one of ${LOG_LEVELS.join(', ').toLowerCase()}`);
  return level;
}

export function writeDaemonLogLevel(level: LogLevel | undefined): string | undefined {
  const { doc, movedTo } = writableServicesDoc();
  if (level === undefined) delete doc.logLevel;
  else doc.logLevel = level.toLowerCase();
  atomicWriteFileSync(getDaemonServicesConfigPath(), yaml.stringify(doc, { sortMapEntries: false }), 'utf-8');
  return movedTo;
}

export function isDaemonServiceEnabled(id: DaemonServiceId): boolean {
  return readDaemonServicesConfig().services[id] !== false;
}

export function setDaemonServiceEnabled(id: DaemonServiceId, enabled: boolean): string | undefined {
  const cfg = readDaemonServicesConfig();
  cfg.services[id] = enabled;
  return writeDaemonServicesConfig(cfg);
}

export function listDaemonServiceStates(): Array<DaemonServiceDef & { enabled: boolean }> {
  const cfg = readDaemonServicesConfig();
  return DAEMON_SERVICES.map((s) => ({ ...s, enabled: cfg.services[s.id] }));
}

function getDaemonServiceActionsPath(): string {
  return path.join(getDaemonConfigDir(), 'service-actions.json');
}

export function queueDaemonServiceRestart(id: DaemonServiceId): void {
  const filePath = getDaemonServiceActionsPath();
  let ids: string[] = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as { restart?: string[] };
    if (Array.isArray(parsed.restart)) ids = parsed.restart;
  } catch {
  }
  if (!ids.includes(id)) ids.push(id);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  atomicWriteFileSync(filePath, JSON.stringify({ restart: ids }), 'utf-8');
}

export function cancelDaemonServiceRestart(id: DaemonServiceId): void {
  const filePath = getDaemonServiceActionsPath();
  let ids: string[];
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as { restart?: string[] };
    ids = Array.isArray(parsed.restart) ? parsed.restart : [];
  } catch {
    return;
  }
  atomicWriteFileSync(filePath, JSON.stringify({ restart: ids.filter((queued) => queued !== id) }), 'utf-8');
}

export function drainDaemonServiceRestartQueue(): DaemonServiceId[] {
  const filePath = getDaemonServiceActionsPath();
  let ids: DaemonServiceId[] = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as { restart?: DaemonServiceId[] };
    if (Array.isArray(parsed.restart)) ids = parsed.restart;
  } catch {
    return [];
  }
  try {
    fs.unlinkSync(filePath);
  } catch {
  }
  return ids;
}
