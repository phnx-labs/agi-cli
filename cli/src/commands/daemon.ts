
import type { Command } from 'commander';
import chalk from 'chalk';
import { execFileSync } from 'child_process';
import { setHelpSections } from '../lib/help.js';
import {
  getDaemonStatus,
  isDaemonRunning,
  readDaemonLog,
  startDaemon,
  stopDaemon,
  signalDaemonReload,
  readRunningDaemonServices,
  findSurvivingStateDirDaemons,
  getDaemonLogPath,
  RedirectedHomeDaemonError,
} from '../lib/daemon/daemon.js';
import {
  entryIsGone,
  probeSecretsBroker,
  registryScopedDuplicates,
  scanDaemonProcesses,
  staleDaemons,
  type SecretsBrokerHealth,
} from '../lib/daemon/inspect.js';
import { isDaemonEnabled } from '../lib/device-config.js';
import { readAllSubsystemHealth, type SubsystemHealth } from '../lib/daemon-health.js';
import {
  DAEMON_SERVICE_IDS,
  type DaemonServiceId,
  cancelDaemonServiceRestart,
  isDaemonServiceEnabled,
  listDaemonServiceStates,
  queueDaemonServiceRestart,
} from '../lib/daemon-services.js';
import { LOG_LEVELS, levelRank, parseLogLevel } from '../lib/daemon/diagnostics.js';
import { followFile } from '../lib/log-follow.js';
import { parseSince } from '../lib/hooks/cache.js';


function startDaemonClean(): { pid: number | null; method: string } {
  try {
    return startDaemon();
  } catch (err) {
    if (err instanceof RedirectedHomeDaemonError) {
      console.error(chalk.red(err.message));
      process.exit(1);
    }
    throw err;
  }
}

function parseEtimeToSeconds(raw: string): number | null {
  const m = raw.match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/);
  if (!m) return null;
  const days = m[1] ? parseInt(m[1], 10) : 0;
  const hours = m[2] ? parseInt(m[2], 10) : 0;
  const mins = parseInt(m[3], 10);
  const secs = parseInt(m[4], 10);
  if ([days, hours, mins, secs].some(isNaN)) return null;
  return ((days * 24 + hours) * 60 + mins) * 60 + secs;
}

export function uptimeSeconds(pid: number): number | null {
  if (process.platform === 'win32') return null;
  try {
    const out = execFileSync('ps', ['-o', 'etime=', '-p', String(pid)], { encoding: 'utf-8' }).trim();
    return parseEtimeToSeconds(out);
  } catch {
    return null;
  }
}

