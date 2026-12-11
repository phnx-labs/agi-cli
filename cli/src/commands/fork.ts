import { spawnSync } from 'child_process';
import type { Command } from 'commander';
import chalk from 'chalk';

import { setHelpSections } from '../lib/help.js';
import { getCliLaunch } from '../lib/cli-entry.js';
import { buildForkRecap, forkLabelFor } from '../lib/session/fork.js';
import { isSelfHost } from '../lib/devices/self-host.js';
import { machineId } from '../lib/machine-id.js';

interface ForkOptions {
  name?: string;
  device?: string;
  terminal?: string | boolean;
}

export interface ForkDeps {
  runPreview: (sub: string[]) => { status: number | null; stdout: string };
  launch: (sub: string[]) => { status: number | null };
}

function defaultDeps(): ForkDeps {
  return {
    runPreview: (sub) => {
      const p = getCliLaunch(['ps', 'preview', ...sub]);
      const r = spawnSync(p.command, p.args, { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'inherit'] });
      return { status: r.status, stdout: r.stdout ?? '' };
    },
    launch: (sub) => {
      const l = getCliLaunch(sub);
      const r = spawnSync(l.command, l.args, { stdio: 'inherit' });
      return { status: r.status };
    },
  };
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

  const res = deps.runPreview([sessionArg, '--json']);
  if (res.status !== 0) {
    process.exitCode = res.status ?? 1;
    return;
  }

  let data: any;
  try {
    data = JSON.parse(res.stdout);
  } catch {
    console.error(chalk.red(`Could not read the source session for "${sessionArg}".`));
    process.exitCode = 1;
    return;
  }

  const source = data?.session;
  if (!source?.id || !source?.agent) {
    console.error(chalk.red(`Could not resolve a forkable source for "${sessionArg}".`));
    process.exitCode = 1;
    return;
  }
  const digest = data?.preview ?? undefined;

  const sourceIsHere = !source.machine || isSelfHost(source.machine);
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
  process.exitCode = child.status ?? 0;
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
