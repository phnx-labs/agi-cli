import { spawnSync } from 'child_process';
import type { Command } from 'commander';
import type { SessionMeta } from '@phnx-labs/sessions-cli/reader';
import chalk from 'chalk';

import { setHelpSections } from '../lib/help.js';
import { getCliLaunch } from '../lib/cli-entry.js';
import { buildForkRecap, forkLabelFor } from '../lib/session/fork.js';
import { isSelfHost } from '../lib/devices/self-host.js';
import { machineId } from '../lib/machine-id.js';
import { discoverSessions } from '../lib/session/discover.js';
import { loadSessionPreviewDigest } from '../lib/session/preview-digest.js';
import { notFoundByIdMessage } from '../lib/session/presentation.js';
import { fetchPeerPreviewDigest, fetchPeerSessionRow } from '../lib/session/remote/remote-list.js';
import { metadataResolveOutcome, resolveSessionMetadataValue, resolveSessionQuery, selectorAllowsEarlyExit } from '../lib/session/selection.js';
import { sanitizeRemoteDigest, transcriptOnPeerOf } from './sessions-picker.js';
import { sanitizeForTerminal } from '@phnx-labs/sessions-cli/reader';

interface ForkOptions {
  name?: string;
  device?: string;
  terminal?: string | boolean;
}

export interface ForkSource {
  session: Pick<SessionMeta, 'id' | 'shortId' | 'agent' | 'cwd' | 'ticketId' | 'label' | 'topic'> & { machine: string };
  digest?: { lastAssistant?: string; changes?: { created: number; modified: number; deleted: number } };
}

export interface ForkDeps {
  resolveSource: (query: string) => Promise<ForkSource | { errorLines: string[] }>;
  launch: (sub: string[]) => { status: number | null; error?: string };
}

async function resolveForkSession(query: string): Promise<{ session: SessionMeta } | { errorLines: string[] }> {
  let outcome = await resolveSessionMetadataValue(query, {});
  if (outcome.kind !== 'resolved') {
    const discovered = await discoverSessions({ all: true, cwd: process.cwd(), limit: 5000, waitForScan: true });
    const localMatches = resolveSessionQuery(discovered, query, { indexFallback: false }).matches
      .map(session => ({ ...session, machine: session.machine || machineId() }));
    const exact = localMatches.find(session => selectorAllowsEarlyExit(query)
      && session.id.toLowerCase() === query.trim().toLowerCase());
    if (exact) outcome = { kind: 'resolved', session: exact };
    else if (outcome.kind === 'not-found' && localMatches.length > 0) {
      outcome = metadataResolveOutcome(localMatches, { sessions: [], unreachable: [] }, query);
    }
  }
  if (outcome.kind === 'partial') {
    const offline = outcome.failedPeers;
    return { errorLines: [
      chalk.yellow(`Warning: ${offline.length} device(s) unreachable, not checked: ${offline.join(', ')}`),
      chalk.red(`No session matching "${query}" on any reachable device (${offline.length} unreachable, not checked).`),
      chalk.gray('  If it lives on an offline box, wake it (agents devices) or run there: agents ssh <device>'),
    ] };
  }
  if (outcome.kind === 'not-found') return { errorLines: notFoundByIdMessage(query) };
  if (outcome.kind === 'ambiguous') {
    return { errorLines: [
      chalk.red(`Multiple sessions match "${query}" across the fleet:`),
      ...outcome.candidates.map((candidate) => {
        const match = candidate.hits[0].session;
        const machines = candidate.hits.map(hit => hit.machine).join(', ');
        return chalk.cyan(`  ${match.shortId}  ${match.id}`) + chalk.gray(`  ${machines}  ${match.agent}${match.version ? ` ${match.version}` : ''}`);
      }),
      chalk.gray('Pass the full session ID to narrow it down.'),
    ] };
  }
  return { session: outcome.session };
}


export async function resolveForkSource(query: string): Promise<ForkSource | { errorLines: string[] }> {
  const resolved = await resolveForkSession(query);
  if ('errorLines' in resolved) return resolved;
  const { session } = resolved;
  const peer = transcriptOnPeerOf(session);
  if (!peer) return { session: { ...session, machine: session.machine ?? machineId() }, digest: loadSessionPreviewDigest(session).digest };
  const [row, digest] = await Promise.all([fetchPeerSessionRow(session.id, peer), fetchPeerPreviewDigest(session.id, peer)]);
  if (!row || !digest) {
    return { errorLines: [
      chalk.red(`Session ${session.shortId} is on ${peer}, but its standalone sessions CLI did not answer.`),
      chalk.gray(`  Check it there: agents ssh ${peer} sessions preview ${session.id} --local`),
      chalk.gray('  Missing or too old? Install it: agents setup tools --tool sessions'),
    ] };
  }
  const card = sanitizeRemoteDigest(digest);
  if (!card) {
    return { errorLines: [
      chalk.red(`Session ${session.shortId} is on ${peer}, but its sessions CLI answered with a preview this agents-cli cannot read.`),
      chalk.gray(`  Update the sessions CLI on both machines: agents setup tools --tool sessions`),
    ] };
  }
  const text = (key: string) => (typeof row[key] === 'string' ? sanitizeForTerminal(row[key] as string) : undefined);
  return {
    session: { ...session, machine: peer, cwd: text('cwd') ?? session.cwd, ticketId: text('ticketId') ?? session.ticketId, label: text('label') ?? session.label },
    digest: { lastAssistant: card.lastAssistant, changes: card.changes },
  };
}

