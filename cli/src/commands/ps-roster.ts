import chalk from 'chalk';
import {
  sessionProcessIsLocal,
  serializeActiveSessionsForJson,
  type ActiveSession,
} from '../lib/session/active.js';
import { enumerateGhosttyTabs, assignGhosttyTabs, type GhosttySurface } from '../lib/session/ghostty-tabs.js';
import { mapPanesToTargets, listClients } from '../lib/tmux/session.js';
import { resolveViewingIn } from '../lib/session/viewing-in.js';
import { machineId } from '../lib/session/sync/config.js';
import {
  CLOUD_MACHINE_KEY, readPsRoster, groupSessionsByMachine, groupTally, renderActiveRowLines, shortWindowLabel,
  type LiveStatusFilter, type PsListOptions, type ActiveSessionsLayout, type MachineGroup,
} from '../lib/session/roster.js';
import { terminalWidth } from '../lib/text/width.js';
import { shortCwd } from '../lib/session/presentation.js';
export { formatActiveRowDescription, groupActiveSessions, groupSessionsByMachine, ownerLabel, renderActiveRowLines } from '../lib/session/roster.js';
import { isInteractiveTerminal } from './utils.js';

export interface LiveStatusFlags {
  working?: boolean;
  idle?: boolean;
  waiting?: boolean;
  orphan?: boolean;
  orphaned?: boolean;
  crashed?: boolean;
  closed?: boolean;
  abandoned?: boolean;
  queued?: boolean;
  unknown?: boolean;
}

function printActiveRow(s: ActiveSession, indent: string): void {
  for (const line of renderActiveRowLines(s, indent, terminalWidth())) console.log(line);
}

function renderWorkspaceLayout(layout: ActiveSessionsLayout, base: string, machineKey?: string): void {
  let first = true;
  for (const ws of layout.workspaces) {
    if (!first) console.log();
    first = false;

    const redundantCloud = ws.key === '__cloud__' && machineKey === CLOUD_MACHINE_KEY;
    const rowBase = redundantCloud ? base : base + '  ';
    if (!redundantCloud) {
      const header = ws.key === '__cloud__'
        ? chalk.magenta.bold('cloud')
        : ws.key === '__unknown__'
          ? chalk.gray.bold('unknown')
          : chalk.cyan.bold(shortCwd(ws.key));
      const wsSessions = [...ws.windows.flatMap(w => w.sessions), ...ws.flat];
      const tally = groupTally(wsSessions);
      console.log(`${base}${header} ${chalk.gray(`(${ws.total})`)}${tally ? chalk.gray(`  ${tally}`) : ''}`);
    }

    for (const win of ws.windows) {
      const host = win.sessions.find((s) => s.host)?.host ?? 'terminal';
      const winHeader = `${chalk.gray(host)} ${chalk.gray('·')} ${chalk.gray(shortWindowLabel(win.windowId))} ${chalk.gray(`(${win.sessions.length})`)}`;
      console.log(rowBase + winHeader);
      for (const s of win.sessions) printActiveRow(s, rowBase + '  ');
    }

    for (const s of ws.flat) printActiveRow(s, rowBase);
  }
}

function printMachineHeader(mg: MachineGroup): void {
  const isCloud = mg.machine === CLOUD_MACHINE_KEY;
  const marker = mg.isLocal ? chalk.cyan('▸ ') : isCloud ? chalk.magenta('▸ ') : chalk.gray('▸ ');
  const name = mg.isLocal ? chalk.bold.cyan(mg.machine) : isCloud ? chalk.bold.magenta(mg.machine) : chalk.bold(mg.machine);
  const here = mg.isLocal ? chalk.cyan('  ← this machine') : '';
  console.log(`${marker}${name} ${chalk.gray(`(${mg.total})`)}${here}`);
}

async function enrichLocalLocators(local: ActiveSession[]): Promise<void> {
  try {
    const ghostty = local.filter(s => s.host === 'ghostty' && s.provenance?.transport !== 'ssh');
    if (ghostty.length > 0) {
      const surfaces = await enumerateGhosttyTabs();
      for (const [sess, tab] of assignGhosttyTabs(ghostty, surfaces)) sess.ghosttyTab = tab;
    }
  } catch {  }

  await enrichTmuxLocators(local, await enumerateGhosttyTabsQuietly());
}

async function enumerateGhosttyTabsQuietly(): Promise<GhosttySurface[]> {
  try {
    return await enumerateGhosttyTabs();
  } catch {
    return [];
  }
}