function humanDuration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)}h`;
  return `${Math.round(seconds / 86400)}d`;
}


function healthLine(label: string, live: boolean, record: SubsystemHealth | null): string {
  if (live) {
    const ok = record?.lastOkAt ? chalk.gray(`(last ok ${record.lastOkAt})`) : '';
    return `  ${chalk.green('healthy')}  ${label} ${ok}`;
  }
  const detail = record && record.consecutiveFailures > 0
    ? chalk.gray(`— ${record.lastError}`)
    : record?.lastOkAt
      ? chalk.gray(`(last ok ${record.lastOkAt})`)
      : '';
  return `  ${chalk.red('down')}  ${label} ${detail}`;
}

export function secretsBrokerHealthLine(secrets: SecretsBrokerHealth): string {
  if (secrets.reachable) {
    return healthLine(`secrets broker  (${secrets.socketPath}, ${secrets.heldBundles} bundle(s) held)`, true, secrets.record);
  }
  if (secrets.fileBacked) {
    return `  ${chalk.cyan('info')}  secrets agent not running (file-backed stores)`;
  }
  return healthLine('secrets broker  (unreachable)', false, secrets.record);
}

interface DaemonServiceRow {
  id: DaemonServiceId;
  title: string;
  description: string;
  enabled: boolean;
  state: string;
  supervised: boolean;
  lastRunMs: number | null;
  lastError: string | null;
  consecutiveFailures: number;
}

function buildServiceRows(daemonRunning: boolean): DaemonServiceRow[] {
  const states = listDaemonServiceStates();
  const healthById = new Map(readAllSubsystemHealth().map((h) => [h.subsystem, h]));
  return states.map((s) => {
    const h = healthById.get(s.id);
    const supervised = h?.state !== undefined;
    const state = daemonRunning
      ? (h?.state ?? (s.enabled ? 'running (unsupervised)' : 'stopped'))
      : 'stopped';
    return {
      id: s.id,
      title: s.title,
      description: s.description,
      enabled: s.enabled,
      state,
      supervised,
      lastRunMs: h?.lastOkAt ? Date.parse(h.lastOkAt) : null,
      lastError: h?.lastError ?? null,
      consecutiveFailures: h?.consecutiveFailures ?? 0,
    };
  });
}

function serviceStateLabel(state: string): string {
  if (state === 'running') return chalk.green('running');
  if (state === 'stopped') return chalk.gray('stopped');
  if (state === 'idle') return chalk.gray('idle');
  return chalk.yellow(state);
}

async function runStatus(opts: { json?: boolean }): Promise<void> {
  const status = getDaemonStatus();
  const enabled = isDaemonEnabled();
  const state: 'running' | 'stopped' | 'disabled' =
    !status.running && !enabled ? 'disabled' : status.state;
  const pid = status.pid;
  const uptime = pid ? uptimeSeconds(pid) : null;
  const heartbeatAgeMs = status.heartbeat ? Date.now() - Date.parse(status.heartbeat.lastTick) : null;

  const processes = scanDaemonProcesses();
  const owner = pid ? processes.find((p) => p.pid === pid) : undefined;
  const duplicates = registryScopedDuplicates(processes, pid ?? null);
  const registeredPids = new Set(findSurvivingStateDirDaemons(new Set()));
  const staleTiers = staleDaemons(processes, pid ?? null, registeredPids);
  const stale = staleTiers.visible;
  const ownerEntryGone = owner ? entryIsGone(owner) : false;

  const secrets = await probeSecretsBroker();
  const serviceRows = buildServiceRows(status.running);

  if (opts.json) {
    console.log(JSON.stringify({
      state,
      pid,
      uptimeSeconds: uptime,
      heartbeatAgeMs,
      restarts24h: status.restarts24h,
      lastRestartCause: status.lastRestartCause,
      lastRestartAt: status.lastRestartAt,
      logPath: status.logPath,
      binaryPath: owner?.entry ?? status.binaryPath,
      binaryVersion: owner?.version ?? null,
      binaryMissing: ownerEntryGone,
      duplicates: duplicates.map((d) => ({ pid: d.pid, entry: d.entry, version: d.version })),
      staleBinaries: stale.map((d) => ({
        pid: d.pid,
        entry: d.entry,
        version: d.version,
        actionable: staleTiers.actionable.some((a) => a.pid === d.pid),
      })),
      daemonEnabled: enabled,
      services: {
        secretsBroker: {
          reachable: secrets.reachable,
          socketPath: secrets.socketPath,
          heldBundles: secrets.heldBundles,
          health: secrets.record,
        },
      },
      serviceRows,
    }, null, 2));
    return;
  }

  const stateLabel =
    state === 'running' ? chalk.green('running')
    : state === 'disabled' ? chalk.yellow('disabled')
    : chalk.gray('stopped');

  console.log(chalk.bold('Identity\n'));
  console.log(`  State:      ${stateLabel}`);
  if (pid) console.log(`  PID:        ${pid}`);
  if (uptime !== null) console.log(`  Uptime:     ${humanDuration(uptime)}`);
  if (heartbeatAgeMs !== null) console.log(`  Heartbeat:  ${Math.round(heartbeatAgeMs / 1000)}s ago`);
  if (status.restarts24h > 0) {
    const when = status.lastRestartAt ? ` (last ${new Date(status.lastRestartAt).toLocaleString()})` : '';
    console.log(`  Restarts:   ${status.restarts24h} in the last 24h${when}`);
    if (status.lastRestartCause) console.log(`  Last cause: ${chalk.gray(status.lastRestartCause)}`);
  }
  const binaryLabel = owner?.entry ?? status.binaryPath ?? 'unknown';
  console.log(`  Binary:     ${ownerEntryGone ? chalk.red(`${binaryLabel}  (MISSING from disk)`) : chalk.gray(binaryLabel)}`);
  console.log(`  Version:    ${chalk.gray(owner?.version ?? 'unknown')}`);
  console.log(`  Log:        ${chalk.gray(status.logPath)}`);
  if (!enabled) console.log(chalk.yellow(`  daemon.enabled is false — nothing auto-starts it. Explicit start: agents daemon start; turn it back on: agents config set daemon.enabled true`));

  if (stale.length > 0) {
    console.log(chalk.red(`\nStale code (${stale.length})\n`));
    const actionablePids = new Set(staleTiers.actionable.map((d) => d.pid));
    for (const d of stale) {
      const mine = pid !== null && d.pid === pid ? ' — this is the daemon above' : '';
      const note = mine || (actionablePids.has(d.pid) ? '' : ' — not this install; shown for visibility');
      console.log(`  PID ${d.pid}  ${chalk.gray(d.entry ?? 'unknown entry')}${chalk.red('  (deleted)')}${chalk.gray(note)}`);
    }
    const advice = [
      '\n  These run code that no longer exists on disk, so a restart fails and their',
      '  behaviour is whatever was loaded when the file was deleted.',
    ];
    if (staleTiers.actionable.length > 0) {
      advice.push(`  Yours: ${chalk.white('agents daemon restart')}   A stray this install owns: ${chalk.white('kill <pid>')}`);
    } else {
      advice.push('  None belong to this install — nothing for you to stop here.');
    }
    console.log(chalk.gray(advice.join('\n')));
  }

  if (duplicates.length > 0) {
    console.log(chalk.red(`\nDuplicates (${duplicates.length})\n`));
    for (const d of duplicates) {
      console.log(`  PID ${d.pid}  ${chalk.gray(d.entry ?? 'unknown entry')} ${d.version ? chalk.gray(`(v${d.version})`) : ''}`);
    }
    console.log(chalk.gray('\n  Only one install should own the daemon. Stop the stray(s): kill <pid>'));
  }

  console.log(chalk.bold('\nServices\n'));
  for (const row of serviceRows) {
    const lastRun = row.lastRunMs ? new Date(row.lastRunMs).toLocaleString() : '-';
    console.log(
      `  ${row.id.padEnd(18)} ${serviceStateLabel(row.state).padEnd(20)} `
      + `enabled=${row.enabled ? 'yes' : 'no '}  fails=${row.consecutiveFailures}  last-run=${lastRun}`,
    );
    if (row.lastError) console.log(chalk.gray(`    last-error: ${row.lastError}`));
  }
  console.log(chalk.gray(`\n  Toggle one live: agents config set daemon.services.<id> on|off   Restart one: agents daemon restart <id>`));

  console.log(chalk.bold('\nHosted sockets\n'));
  console.log(secretsBrokerHealthLine(secrets));
}


interface DaemonLogEntry {
  ts: string;
  level: string;
  message: string;
  data?: Record<string, unknown>;
}

function parseLogLines(raw: string): DaemonLogEntry[] {
  const out: DaemonLogEntry[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (entry && typeof entry.ts === 'string' && typeof entry.level === 'string') out.push(entry);
    } catch {  }
  }
  return out;
}

function passesFilters(entry: DaemonLogEntry, minLevel: string | undefined, sinceMs: number | undefined): boolean {
  if (minLevel && levelRank(entry.level) < levelRank(minLevel)) return false;
  if (sinceMs !== undefined && Date.parse(entry.ts) < sinceMs) return false;
  return true;
}

function printLogEntry(entry: DaemonLogEntry): void {
  const color = entry.level === 'ERROR' ? chalk.red : entry.level === 'WARN' ? chalk.yellow : chalk.gray;
  console.log(`${chalk.gray(entry.ts)} ${color(entry.level.padEnd(5))} ${entry.message}`);
  if (entry.data && (entry.level === 'ERROR' || entry.level === 'WARN')) console.log(chalk.gray(`      ${JSON.stringify(entry.data)}`));
}

function assertLogLevelOption(level: string | undefined): void {
  if (level !== undefined && !parseLogLevel(level)) {
    throw new Error(`--level must be one of ${LOG_LEVELS.join(', ').toLowerCase()} (got '${level}')`);
  }
}

async function runLogs(opts: { lines?: string; follow?: boolean; level?: string; since?: string; json?: boolean }): Promise<void> {
  assertLogLevelOption(opts.level);
  const sinceMs = opts.since ? parseSince(opts.since).getTime() : undefined;
  const lineCount = opts.lines ? parseInt(opts.lines, 10) : 50;

  if (opts.follow) {
    const logPath = getDaemonLogPath();
    for (const entry of parseLogLines(readDaemonLog(lineCount)).filter((e) => passesFilters(e, opts.level, sinceMs))) {
      if (opts.json) console.log(JSON.stringify(entry));
      else printLogEntry(entry);
    }
    const stop = followFile(logPath, (text) => {
      for (const entry of parseLogLines(text).filter((e) => passesFilters(e, opts.level, sinceMs))) {
        if (opts.json) console.log(JSON.stringify(entry));
        else printLogEntry(entry);
      }
    }, { fromEnd: true });
    process.on('SIGINT', () => { stop(); process.exit(0); });
    return;
  }

  const entries = parseLogLines(readDaemonLog()).filter((e) => passesFilters(e, opts.level, sinceMs)).slice(-lineCount);
  if (entries.length === 0) {
    if (opts.json) console.log('[]');
    else console.log(chalk.gray('No matching log lines'));
    return;
  }
  if (opts.json) {
    console.log(JSON.stringify(entries));
    return;
  }
  for (const entry of entries) printLogEntry(entry);
}


function restartService(service: string): void {
  if (!DAEMON_SERVICE_IDS.includes(service as DaemonServiceId)) {
    console.error(chalk.red(`Unknown service '${service}'. Known: ${DAEMON_SERVICE_IDS.join(', ')}.`));
    process.exit(1);
  }
  if (!isDaemonRunning()) {
    console.log(chalk.yellow('Daemon is not running — nothing to restart. Start it: agents daemon start'));
    process.exit(1);
  }
  if (!isDaemonServiceEnabled(service as DaemonServiceId)) {
    console.error(chalk.red(`'${service}' is off in the daemon config, so there is nothing to restart.`));
    console.error(chalk.gray(`Turn it on: agents config set daemon.services.${service} on`));
    process.exit(1);
  }
  const running = readRunningDaemonServices();
  if (!running) {
    console.error(chalk.red('The running daemon does not report its services (it is still starting, or predates this agents-cli), so a single-service restart cannot be confirmed.'));
    console.error(chalk.gray('Restart the whole daemon: agents daemon restart'));
    process.exit(1);
  }
  if (!running.includes(service as DaemonServiceId)) {
    console.error(chalk.red(`'${service}' is not running in this daemon; it was off when the daemon started.`));
    console.error(chalk.gray(`Turn it on and restart the daemon: agents config set daemon.services.${service} on, then agents daemon restart`));
    process.exit(1);
  }
  queueDaemonServiceRestart(service as DaemonServiceId);
  if (!signalDaemonReload()) {
    cancelDaemonServiceRestart(service as DaemonServiceId);
    console.error(chalk.red('Reload signal not delivered (unsupported on this platform, or the daemon just exited). Restart the daemon instead: agents daemon restart'));
    process.exit(1);
  }
  console.log(chalk.green(`Restart requested for '${service}'.`) + chalk.gray(' Confirm: agents daemon'));
}

export function registerDaemonCommand(program: Command): void {
  const cmd = program
    .command('daemon', { hidden: true })
    .description('The always-on daemon: session index, feed stream, session/usage sync, and account health. Bare `agents daemon` shows its identity and every service.')
    .option('--json', 'Emit as JSON')
    .action(async (opts, command) => {
      await runStatus({ json: command.optsWithGlobals().json === true });
    });

  setHelpSections(cmd, {
    examples: `
      # Identity, duplicates, stale code, and every service's health in one view
      agents daemon

      # Machine-readable (status fields plus serviceRows)
      agents daemon --json

      # Start / stop / restart the daemon process
      agents daemon start
      agents daemon stop
      agents daemon restart

      # Restart one supervised service live, without restarting the daemon
      agents daemon restart account-state

      # Tail the daemon's own log, warnings and up, from the last hour
      agents daemon logs -f --level warn --since 1h
    `,
    notes: `
      Settings are config keys, applied live through a SIGHUP when the daemon runs:
        agents config set daemon.enabled off           # persisted kill switch; nothing auto-starts it
        agents config set daemon.services.<id> off     # stop one service (on brings it back)
        agents config set daemon.logLevel debug        # trace every tick and span; info turns it off

      'daemon.enabled off' stops feed watch from auto-starting the daemon. 'agents daemon start'
      still starts it explicitly, same as 'systemctl start' on a disabled unit.

      'agents doctor' reports daemon problems (not running, auto-start circuit open, duplicates,
      daemons running deleted code, an unreachable secrets broker) with the fix for each.

      Under a redirected HOME (a test/e2e harness), 'agents daemon start'
      REFUSES to launch: a daemon started there keeps its own pid file under
      the temp home and leaks, invisible to the real install (W4, PHNX-3736).
      'daemon restart' inherits the same guard — it stops first, so run it
      with the same opt-in. A deliberate test launch sets
      AGENTS_ALLOW_TEST_DAEMON=1 — and the harness owns stopping what it
      started.

      A service disabled at daemon boot is not registered on the supervisor, so
      turning it on needs 'agents daemon restart'; 'supervised' in --json says which.
    `,
  });

  cmd.command('start')
    .description('Start the daemon. Bypasses daemon.enabled — this is the deliberate override.')
    .action(() => {
      const result = startDaemonClean();
      if (result.method === 'already-running') {
        console.log(chalk.yellow(`Daemon already running (PID: ${result.pid})`));
      } else if (result.pid) {
        console.log(chalk.green(`Daemon started (PID: ${result.pid}, ${result.method})`));
      } else {
        console.log(chalk.yellow('Daemon start dispatched but no PID surfaced. Check: agents daemon'));
      }
    });

  cmd.command('stop')
    .description('Stop the daemon.')
    .option('--json', 'Emit the structured stop result (released/surviving resources).')
    .action((_opts, command) => {
      const asJson = command.optsWithGlobals().json === true;
      if (!isDaemonRunning()) {
        if (asJson) {
          console.log(JSON.stringify(
            { ok: true, stoppedPid: null, escalated: false, released: [], surviving: [] },
            null, 2));
        } else {
          console.log(chalk.yellow('Daemon is not running'));
        }
        return;
      }
      const result = stopDaemon();
      if (asJson) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(result.ok ? chalk.green('Daemon stopped') : chalk.red('Daemon stop incomplete'));
        for (const r of result.released) console.log(chalk.gray(`  released: ${r}`));
        for (const s of result.surviving) console.log(chalk.red(`  surviving: ${s}`));
      }
      if (!result.ok) process.exitCode = 1;
    });

  cmd.command('restart [service]')
    .description('Stop then start the daemon; with a service id, restart only that supervised service, live.')
    .action((service: string | undefined) => {
      if (service !== undefined) {
        restartService(service);
        return;
      }
      if (isDaemonRunning()) {
        const stop = stopDaemon();
        console.log(stop.ok ? chalk.gray('Daemon stopped') : chalk.red('Daemon stop incomplete'));
        for (const s of stop.surviving) console.log(chalk.red(`  surviving: ${s}`));
      }
      const result = startDaemonClean();
      if (result.pid) console.log(chalk.green(`Daemon started (PID: ${result.pid}, ${result.method})`));
      else console.log(chalk.yellow('Daemon start dispatched but no PID surfaced. Check: agents daemon'));
    });

  const logsCmd = cmd.command('logs')
    .description('Read the daemon\'s own log: lifecycle, every service tick, slow sections, event-loop stalls, and per-minute vitals.')
    .option('-n, --lines <number>', 'Show this many recent lines', '50')
    .option('-f, --follow', 'Stream new lines as they are written (like tail -f)')
    .option('--level <level>', 'Minimum level to show: debug | info | warn | error')
    .option('--since <dur>', 'Only lines newer than this (e.g. 1h, 30m, 1w, or an ISO date)')
    .option('--json', 'Emit each line as JSON')
    .action(async (opts, command) => {
      const merged = command.optsWithGlobals();
      await runLogs({ lines: opts.lines, follow: opts.follow, level: opts.level, since: opts.since, json: merged.json === true || opts.json === true });
    });

  setHelpSections(logsCmd, {
    examples: `
      # Why did it restart? Errors carry a snapshot: in-flight ticks, slow sections, vitals
      agents daemon logs --level error --since 1h

      # Event-loop stalls and slow synchronous sections, as they happen
      agents daemon logs -f --level warn

      # Turn on per-tick and per-span tracing while you diagnose, then turn it back off
      agents config set daemon.logLevel debug
      agents daemon logs -f --level debug
      agents config set daemon.logLevel info

      # Machine-readable, with each line's structured data
      agents daemon logs --since 10m --json
    `,
    notes: `
      Every line is JSON in the daemon log file ('agents daemon' shows the path), with
      an optional data object. Event names: tick.slow, tick.failed, tick.breach, loop.stall,
      span.slow, vitals (once a minute), and at debug tick.start, tick.ok, span.
      What the daemon writes is daemon.logLevel (stored as logLevel in the daemon's
      services.yaml). Debug writes a line per tick and per section synchronously, so leave
      it on only while diagnosing.
    `,
  });
}
