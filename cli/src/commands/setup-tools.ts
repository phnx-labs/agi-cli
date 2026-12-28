import type { Command } from 'commander';
import chalk from 'chalk';
import { confirm } from '@inquirer/prompts';
import { setHelpSections } from '../lib/help.js';
import { isPromptCancelled } from '../lib/format.js';
import { ensureToolPins, STANDALONE_TOOLS, type StandaloneTool, type ToolPinRow } from '../lib/standalone-tools.js';
import {
  describeMethod,
  installCli,
  isCliInstalled,
  listCliManifests,
  selectInstallMethod,
  type CliManifest,
} from '../lib/cli-resources.js';

interface DeclaredCliRow {
  kind: 'declared-cli';
  cli: string;
  state: 'ok' | 'installed' | 'dry-run' | 'failed' | 'cancelled' | 'skipped';
  method?: string;
  output?: string;
  error?: string;
}

function splitToolNames(values: string[] | undefined): string[] {
  if (!values?.length) return [];
  return values.flatMap((value) => value.split(',')).map((value) => value.trim()).filter(Boolean);
}

function classifyTools(values: string[] | undefined): { pins?: StandaloneTool[]; clis: CliManifest[]; cliScope: boolean } {
  const { manifests, errors } = listCliManifests(process.cwd());
  for (const err of errors) {
    console.error(chalk.red(`parse error: ${err.file}: ${err.reason}`));
  }
  const names = splitToolNames(values);
  if (names.length === 0) return { clis: manifests, cliScope: true };
  const byName = new Map(manifests.map((manifest) => [manifest.name, manifest]));
  const pins: StandaloneTool[] = [];
  const clis: CliManifest[] = [];
  for (const name of names) {
    const pin = STANDALONE_TOOLS.includes(name as StandaloneTool);
    const manifest = byName.get(name);
    if (!pin && !manifest) {
      const declared = manifests.map((manifest) => manifest.name).join(', ') || 'none';
      throw new Error(`Unknown tool "${name}". Standalone: ${STANDALONE_TOOLS.join(', ')}. Declared CLIs: ${declared}.`);
    }
    if (pin) pins.push(name as StandaloneTool);
    if (manifest) clis.push(manifest);
  }
  return { pins, clis, cliScope: clis.length > 0 };
}

function renderRow(row: ToolPinRow): string {
  const have = row.installed ?? 'not installed';
  const label = row.tool.padEnd(9);
  if (row.state === 'ok') return `  ${chalk.green('[x]')} ${label} ${have} ${chalk.gray(`(>= ${row.floor})`)}`;
  if (row.state === 'installed' || row.state === 'upgraded') {
    return `  ${chalk.green('[x]')} ${label} ${have} ${chalk.gray(`(${row.state}, >= ${row.floor})`)}`;
  }
  if (row.state === 'failed') return `  ${chalk.red('[!]')} ${label} ${have} ${chalk.red(row.error ?? 'install failed')}`;
  return `  ${chalk.yellow('[ ]')} ${label} ${have} ${chalk.yellow(`needs ${row.pkg}@${row.floor}`)}`;
}

function renderCliRow(row: DeclaredCliRow): string {
  const label = row.cli.padEnd(20);
  if (row.state === 'ok') return `  ${chalk.green('[x]')} ${label} ${chalk.gray('installed')}`;
  if (row.state === 'installed') return `  ${chalk.green('[x]')} ${label} ${chalk.gray(row.method ?? 'installed')}`;
  if (row.state === 'dry-run') return `  ${chalk.yellow('[ ]')} ${label} ${chalk.gray(row.output ?? 'dry-run')}`;
  if (row.state === 'skipped') return `  ${chalk.yellow('[ ]')} ${label} ${chalk.gray('not installed (pass --yes to install it without a terminal)')}`;
  if (row.state === 'cancelled') return `  ${chalk.yellow('[ ]')} ${label} ${chalk.gray('cancelled')}`;
  return `  ${chalk.red('[!]')} ${label} ${chalk.red(row.error ?? 'install failed')}`;
}

async function confirmDeclaredInstall(work: CliManifest[], opts: { yes?: boolean; dryRun?: boolean; json?: boolean; named?: boolean }): Promise<'go' | 'cancel' | 'refuse' | 'skip'> {
  if (work.length === 0 || opts.yes || opts.dryRun) return 'go';
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY) && !opts.json;
  if (!interactive && !opts.named) return 'skip';
  const print = opts.json ? console.error : console.log;
  print(chalk.bold('\nWill install:'));
  for (const manifest of work) {
    const method = selectInstallMethod(manifest);
    const action = method ? describeMethod(method) : chalk.red('no compatible install method');
    print(`  ${chalk.cyan(manifest.name.padEnd(20))} ${chalk.gray(action)}`);
  }
  print('');
  if (!interactive) {
    console.error(chalk.red('Refusing to run a declared install without a terminal. Pass --yes to confirm, or --dry-run to print the command.'));
    return 'refuse';
  }
  try {
    const proceed = await confirm({ message: 'Proceed?', default: true });
    if (!proceed) {
      console.log(chalk.gray('Cancelled.'));
      return 'cancel';
    }
    return 'go';
  } catch (err) {
    if (isPromptCancelled(err)) {
      console.log(chalk.gray('Cancelled.'));
      return 'cancel';
    }
    console.error(chalk.red('Could not confirm the install. Pass --yes to run it, or --dry-run to print the command.'));
    return 'refuse';
  }
}