async function enrichTmuxLocators(local: ActiveSession[], surfaces: GhosttySurface[] = []): Promise<void> {
  try {
    const tmux = local.filter(s => s.provenance?.mux?.kind === 'tmux' && s.provenance.mux.pane);
    if (tmux.length > 0) {
      const sockets = new Set(tmux.map(s => s.provenance!.mux!.socket));
      for (const socket of sockets) {
        const paneMap = await mapPanesToTargets(socket);
        if (paneMap.size === 0) continue;
        const clients = await listClients(socket);
        for (const s of tmux) {
          if (s.provenance!.mux!.socket !== socket) continue;
          const target = paneMap.get(s.provenance!.mux!.pane!);
          if (target) s.tmuxTarget = target;
          s.viewingIn = await resolveViewingIn(s, clients, { paneToTarget: paneMap, ghosttySurfaces: surfaces });
        }
      }
    }
  } catch {  }
}

export async function renderActiveSessions(
  asJson: boolean,
  waitingOnly = false,
  opts: PsListOptions = {},
): Promise<void> {
  const roster = await readPsRoster({ ...opts, json: asJson, waitingOnly });
  for (const warning of roster.warnings) process.stderr.write(chalk.gray(warning));
  if (waitingOnly && roster.awaitingUser) process.exitCode = 1;
  const self = machineId();
  const local = roster.sessions.filter(s => sessionProcessIsLocal(s, self));
  if (asJson) {
    await enrichTmuxLocators(local);
    process.stdout.write(JSON.stringify(serializeActiveSessionsForJson(roster.sessions), null, 2) + '\n');
    return;
  }

  const { sessions, remoteDeviceCount, machineCount: realMachines, hasCloud } = roster;
  if (sessions.length === 0) {
    if (waitingOnly) {
      console.log(chalk.gray('No sessions waiting on input.'));
      return;
    }
    console.log(chalk.gray(roster.emptyMessage));
    if (!opts.local && !opts.hosts?.length && remoteDeviceCount === 0) printCrossMachineTip();
    return;
  }

  await enrichLocalLocators(local);
  const grouped = groupSessionsByMachine(sessions, self);
  let firstMachine = true;
  for (const mg of grouped.machines) {
    if (!firstMachine) console.log();
    firstMachine = false;
    printMachineHeader(mg);
    renderWorkspaceLayout(mg.layout, '  ', mg.machine);
  }

  const parts = groupTally(sessions).split(' · ').filter(Boolean);
  const machineWord = realMachines === 1 ? 'machine' : 'machines';
  const cloudNote = hasCloud ? ' + cloud' : '';
  console.log(chalk.gray(`\n${sessions.length} active (${parts.join(', ')}) across ${realMachines} ${machineWord}${cloudNote}.`));

  if (!opts.local && !opts.hosts?.length && remoteDeviceCount === 0) printCrossMachineTip();
}

export function requestedLiveStatuses(options: LiveStatusFlags): LiveStatusFilter[] {
  const statuses: LiveStatusFilter[] = [];
  if (options.working) statuses.push('working');
  if (options.idle) statuses.push('idle');
  if (options.waiting) statuses.push('waiting');
  if (options.orphan || options.orphaned) statuses.push('orphaned');
  if (options.crashed) statuses.push('crashed');
  if (options.closed) statuses.push('closed');
  if (options.abandoned) statuses.push('abandoned');
  if (options.queued) statuses.push('queued');
  if (options.unknown) statuses.push('unknown');
  return [...new Set(statuses)];
}

function printCrossMachineTip(): void {
  console.log(chalk.gray(
    "\nTip: include sessions from your other machines — register them with 'ag devices sync', then rerun. Use --local to skip.",
  ));
}

export interface LiveRosterOptions extends LiveStatusFlags {
  json?: boolean;
  interactive?: boolean;
  local?: boolean;
  host?: string[];
  teams?: boolean;
  agent?: string;
  since?: string;
  until?: string;
  all?: boolean;
  bookmarks?: boolean;
  project?: string;
  includeLead?: boolean;
  sort?: string;
  maxAgeMs?: number;
}

export async function runLiveRoster(options: LiveRosterOptions): Promise<void> {
  const liveStatuses = requestedLiveStatuses(options);
  const hosts = options.host;
  const interactive = options.interactive !== false && !options.json && isInteractiveTerminal();
  if (
    interactive &&
    liveStatuses.length === 0 &&
    !options.until &&
    !options.project &&
    !options.sort &&
    (hosts?.length ?? 0) <= 1 &&
    process.env.AGENTS_SESSIONS_LOCAL !== '1'
  ) {
    const { runSessionBrowser, activeBrowserSeed } = await import('./sessions-browser.js');
    await runSessionBrowser(
      activeBrowserSeed({
        teams: options.teams,
        agent: options.agent,
        host: hosts,
        since: options.since,
        all: options.all,
        bookmarks: options.bookmarks,
      }),
      { local: options.local === true, hosts },
    );
    return;
  }
  const forceLocal = options.local === true || process.env.AGENTS_SESSIONS_LOCAL === '1';
  await renderActiveSessions(options.json === true, options.waiting === true, {
    local: forceLocal,
    hosts,
    bookmarksOnly: options.bookmarks === true,
    statuses: liveStatuses,
    includeLead: options.includeLead === true,
    maxAgeMs: options.maxAgeMs,
  });
}
