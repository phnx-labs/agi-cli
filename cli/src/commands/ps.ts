import type { Command } from 'commander';
import chalk from 'chalk';
import { setHelpSections } from '../lib/help.js';
import { runLiveRoster, type LiveStatusFilter, type LiveStatusFlags } from './ps-roster.js';
import { computeLocalMetadataMatches, serializeResolvedSessionsJson } from '../lib/session/selection.js';
import { NO_FANOUT_ENV } from '../lib/session/remote-active.js';
import { registerSessionsStopCommand } from './sessions-stop.js';
import { registerPsTopicCommand } from './ps-topic.js';
import { registerFocusCommand } from './focus.js';
import { registerDetachCommand } from './detach.js';
import { registerSessionsWatchCommand } from './sessions-watch.js';

export const PS_STATUSES: readonly LiveStatusFilter[] = [
  'working',
  'idle',
  'waiting',
  'orphaned',
  'crashed',
  'closed',
  'abandoned',
  'queued',
  'unknown',
];

interface PsOptions {
  json?: boolean;
  local?: boolean;
  device?: string[];
  status?: string[];
  interactive?: boolean;
  bookmarks?: boolean;
  includeLead?: boolean;
  maxAge?: string;
}

export function maxAgeMs(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value)) throw new Error(`--max-age takes whole seconds, got '${value}'`);
  return Number(value) * 1000;
}

export function statusFlags(values: string[] | undefined): LiveStatusFlags {
  const flags: LiveStatusFlags = {};
  for (const raw of values ?? []) {
    for (const value of raw.split(',').map((v) => v.trim().toLowerCase()).filter(Boolean)) {
      const status = value === 'orphan' ? 'orphaned' : value;
      if (!PS_STATUSES.includes(status as LiveStatusFilter)) {
        throw new Error(`Unknown --status "${value}". Choose from: ${PS_STATUSES.join(', ')}.`);
      }
      flags[status as keyof LiveStatusFlags] = true;
    }
  }
  return flags;
}

export function deviceScope(devices: string[] | undefined): string[] | undefined {
  const hosts = (devices ?? []).filter((d) => !['all', 'fleet'].includes(d.toLowerCase()));
  return hosts.length > 0 ? hosts : undefined;
}

export function registerPsCommand(program: Command): void {
  const ps = program
    .command('ps')
    .enablePositionalOptions()
    .description('List running agents on this machine and across the fleet; stop, focus, or detach one')
    .option('--json', 'Print the roster as JSON (one row per live session)')
    .option('--local', 'Only this machine; skip the fleet fan-out')
    .option('-D, --device <target...>', 'Only these devices (alias from `agents devices`, user@host, or `all`; repeatable)')
    .option('--status <state...>', `Only these live states: ${PS_STATUSES.join(', ')} (repeatable or comma-separated)`)
    .option('--bookmarks', 'Only bookmarked sessions (bookmark one with `sessions bookmark <id>`)')
    .option('--no-interactive', 'Print the roster instead of opening the picker on a TTY')
    .option('--include-lead', 'Also list project Lead sessions (agents lead), which are hidden by default')
    .option('--max-age <seconds>', 'Accept a stored roster up to this old, each status included (default: 15; not used with -D or the picker)');

  setHelpSections(ps, {
    examples: `
      # What is running right now, here and on every reachable device
      agents ps

      # Machine-readable roster for this box only
      agents ps --json --local

      # One peer's running agents, over SSH
      agents ps --json -D yosemite-s0

      # Only agents waiting on you (exits 1 when any are waiting)
      agents ps --status waiting

      # Only bookmarked sessions
      agents ps --bookmarks

      # Act on one row by its 8-character id
      agents ps focus 4b2f1a9c
      agents ps detach 4b2f1a9c
      agents ps stop 4b2f1a9c

      # One session's card without the picker (the standalone sessions CLI)
      sessions preview 4b2f1a9c

      # Stream live and recoverable session rows for a long-lived UI
      agents ps watch --json
    `,
    notes: `
      - On a TTY with no --status, ps opens the session picker filtered to running
        sessions: r toggles that filter, f focuses, enter resumes, y copies the command.
      - Type into a running agent with: agents send --channel session --to <id> --text "continue"
      - Resume an ended session with: agents run auto --resume <id>
      - A session on another device is stopped, detached, or focused there over SSH.
      - Put -D and --status after the verb or after the roster flags, never before a
        verb: they take several values, so 'ps -D box stop <id>' reads 'stop' as a device.
    `,
  });

  ps.action(async (opts: PsOptions) => {
    let flags: LiveStatusFlags;
    let maxAge: number | undefined;
    try {
      flags = statusFlags(opts.status);
      maxAge = maxAgeMs(opts.maxAge);
    } catch (err) {
      console.error(chalk.red((err as Error).message));
      process.exitCode = 2;
      return;
    }
    await runLiveRoster({
      ...flags,
      json: opts.json,
      local: opts.local,
      host: deviceScope(opts.device),
      interactive: opts.interactive,
      bookmarks: opts.bookmarks,
      includeLead: opts.includeLead,
      maxAgeMs: maxAge,
    });
  });

  registerSessionsStopCommand(ps);
  registerPsTopicCommand(ps);
  registerFocusCommand(ps);
  registerDetachCommand(ps);
  registerSessionsWatchCommand(ps);
  registerPeerResolveCommand(ps);
}

// Fleet protocol: a peer answers another box's selector or launch-id lookup from its own index.
function registerPeerResolveCommand(ps: Command): void {
  ps.command('resolve', { hidden: true })
    .argument('[selector]')
    .option('--launch-id <id>')
    .option('-a, --agent <agent>')
    .option('-p, --project <name>')
    .option('--json')
    .option('--local')
    .action(async (selector: string | undefined, _options: unknown, invoked: Command) => {
      const opts = invoked.optsWithGlobals() as { launchId?: string; agent?: string; project?: string; json?: boolean };
      if (!opts.json) {
        console.error(chalk.red('ps resolve requires --json.'));
        process.exit(1);
      }
      if (opts.launchId !== undefined) {
        const launchId = opts.launchId.trim();
        if (!launchId) throw new Error('--launch-id requires a non-empty launch id.');
        const { loadHookSessionIndex } = await import('../lib/session/hook-sessions.js');
        const record = loadHookSessionIndex().byLaunchId.get(launchId);
        process.stdout.write(JSON.stringify({ launchId, sessionId: record?.session_id ?? null }) + '\n');
        return;
      }
      if (process.env[NO_FANOUT_ENV] !== '1') {
        console.error(chalk.red('ps resolve is an internal fleet protocol.'));
        process.exit(1);
      }
      const trimmed = selector?.trim();
      if (!trimmed) {
        console.error(chalk.red('ps resolve requires a non-empty selector.'));
        process.exit(1);
      }
      const matches = await computeLocalMetadataMatches(trimmed, { agent: opts.agent, project: opts.project, local: true });
      process.stdout.write(serializeResolvedSessionsJson(matches));
    });
}
