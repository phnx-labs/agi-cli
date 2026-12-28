import * as fs from 'fs';
import { spawn, type ChildProcess } from 'child_process';
import chalk from 'chalk';
import type { SessionMeta } from '@phnx-labs/sessions-cli/reader';
import { getAgentsInvocation } from '../daemon/daemon.js';
import { composeWin32CommandLine, needsWindowsShell } from '../platform/index.js';
import { sessionRecoveryRunArgs } from './recovery.js';
import { sessionOwnerDevice } from './resume-owner.js';

export async function resumeSessionInPlace(session: SessionMeta): Promise<void> {
  const owner = sessionOwnerDevice(session);
  if (owner) {
    console.error(chalk.red(`Session ${session.shortId} belongs to ${owner} — it cannot resume on this machine.`));
    console.error(chalk.gray(`  Resume it there: agents run auto --resume ${session.id}`));
    process.exitCode = 1;
    return;
  }

  const cwd = session.cwd && fs.existsSync(session.cwd)
    ? session.cwd
    : process.cwd();

  const resume = buildSessionRecoveryCommand(session);

  console.log(chalk.gray(`Resuming: ${resume.join(' ')} (cwd: ${cwd})`));

  await spawnResumeCommand(resume, cwd);
}

export function buildSessionRecoveryCommand(session: Pick<SessionMeta, 'id'>, portable = false): string[] {
  const args = sessionRecoveryRunArgs(session);
  if (portable) return ['agents', ...args];
  const invocation = getAgentsInvocation(args);
  return [invocation.command, ...invocation.args];
}

export function resumeSpawnInvocation(
  cmd: string[],
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[]; shell: boolean } {
  const shell = needsWindowsShell(cmd[0], platform);
  if (shell) {
    return {
      command: composeWin32CommandLine(cmd[0], cmd.slice(1)),
      args: [],
      shell: true,
    };
  }
  return { command: cmd[0], args: cmd.slice(1), shell: false };
}

function spawnResumeCommand(cmd: string[], cwd: string): Promise<void> {
  return new Promise<void>((resolve) => {
    let child: ChildProcess;
    try {
      const { command, args, shell } = resumeSpawnInvocation(cmd);
      child = spawn(command, args, {
        cwd,
        stdio: 'inherit',
        shell,
      });
    } catch (err: any) {
      console.error(chalk.red(`Failed to launch ${cmd[0]}: ${err.message}`));
      resolve();
      return;
    }
    child.on('error', (err: any) => {
      console.error(chalk.red(`Failed to launch ${cmd[0]}: ${err.message}`));
      if (err.code === 'ENOENT') {
        console.error(chalk.gray(`Make sure '${cmd[0]}' is on your PATH.`));
      }
      resolve();
    });
    child.on('close', () => resolve());
  });
}