async function installDeclaredClis(
  manifests: CliManifest[],
  opts: { yes?: boolean; dryRun?: boolean; force?: boolean; json?: boolean; named?: boolean },
): Promise<DeclaredCliRow[]> {
  const work = manifests.filter((manifest) => opts.force || !isCliInstalled(manifest));
  const decision = await confirmDeclaredInstall(work, opts);
  const rows: DeclaredCliRow[] = [];
  for (const manifest of manifests) {
    const needed = opts.force || !isCliInstalled(manifest);
    if (!needed) {
      rows.push({ kind: 'declared-cli', cli: manifest.name, state: 'ok' });
      continue;
    }
    if (decision === 'skip') {
      rows.push({ kind: 'declared-cli', cli: manifest.name, state: 'skipped' });
      continue;
    }
    if (decision !== 'go') {
      rows.push({ kind: 'declared-cli', cli: manifest.name, state: decision === 'cancel' ? 'cancelled' : 'failed', error: decision === 'refuse' ? 'confirmation required' : undefined });
      continue;
    }
    if (!opts.json) console.log(chalk.bold(`\n→ ${manifest.name}`));
    const result = installCli(manifest, { dryRun: opts.dryRun, logToStderr: opts.json });
    if (result.output && !opts.json) console.log(chalk.gray(result.output));
    if (result.error) {
      if (!opts.json) console.log(chalk.red(`  ${result.error}`));
      rows.push({ kind: 'declared-cli', cli: manifest.name, state: 'failed', method: result.method ? describeMethod(result.method) : undefined, error: result.error });
      continue;
    }
    if (opts.dryRun) {
      rows.push({ kind: 'declared-cli', cli: manifest.name, state: 'dry-run', method: result.method ? describeMethod(result.method) : undefined, output: result.output });
      continue;
    }
    if (result.installed && manifest.postInstall && !opts.json) console.log(chalk.gray(manifest.postInstall.trim()));
    rows.push({
      kind: 'declared-cli',
      cli: manifest.name,
      state: result.installed ? 'installed' : 'failed',
      method: result.method ? describeMethod(result.method) : undefined,
      error: result.installed ? undefined : 'install command ran but the check still fails',
    });
  }
  return rows;
}

function pinFailed(row: ToolPinRow): boolean {
  return row.state !== 'ok' && row.state !== 'installed' && row.state !== 'upgraded';
}

function cliFailed(row: DeclaredCliRow): boolean {
  return row.state === 'failed' || row.state === 'dry-run';
}

export function registerSetupToolsCommand(setupCmd: Command): void {
  const cmd = setupCmd
    .command('tools')
    .description('Install pinned standalone CLIs and CLIs declared in ~/.agents/clis')
    .option('--tool <name...>', 'Only these standalone tools or declared CLI names (repeatable or comma-separated)')
    .option('--dry-run', 'Report what would be installed without running it')
    .option('--yes', 'Run a declared install without the confirmation prompt')
    .option('--force', 'Reinstall a declared CLI even when its check already passes')
    .option('--json', 'Print pin rows, then declared-CLI rows, as JSON')
    .action(async (opts: { tool?: string[]; dryRun?: boolean; yes?: boolean; force?: boolean; json?: boolean }) => {
      let selected: ReturnType<typeof classifyTools>;
      try {
        selected = classifyTools(opts.tool);
      } catch (err) {
        console.error(chalk.red((err as Error).message));
        process.exitCode = 2;
        return;
      }
      const rows = await ensureToolPins({ tools: selected.pins, dryRun: opts.dryRun, logToStderr: opts.json });
      const cliRows = selected.cliScope
        ? await installDeclaredClis(selected.clis, { ...opts, named: Boolean(opts.tool?.length) })
        : [];
      if (opts.json) console.log(JSON.stringify(cliRows.length > 0 ? [...rows, ...cliRows] : rows, null, 2));
      else {
        for (const row of rows) console.log(renderRow(row));
        for (const row of cliRows) console.log(renderCliRow(row));
      }
      if (rows.some(pinFailed) || cliRows.some(cliFailed)) process.exitCode = 1;
    });

  setHelpSections(cmd, {
    examples: `
      # See which pinned tools are below their pin, without installing
      agents setup tools --dry-run

      # Bring every pinned tool up to its pin, and install missing declared CLIs
      agents setup tools

      # One pinned tool, machine-readable
      agents setup tools --tool sessions --json

      # One CLI declared in ~/.agents/clis, without running a script
      agents setup tools --tool <name> --dry-run

      # Same install on another machine
      agents ssh <device> 'agents setup tools'
    `,
    notes: `
      - A pinned tool already at or above its pin is never downgraded or reinstalled.
      - A name that is both a pinned tool and a declared CLI does both.
      - Declared CLIs come from ~/.agents/clis. A script install asks Proceed? first,
        unless you pass --yes or --dry-run. Without a terminal, a bare run leaves missing
        ones alone and says so, and a --tool that names one needs --yes.
      - Exit 1 when a pinned tool is still below its pin, or a declared CLI is missing
        or failed. Exit 2 when --tool names nothing this command knows.
    `,
  });
}