export function launchForkSibling(sub: string[]): { status: number | null; error?: string } {
  const l = getCliLaunch(sub);
  const r = spawnSync(l.command, l.args, { stdio: 'inherit' });
  return { status: r.status, error: r.error?.message };
}

function defaultDeps(): ForkDeps {
  return { resolveSource: resolveForkSource, launch: launchForkSibling };
}

const FORK_HELP = {
  examples: `
    # Fork a session by (partial) id — a same-harness sibling catches up on it and waits
    agents fork 4f3a9c21

    # Name the fork's session label
    agents fork 4f3a9c21 --name "try redis instead"

    # Place the sibling on a fleet worker instead of here
    agents fork 4f3a9c21 --device auto

    # Open the sibling in a fresh terminal tab where you work
    agents fork 4f3a9c21 --terminal
  `,
  notes: `
    - 'resume' continues the SAME conversation; 'fork' launches a NEW same-harness
      session seeded with a recap of the source, so the two diverge.
    - Works cross-device and cross-harness: the source is resolved across the fleet
      and the sibling gets a plain-text recap, so it never reaches the source transcript.
    - The recap carries the source id: the sibling reads the full session with
      'sessions <id> --markdown', says in two lines what it knows and waits for your
      question. It does not carry on the source's work.
    - Resolve the source the same way as resume: an exact or prefix id fragment.
    - Without --name the fork's row carries forkOf (the source id) and the source's
      name as its title until the harness gives the fork a name of its own.
  `,
};

export async function runFork(
  sessionArg: string,
  options: ForkOptions,
  deps: ForkDeps = defaultDeps(),
): Promise<void> {
  if (options.device && options.terminal !== undefined) {
    console.error(chalk.red('Pick one placement: --terminal opens a tab here; --device places the sibling on another box. They cannot combine.'));
    process.exitCode = 1;
    return;
  }

  const resolved = await deps.resolveSource(sessionArg);
  if ('errorLines' in resolved) {
    resolved.errorLines.forEach((line) => console.error(line));
    process.exitCode = 1;
    return;
  }
  const { session: source, digest } = resolved;

  const sourceIsHere = isSelfHost(source.machine);
  const landsOnSource = !options.device
    ? sourceIsHere
    : sourceIsHere
      ? isSelfHost(options.device)
      : options.device.toLowerCase() === source.machine.toLowerCase();

  const label = forkLabelFor(source);
  const recap = buildForkRecap({
    agent: source.agent,
    label,
    cwd: source.cwd,
    ticketId: source.ticketId,
    machine: source.machine,
    readHost: landsOnSource ? undefined : source.machine || machineId(),
    readHostIfMissing: options.device === 'auto',
    shortId: source.shortId,
    id: source.id,
    lastAssistant: digest?.lastAssistant,
    changes: digest?.changes,
  });

  const runArgs = ['run', source.agent, recap, '-i', '--strategy', 'balanced'];
  if (options.name) runArgs.push('--name', options.name);
  if (source.cwd && landsOnSource) runArgs.push('--cwd', source.cwd);
  if (options.device) runArgs.push('--device', options.device);
  if (options.terminal !== undefined) {
    runArgs.push('--terminal');
    if (typeof options.terminal === 'string') runArgs.push(options.terminal);
  }

  const where = options.device ? ` on ${options.device}` : options.terminal !== undefined ? ' in a new terminal' : '';
  console.error(chalk.gray(`Forking ${source.shortId} → new ${source.agent} session${where}, seeded with a recap…`));

  const child = deps.launch(runArgs);
  if (child.status === null) {
    console.error(chalk.red(`Could not start the fork${child.error ? `: ${child.error}` : ''}.`));
    process.exitCode = 1;
    return;
  }
  process.exitCode = child.status;
}

export function registerForkCommand(program: Command): void {
  const cmd = program
    .command('fork <session>')
    .description('Branch a session into a new same-harness sibling that reads it, says what it knows and waits for your question. The original is untouched.')
    .option('--name <label>', 'Session label for the fork (default: the source\'s name until the fork names itself)')
    .option('--device <host>', 'Place the sibling on a fleet device (name or "auto"); defaults to here')
    .option('--terminal [backend]', 'Open the sibling in a real terminal tab (iterm | ghostty | terminal | tmux | vscodium-agent) instead of in-place');

  setHelpSections(cmd, FORK_HELP);
  cmd.action((session: string, options: ForkOptions) => runFork(session, options));
}
