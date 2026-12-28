import type { Command } from 'commander';
import { setHelpSections } from '../lib/help.js';

export interface UpgradeOptions {
  yes?: boolean;
  all?: boolean;
}

type UpgradeAction = (version: string | undefined, options: UpgradeOptions) => Promise<void>;

export function registerUpgradeCommand(program: Command, action?: UpgradeAction): Command {
  const command = program.command('upgrade')
    .description('Upgrade agents-cli to the latest version (or a specific [version]); --all rolls it out to every online registered device and verifies each one')
    .argument('[version]', 'Target version or dist-tag to install (default: latest)')
    .option('-y, --yes', 'Install without an interactive confirmation prompt')
    .option('--all', 'Run `agents upgrade --yes [version]` on every online registered device (this one included), then verify what `agents` resolves to on each');
  setHelpSections(command, {
    examples: `
      agents upgrade                 # this machine, with a confirmation prompt
      agents upgrade --yes           # this machine, non-interactive
      agents upgrade --all           # every online device, then verify each box
      agents upgrade --all 1.23.130  # pin the version the fleet rolls to
    `,
    notes: `
      With --all, after each upgrade the rollout asks the box what 'agents'
      resolves to and what version that copy reports. A box that upgraded with
      exit 0 but still resolves to another install (a stale copy in a second
      node prefix, a Homebrew shim, a hand-made link earlier on PATH) is
      reported 'stale' with its resolved path, counted as not upgraded, and
      makes the command exit non-zero; 'agents doctor' names it. A box whose
      probe cannot answer (no POSIX shell, e.g. Windows) is reported
      'unverified'. Offline devices are skipped.
    `,
  });
  if (action) command.action(action);
  return command;
}
