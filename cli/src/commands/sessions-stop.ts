import type { Command } from 'commander';
import chalk from 'chalk';
import { gatherLiveTargets } from './go.js';
import { resolveDetachTarget, resolveOne } from './detach-core.js';
import { stopInteractive } from './detach.js';
import { clearDetachRecord } from '../lib/session/detached.js';
import { runOnPeer } from '../lib/session/remote/remote-list.js';
import { setHelpSections } from '../lib/help.js';
import { findTaskByName, loadTask, type HostTask } from '../lib/hosts/tasks.js';
import { reconcileRunningTasks } from '../lib/hosts/reconcile.js';
import { stopDispatchedTask } from '../lib/hosts/dispatch.js';

export function registerSessionsStopCommand(program: Command): void {
  const cmd = program
    .command('stop')
    .argument('<id>', 'Short or full id of the live session, or the id or name of a run dispatched with --device --no-follow')
    .option('--local', 'Only this machine (skip the cross-host sweep)')
    .description('Stop a live agent outright — end its process and tear down its tmux/mux session')
    .action(async (id: string, opts: { local?: boolean }) => {
      await stopSessionAction(id, opts);
    });
  setHelpSections(cmd, {
    examples: `
      # Stop a live session by a short id prefix
      agents ps stop 4b2f1a9c

      # Only look on this machine (skip the fleet sweep)
      agents ps stop 4b2f1a9c --local

      # Stop a run dispatched with --device --no-follow, by the id it printed
      agents ps stop 7c1d02ab
    `,
    notes: `
      stop ENDS the session; it does not background it. To keep an agent working
      unattended instead, use \`agents ps detach <id>\`, and bring it back
      with \`agents ps focus <id>\`.

      A session that lives on another machine is stopped THERE over SSH — its pid
      and tmux socket only mean something where it actually runs.

      A dispatched run's id or --name (agents events logs lists them) SIGTERMs its
      remote process group and records it failed/143. A session id always means the
      live session, and --local never reaches a dispatched run.
    `,
  });
}

async function stopSessionAction(id: string, opts: { local?: boolean } = {}): Promise<void> {
  const found = opts.local ? null : loadTask(id) ?? findTaskByName(id);
  const task = found ? reconcileRunningTasks([found])[0] ?? found : null;
  if (task?.status === 'running') {
    stopTask(task);
    return;
  }
  const { self, activeById } = await gatherLiveTargets(!!opts.local, { includeCloud: true, selector: id });
  const resolved = resolveOne(activeById, id);
  if ('error' in resolved) {
    console.error(chalk.red(task
      ? `Run ${task.id} is already ${task.status}${task.exitCode !== undefined ? ` (exit ${task.exitCode})` : ''}.`
      : resolved.error));
    process.exitCode = 1;
    return;
  }
  const s = resolved;
  const target = resolveDetachTarget(s, self);

  if (target.kind === 'refuse') {
    console.error(chalk.red(target.reason));
    process.exitCode = 1;
    return;
  }

  const short = target.sessionId.slice(0, 8);

  if (target.kind === 'remote') {
    console.log(chalk.gray(`${short} lives on ${target.machine} — stopping it there over SSH…`));
    const rc = await runOnPeer(['ps', 'stop', target.sessionId, '--local'], target.machine);
    if (rc === 'no-target') console.error(chalk.red(`Can't reach ${target.machine} to stop ${short}.`));
    if (rc !== 'ok') process.exitCode = 1;
    return;
  }

  await stopInteractive(s);
  if (s.sessionId) clearDetachRecord(s.sessionId);
  console.log(chalk.green(`■ Stopped ${s.kind} ${short}`) + chalk.gray(' — process ended, session closed.'));
}

function stopTask(task: HostTask): void {
  try {
    const stopped = stopDispatchedTask(task);
    const exitNote = stopped.exitCode !== undefined ? `exit ${stopped.exitCode}` : stopped.status;
    console.log(chalk.green(`■ Stopped run ${stopped.id}`) + chalk.gray(` on ${stopped.host} (${exitNote}). Log: agents events logs ${stopped.id}`));
  } catch (err) {
    console.error(chalk.red(err instanceof Error ? err.message : String(err)));
    process.exitCode = 1;
  }
}
