
import { Command } from 'commander';
import chalk from 'chalk';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { detectDevBuild } from './lib/startup/dev-build.js';
import { configureRootCommand } from './lib/startup/root-command.js';
import { bootMark } from './lib/boot-profile.js';
import { compareVersions } from './lib/agent-spec/primitives.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const packageJsonPath = path.join(__dirname, '..', 'package.json');
const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf-8'));
const VERSION = packageJson.version;

import {
  NPM_PACKAGE_NAME,
  deriveGlobalPrefix,
  detectPackageManager,
  ensureGlobalBinLinks,
  installPackageIntoPrefix,
  installPackageWithBun,
  verifyInstalledVersion,
  refreshAliasShims,
  downloadVerifiedTarball,
  sweepStaleInstallStaging,
} from './lib/self-update.js';
import { registerUpgradeCommand, type UpgradeOptions } from './commands/upgrade.js';

interface NpmPackageMetadata {
  version: string;
  integrity: string;
  tarball: string;
}

const IS_DEV_BUILD: boolean = detectDevBuild(process.argv[1] || '', VERSION);
if (IS_DEV_BUILD) {
  if (process.env.AGENTS_NO_AUTOPULL === undefined) process.env.AGENTS_NO_AUTOPULL = '1';
  if (process.env.AGENTS_SKIP_MIGRATION === undefined) process.env.AGENTS_SKIP_MIGRATION = '1';
  if (process.env.AGENTS_CLI_DISABLE_AUTO_UPDATE === undefined) process.env.AGENTS_CLI_DISABLE_AUTO_UPDATE = '1';
}

import {
  COMMAND_LOADERS,
  LAZY_COMMAND_NAMES,
  KNOWN_TOP_LEVEL_COMMANDS,
  RETIRED_TOP_LEVEL_COMMANDS,
  removedToolGroupMessage,
  registerAllCommands,
  type ModuleLoader,
} from './cli/command-registry.js';
import { removedCommandMessage } from './lib/startup/removed-commands.js';
import { closestTopLevelCommand } from './lib/startup/spellcheck.js';
import {
  applyGlobalHelpConventions,
  FRONT_DOOR_COMMAND_GROUPS,
  registerCommandGroups,
  setCompactRootHelp,
} from './lib/help.js';
import { renderWhatsNew } from './lib/whats-new.js';
import { IS_WINDOWS, childExitCode } from './lib/platform/index.js';
import { getCliLaunch } from './lib/cli-entry.js';
import { emit, emitFriction, redactArgs } from './lib/feed/events.js';
import { stampProvenance } from './lib/event-provenance.js';
import { die } from './lib/format.js';
import { writeStartupStamp } from './lib/startup/stamp.js';
import { commandTokenIndex, hasHostRoutingFlag, setArgvCommandTree } from './lib/hosts/routing-flag.js';

const program = configureRootCommand(new Command(), 'agents', VERSION);
registerCommandGroups(program, FRONT_DOOR_COMMAND_GROUPS);
program.option('--help-all', 'Show help for all commands');
setArgvCommandTree(program);


function auditCommandPath(cmd: Command): string[] {
  const parts: string[] = [];
  let c: Command | null | undefined = cmd;
  while (c?.parent && c.name()) {
    parts.unshift(c.name());
    c = c.parent;
  }
  return parts;
}

const auditStarts = new WeakMap<Command, number>();

const AUDIT_EXEMPT_COMMANDS: ReadonlySet<string> = new Set([
  'events emit',
  '_internal friction',
]);

program.hook('preAction', (_thisCommand, actionCommand) => {
  if (isReadOnlyUpdatePreview) return;
  try {
    const parts = auditCommandPath(actionCommand);
    if (parts.length === 0) return;
    if (AUDIT_EXEMPT_COMMANDS.has(parts.join(' '))) return;
    auditStarts.set(actionCommand, Date.now());
    emit('command.start', {
      module: parts[0],
      command: parts.join(' '),
      args: redactArgs(process.argv.slice(2, 22)),
      cwd: process.cwd(),
    });
  } catch {
  }
});

program.hook('postAction', (_thisCommand, actionCommand) => {
  if (isReadOnlyUpdatePreview) return;
  try {
    const parts = auditCommandPath(actionCommand);
    if (parts.length === 0) return;
    if (AUDIT_EXEMPT_COMMANDS.has(parts.join(' '))) return;
    const started = auditStarts.get(actionCommand);
    const durationMs = started !== undefined ? Date.now() - started : undefined;
    const command = parts.join(' ');
    emit('command.end', {
      module: parts[0],
      command,
      ...(durationMs !== undefined ? { durationMs } : {}),
    });
    if (parts[0] === 'run') {
      const agentName = actionCommand.args?.[0] ? String(actionCommand.args[0]).split('@')[0] : 'run';
      void import('./lib/analytics/usage-db.js').then(({ recordUsage }) => {
        recordUsage({
          kind: 'agent',
          name: agentName || 'run',
          event: 'invoke',
          source: 'cli',
          meta: durationMs !== undefined ? { durationMs } : undefined,
        });
      }).catch(() => {  });
    }
    if (durationMs !== undefined && !(parts[0] === 'insights' && parts[1] === 'perf')) {
      const { sessionId, agent } = stampProvenance();
      void import('./lib/perf/spool.js').then(({ recordSample }) => {
        recordSample({
          kind: 'command.end',
          label: command,
          durationMs,
          cwd: process.cwd(),
          sessionId,
          agent,
        });
      }).catch(() => {  });
    }
    if (startupClear) writeStartupStamp(VERSION, startupAt, startupHealed);
  } catch {
  }
});

async function showWhatsNew(fromVersion: string, toVersion: string): Promise<void> {
  try {
    const response = await fetch(`https://unpkg.com/@phnx-labs/agents-cli@${toVersion}/CHANGELOG.md`);
    if (!response.ok) return;

    const relevantChanges = renderWhatsNew(await response.text(), fromVersion, toVersion);

    if (relevantChanges.length > 0) {
      console.log(chalk.bold("\nWhat's new:\n"));
      for (const line of relevantChanges) {
        console.log(line);
      }
      console.log(chalk.gray('\nFull notes: https://github.com/phnx-labs/agi-cli/blob/main/CHANGELOG.md'));
      console.log();
    }
  } catch {
  }
}

const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
import { getUpdateCheckPath, getMigratedSentinelPath, getUserAgentsDir, getRuntimeStateDir } from './lib/state.js';
import { LAUNCH_LOG_ENV, launchesAgent, startQuietLaunch } from './lib/launch-log.js';
import {
  readUpdateCache,
  saveUpdateCheck,
  dismissUpdateVersion,
  shouldPromptUpgrade,
  isPeerHop,
  resolveMultiInstallInventory,
  remediateStaleAgentsCliInstalls,
  resolveRunningPackageRoot,
  manualUninstallCommand,
  entryLinkIsStale,
  type UpdateCheckCache,
} from './lib/self-update.js';
const UPDATE_CHECK_FILE = getUpdateCheckPath();
const MULTI_INSTALL_SCAN_FILE = path.join(path.dirname(UPDATE_CHECK_FILE), '.multi-install-scan');

function maybeWarnMultiInstall(): void {
  const sentinel = path.join(getRuntimeStateDir(), 'multi-install-warned');
  let runningRoot: string;
  try {
    runningRoot = resolveRunningPackageRoot(__dirname);
  } catch {
    return;
  }
  const inventory = resolveMultiInstallInventory(
    runningRoot,
    VERSION,
    process.env.PATH || '',
    MULTI_INSTALL_SCAN_FILE,
  );

  if (inventory.length < 2) {
    try { fs.unlinkSync(sentinel); } catch {  }
    return;
  }

  const key = inventory
    .map((info) => `${info.packageRoot}\t${info.version}\t${info.note}`)
    .sort()
    .join('\n');
  try {
    if (fs.readFileSync(sentinel, 'utf-8') === key) return;
  } catch {  }

  console.error(chalk.yellow('Multiple agents-cli installs detected:'));
  for (const info of inventory) {
    console.error(chalk.gray(`  ${info.packageRoot}  ${info.version}  (${info.note})`));
  }
  const peers = inventory.filter((info) => !info.running);
  console.error(chalk.gray('Upgrades apply to the running copy.'));
  if (peers.some((info) => info.autoPurgeable)) {
    console.error(chalk.gray(
      'Purge npx-cache / legacy / pre-1.22.30 copies with: agents sync --prune-clis',
    ));
  }
  for (const peer of peers.filter((info) => !info.autoPurgeable)) {
    console.error(chalk.gray(
      `Remove the ${peer.version} copy at ${peer.packageRoot} with: ${manualUninstallCommand(peer.packageRoot)}`,
    ));
  }

  try {
    fs.mkdirSync(path.dirname(sentinel), { recursive: true });
    fs.writeFileSync(sentinel, key);
  } catch {  }
}

function shouldFetchLatest(cache: UpdateCheckCache | null): boolean {
  if (!cache) return true;
  return Date.now() - cache.lastCheck > UPDATE_CHECK_INTERVAL_MS;
}

async function fetchNpmPackageMetadata(versionOrTag = 'latest', timeoutMs = 5000): Promise<NpmPackageMetadata> {
  const response = await fetch(`https://registry.npmjs.org/${NPM_PACKAGE_NAME}/${versionOrTag}`, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    if (response.status === 404) {
      throw new Error(`${NPM_PACKAGE_NAME}@${versionOrTag} not found on npm`);
    }
    throw new Error('Could not reach npm registry');
  }

  const data = await response.json() as {
    version?: unknown;
    dist?: { integrity?: unknown; tarball?: unknown };
  };
  if (
    typeof data.version !== 'string' ||
    typeof data.dist?.integrity !== 'string' ||
    typeof data.dist?.tarball !== 'string'
  ) {
    throw new Error('npm registry response did not include version, integrity, and tarball');
  }

  return { version: data.version, integrity: data.dist.integrity, tarball: data.dist.tarball };
}

function printResolvedPackage(metadata: NpmPackageMetadata): void {
  console.log(chalk.gray(`Resolved: ${NPM_PACKAGE_NAME}@${metadata.version}`));
  console.log(chalk.gray(`Integrity: ${metadata.integrity}`));
}

async function installResolvedPackage(metadata: NpmPackageMetadata): Promise<void> {
  const packageRoot = resolveRunningPackageRoot(__dirname);
  const tarball = await downloadVerifiedTarball(metadata.tarball, metadata.integrity);
  try {
    await sweepStaleInstallStaging(packageRoot);
    if (detectPackageManager(packageRoot) === 'bun') {
      await installPackageWithBun(tarball, deriveGlobalPrefix(packageRoot));
    } else {
      await installPackageIntoPrefix(tarball, deriveGlobalPrefix(packageRoot));
    }
  } finally {
    try {
      fs.rmSync(path.dirname(tarball), { recursive: true, force: true });
    } catch {
    }
  }
  await verifyInstalledVersion(packageRoot, metadata.version);
  await refreshAliasShims(packageRoot);
  if (detectPackageManager(packageRoot) !== 'bun' && process.platform !== 'win32') {
    const prefix = deriveGlobalPrefix(packageRoot);
    const repairs = await ensureGlobalBinLinks(packageRoot, prefix);
    const repaired = repairs.filter((r) => r.action === 'repaired');
    const failed = repairs.filter((r) => r.action === 'failed');
    if (repaired.length > 0) {
      console.error(
        chalk.yellow(
          `Relinked ${repaired.map((r) => r.name).join(', ')} in ${path.join(prefix, 'bin')} — the install left them missing.`,
        ),
      );
    }
    if (failed.length > 0) {
      const relink = failed
        .map((r) => `ln -sf ${path.relative(path.dirname(r.linkPath), r.target)} ${r.linkPath}`)
        .join(' && ');
      throw new Error(
        `upgraded to ${metadata.version} but could not restore the ` +
          `${failed.map((r) => r.name).join(', ')} command link${failed.length === 1 ? '' : 's'} in ` +
          `${path.join(prefix, 'bin')} (${failed.map((r) => r.error).join('; ')}). ` +
          `The box has the new package but no working \`agents\` — relink manually: ${relink}`,
      );
    }
  }
  if (process.platform === 'darwin') {
    try {
      const { updateMenubarHelperIfNewer } = await import('./lib/menubar/install-menubar.js');
      await updateMenubarHelperIfNewer();
    } catch {
    }
  }
}

async function restartDaemonOntoInstall(): Promise<void> {
  let restarted = false;
  try {
    const { isDaemonRunning, readDaemonPid, daemonProcessIdentity } = await import('./lib/daemon/daemon.js');
    if (!isDaemonRunning()) return;
    const before = readDaemonPid();
    const { spawnSync } = await import('child_process');
    const { command, args } = getCliLaunch(['daemon', 'restart']);
    spawnSync(command, args, { stdio: 'inherit', shell: false, timeout: 60_000 });
    restarted = before === null || daemonProcessIdentity(before) === 'dead';
  } catch {
  }
  if (!restarted) {
    console.error(chalk.yellow('The daemon is still running the previous version. Restart it: agents daemon restart'));
  }
}

async function promptUpgrade(latestVersion: string, mayPrompt: boolean): Promise<void> {
  const { default: ora } = await import('ora');
  const { confirm, select } = await import('@inquirer/prompts');
  const { isInteractiveTerminal, isPromptCancelled } = await import('./lib/format.js');
  if (!mayPrompt || !isInteractiveTerminal()) {
    console.error(chalk.yellow(`Update available: ${VERSION} -> ${latestVersion}. Run: agents upgrade --yes`));
    return;
  }

  const answer = await select({
    message: `Update available: ${VERSION} -> ${latestVersion}`,
    choices: [
      { value: 'now', name: 'Upgrade now' },
      { value: 'later', name: 'Later' },
      { value: 'dismiss', name: `Skip ${latestVersion}` },
    ],
  });

  if (answer === 'dismiss') {
    dismissUpdateVersion(UPDATE_CHECK_FILE, latestVersion);
    return;
  }

  if (answer === 'now') {
    const { spawnSync } = await import('child_process');
    let spinner = ora('Resolving package metadata...').start();
    try {
      const metadata = await fetchNpmPackageMetadata();
      saveUpdateCheck(UPDATE_CHECK_FILE, metadata.version);
      spinner.succeed(`Resolved ${NPM_PACKAGE_NAME}@${metadata.version}`);
      printResolvedPackage(metadata);

      const approved = await confirm({
        message: `Install ${NPM_PACKAGE_NAME}@${metadata.version}?`,
        default: false,
      });
      if (!approved) {
        console.log(chalk.gray('Upgrade cancelled'));
        return;
      }

      spinner = ora('Upgrading...').start();
      await installResolvedPackage(metadata);
      spinner.succeed(`Upgraded to ${metadata.version}`);
      await restartDaemonOntoInstall();
      await showWhatsNew(VERSION, metadata.version);
      console.log();
      const { command, args } = getCliLaunch(process.argv.slice(2));
      const result = spawnSync(command, args, {
        stdio: 'inherit',
        shell: false,
      });
      process.exit(childExitCode(result.status, result.signal));
    } catch (err) {
      if (isPromptCancelled(err)) return;
      spinner.fail(`Upgrade failed: ${err instanceof Error ? err.message : String(err)}`);
      console.log(chalk.gray('Run manually: agents upgrade --yes'));
    }
    console.log();
  }
}

function refreshUpdateCacheInBackground(): void {
  fetch('https://registry.npmjs.org/@phnx-labs/agents-cli/latest', {
    signal: AbortSignal.timeout(2000),
  })
    .then((response) => (response.ok ? response.json() : null))
    .then((data) => {
      if (data && typeof (data as any).version === 'string') {
        saveUpdateCheck(UPDATE_CHECK_FILE, (data as any).version);
      }
    })
    .catch(() => {
    });
}

async function checkForUpdates(mayPrompt: boolean): Promise<void> {
  if (process.env.AGENTS_CLI_DISABLE_AUTO_UPDATE) return;

  maybeWarnMultiInstall();

  const cache = readUpdateCache(UPDATE_CHECK_FILE);

  if (shouldFetchLatest(cache)) {
    refreshUpdateCacheInBackground();
  }

  if (shouldPromptUpgrade(cache, VERSION)) {
    try {
      await promptUpgrade(cache!.latestVersion, mayPrompt);
    } catch (err) {
      const { isPromptCancelled } = await import('./lib/format.js');
      if (isPromptCancelled(err)) return;
    }
  }
}

async function maybeBootstrapShimIntegration(
  requestedCommand: string | undefined,
  isDocumentationRequest: boolean,
  verboseStartup: boolean,
  quietStart: boolean,
): Promise<boolean> {
  if (quietStart || (!verboseStartup && (!process.stdin.isTTY || !process.stdout.isTTY))) {
    return false;
  }
  if (isDocumentationRequest) {
    return false;
  }
  if (requestedCommand === 'sync' || requestedCommand === 'refresh-rules') {
    return false;
  }

  const { runInteractiveShimHeal } = await import('./lib/shim-heal.js');
  const { summarizeSelfHeal } = await import('./lib/self-heal/registry.js');
  const { noticeLines, report } = await runInteractiveShimHeal();
  if (verboseStartup) {
    process.stderr.write(`[agents] startup self-heal: ${summarizeSelfHeal(report)}\n`);
  }
  if (noticeLines) {
    for (const line of noticeLines) console.log(chalk.gray(line));
  }
  return true;
}



function registerExecAliasCommand(p: Command): void {
  p.command('exec', { hidden: true })
    .allowUnknownOption()
    .allowExcessArguments()
    .action(async () => {
      console.log(chalk.yellow('Deprecated: Use "agents run" instead of "agents exec"\n'));
      const args = process.argv.slice(2);
      args[0] = 'run';
      await program.parseAsync(['node', 'agents', ...args]);
    });
}

function registerCheckTombstoneCommand(p: Command): void {
  p.command('check', { hidden: true })
    .allowUnknownOption()
    .allowExcessArguments()
    .action(async () => {
      console.error(chalk.yellow('Deprecated: "agents check" is now "agents doctor --check". Running that for you.\n'));
      const args = process.argv.slice(2);
      args[0] = 'doctor';
      args.splice(1, 0, '--check');
      await program.parseAsync(['node', 'agents', ...args]);
    });
}

function registerResourcesTombstoneCommand(p: Command): void {
  p.command('resources', { hidden: true })
    .allowUnknownOption()
    .allowExcessArguments()
    .action(async () => {
      console.error(chalk.yellow('Deprecated: "agents resources" is now "agents view --merged" (use "agents inspect <target>" for per-agent/per-repo detail). Running that for you.\n'));
      const args = process.argv.slice(2);
      args[0] = 'view';
      args.splice(1, 0, '--merged');
      await program.parseAsync(['node', 'agents', ...args]);
    });
}

function registerHqTombstoneCommand(p: Command): void {
  p.command('hq', { hidden: true })
    .allowUnknownOption()
    .allowExcessArguments()
    .action(() => {
      die('"agents hq" was removed (internal Agents HQ floor bridge, no longer used).');
    });
}

function registerInternalCommand(p: Command): void {
  const internal = p.command('_internal', { hidden: true });
  internal
    .command('friction')
    .option('--surface <surface>', 'Subsystem that hit the failure (e.g. guard, teams)')
    .option('--id <failureId>', 'Stable failure slug (e.g. git.reset-hard)')
    .option('--error <message>', 'Human-readable failure reason')
    .option('--command <command>', 'The command that was blocked')
    .action((opts: { surface?: string; id?: string; error?: string; command?: string }) => {
      if (!opts.surface || !opts.id) {
        process.exit(0);
      }
      emitFriction(opts.surface, opts.id, {
        ...(opts.error ? { error: opts.error } : {}),
        ...(opts.command ? { command: opts.command } : {}),
      });
      process.exit(0);
    });
  internal
    .command('mergeable-prs')
    .description('Print owner/repo#n for CI-green, non-author-approved open PRs (pr-merge-on-green poll)')
    .action(async () => {
      try {
        const { listMergeableRefs } = await import('./lib/github/pr-mergeable.js');
        const refs = await listMergeableRefs();
        if (refs) process.stdout.write(`${refs}\n`);
      } catch {
      }
    });
}

async function runUpgrade(version: string | undefined, options: UpgradeOptions): Promise<void> {
      if (options.all) {
        const { upgradeEveryDevice } = await import('./lib/devices/fleet-rollout.js');
        try {
          await upgradeEveryDevice(version);
        } catch (err) {
          console.error(chalk.red(err instanceof Error ? err.message : String(err)));
          process.exitCode = 1;
        }
        return;
      }
      const { default: ora } = await import('ora');
      const { confirm } = await import('@inquirer/prompts');
      const { isInteractiveTerminal, isPromptCancelled } = await import('./lib/format.js');
      const target = version ?? 'latest';
      let spinner = ora(version ? `Resolving ${NPM_PACKAGE_NAME}@${target}...` : 'Checking for updates...').start();
      try {
        const metadata = await fetchNpmPackageMetadata(target);
        const resolvedVersion = metadata.version;

        if (resolvedVersion === VERSION) {
          spinner.succeed(`Already on ${VERSION}`);
          return;
        }

        if (!version && compareVersions(resolvedVersion, VERSION) <= 0) {
          spinner.succeed(`Already ahead of latest (${VERSION} >= ${resolvedVersion})`);
          return;
        }

        const direction = compareVersions(resolvedVersion, VERSION) < 0 ? 'Downgrade' : 'Upgrade';
        spinner.succeed(`Resolved ${NPM_PACKAGE_NAME}@${resolvedVersion}`);
        printResolvedPackage(metadata);
        if (isInteractiveTerminal() && !options.yes) {
          const approved = await confirm({
            message: `Install ${NPM_PACKAGE_NAME}@${resolvedVersion}?`,
            default: false,
          });
          if (!approved) {
            console.log(chalk.gray('Upgrade cancelled'));
            return;
          }
        }

        spinner = ora(`${direction === 'Downgrade' ? 'Downgrading' : 'Upgrading'} ${VERSION} -> ${resolvedVersion}...`).start();
        await installResolvedPackage(metadata);
        spinner.succeed(`${direction}d to ${resolvedVersion}`);
        await restartDaemonOntoInstall();
        try {
          const runningRoot = resolveRunningPackageRoot(__dirname);
          const purge = remediateStaleAgentsCliInstalls({
            runningRoot,
            runningVersion: resolvedVersion,
          });
          if (purge.removed.length > 0) {
            console.log(chalk.gray(
              `Purged ${purge.removed.length} stale agents-cli install${purge.removed.length === 1 ? '' : 's'} (npx-cache / legacy / pre-1.22.30).`,
            ));
          }
          if (purge.failed.length > 0) {
            console.log(chalk.yellow(
              `Could not purge ${purge.failed.length} stale install${purge.failed.length === 1 ? '' : 's'}; re-run agents sync --prune-clis.`,
            ));
          }
          for (const u of purge.unresolved) {
            console.log(chalk.gray(
              `Duplicate ${u.version} at ${u.packageRoot} left in place; remove it with: ${u.manualRemoveCommand}`,
            ));
          }
        } catch {
        }
        if (compareVersions(resolvedVersion, VERSION) > 0) {
          await showWhatsNew(VERSION, resolvedVersion);
        }
      } catch (err) {
        if (isPromptCancelled(err)) return;
        spinner.fail(`Upgrade failed: ${err instanceof Error ? err.message : String(err)}`);
        console.log(chalk.gray(`Run manually: agents upgrade ${version ? version + ' ' : ''}--yes`));
        process.exitCode = 1;
      }
}

function registerUpgradeRuntimeCommand(p: Command): void {
  registerUpgradeCommand(p, runUpgrade);
}


async function reg(loader: ModuleLoader): Promise<void> {
  (await loader())(program);
}

async function registerEagerForRequest(name: string): Promise<boolean> {
  switch (name) {
    case 'exec':
      registerExecAliasCommand(program);
      for (const loader of COMMAND_LOADERS['run'] ?? []) await reg(loader);
      return true;
    case 'check':
      registerCheckTombstoneCommand(program);
      for (const loader of COMMAND_LOADERS['doctor'] ?? []) await reg(loader);
      return true;
    case 'resources':
      registerResourcesTombstoneCommand(program);
      for (const loader of COMMAND_LOADERS['view'] ?? []) await reg(loader);
      return true;
    case 'hq':
      registerHqTombstoneCommand(program);
      return true;
    case '_internal':
      registerInternalCommand(program);
      return true;
    case 'upgrade':
      registerUpgradeRuntimeCommand(program);
      return true;
  }

  const loaders = COMMAND_LOADERS[name];
  if (!loaders) return false;
  for (const loader of loaders) await reg(loader);
  return true;
}

program.on('command:*', (operands) => {
  const unknown = operands[0];
  const { closest, minDist } = closestTopLevelCommand(unknown, KNOWN_TOP_LEVEL_COMMANDS);

  if (minDist === 1 && closest && !RETIRED_TOP_LEVEL_COMMANDS.has(unknown)) {
    const args = process.argv.slice(2);
    args[commandTokenIndex(args) ?? 0] = closest;
    void (async () => {
      if (LAZY_COMMAND_NAMES.has(closest)) {
        for (const loader of COMMAND_LOADERS[closest] ?? []) await reg(loader);
      } else {
        await registerEagerForRequest(closest);
      }
      if (hasHostRoutingFlag(args)) {
        const { maybeRunOnHost } = await import('./lib/hosts/passthrough.js');
        if (await maybeRunOnHost(closest, args)) {
          process.exit(process.exitCode ?? 0);
        }
      }
      program.parse(['node', 'agents', ...args]);
    })();
    return;
  }

  console.error(`error: unknown command '${unknown}'`);
  if (closest && minDist <= 3) {
    console.error(`(Did you mean ${closest}?)`);
  }
  process.exit(1);
});

const passedArgs = process.argv.slice(2);
const requestedCommandIndex = commandTokenIndex(passedArgs);
const requestedCommand = requestedCommandIndex === undefined ? undefined : passedArgs[requestedCommandIndex];
const removedGroupMessage = requestedCommand === undefined
  ? undefined
  : removedToolGroupMessage(requestedCommand, passedArgs.slice(requestedCommandIndex! + 1))
    ?? removedCommandMessage(passedArgs.slice(requestedCommandIndex!));
if (removedGroupMessage) {
  console.error(removedGroupMessage);
  process.exit(1);
}
const verboseStartup = passedArgs.includes('--verbose');
const helpAllRequested = passedArgs.includes('--help-all');
const helpOrVersionRequested = passedArgs.some(
  (arg) => arg === '--help' || arg === '-h' || arg === '--version' || arg === '-V',
);
const isDocumentationRequest = helpOrVersionRequested || helpAllRequested;

const isLazyRequest = requestedCommand !== undefined && LAZY_COMMAND_NAMES.has(requestedCommand);
const rootHelpRequested =
  requestedCommand === undefined &&
  (helpAllRequested || passedArgs.includes('--help') || passedArgs.includes('-h') || passedArgs.length === 0);
let requestedIsUnknown = false;
if (rootHelpRequested) {
  await registerAllCommands(program);
} else if (requestedCommand !== undefined && !isLazyRequest) {
  const known = await registerEagerForRequest(requestedCommand);
  if (!known) {
    requestedIsUnknown = true;
  }
}

applyGlobalHelpConventions(program);

if (!helpAllRequested) {
  setCompactRootHelp(program);
}

if (isLazyRequest) {
  for (const loader of COMMAND_LOADERS[requestedCommand!]) await reg(loader);
}

if (
  requestedCommand !== undefined &&
  !requestedIsUnknown &&
  !isDocumentationRequest &&
  hasHostRoutingFlag(passedArgs)
) {
  const { maybeRunOnHost } = await import('./lib/hosts/passthrough.js');
  if (await maybeRunOnHost(requestedCommand, passedArgs)) {
    process.exit(process.exitCode ?? 0);
  }
}

if (requestedIsUnknown && requestedCommand) {
  const { closest, minDist } = closestTopLevelCommand(requestedCommand, KNOWN_TOP_LEVEL_COMMANDS);

  if (
    minDist === 1 &&
    closest &&
    !RETIRED_TOP_LEVEL_COMMANDS.has(requestedCommand)
  ) {
    passedArgs[requestedCommandIndex!] = closest;
    process.argv[requestedCommandIndex! + 2] = closest;

    if (LAZY_COMMAND_NAMES.has(closest)) {
      for (const loader of COMMAND_LOADERS[closest] ?? []) await reg(loader);
    } else {
      await registerEagerForRequest(closest);
    }

    if (!isDocumentationRequest && hasHostRoutingFlag(passedArgs)) {
      const { maybeRunOnHost } = await import('./lib/hosts/passthrough.js');
      if (await maybeRunOnHost(closest, passedArgs)) {
        process.exit(process.exitCode ?? 0);
      }
    }
  } else {
    console.error(`error: unknown command '${requestedCommand}'`);
    if (closest && minDist <= 3) {
      console.error(`(Did you mean ${closest}?)`);
    }
    process.exit(1);
  }
}

if (helpAllRequested) {
  program.outputHelp();
  process.exit(0);
}

const isReadOnlyUpdatePreview =
  !isDocumentationRequest &&
  ((passedArgs.find((arg) => !arg.startsWith('-')) === 'add' && passedArgs.includes('--update') && passedArgs.includes('--check')) ||
   (passedArgs.find((arg) => !arg.startsWith('-')) === 'doctor' && passedArgs.includes('--fix')) ||
   passedArgs.find((arg) => !arg.startsWith('-')) === 'menubar' ||
   (passedArgs[0] === 'config' && passedArgs.includes('menubar.autoUpdate')));

const startupAt = Date.now();
let startupHealed = false;
let startupClear = !isDocumentationRequest && !isReadOnlyUpdatePreview &&
  !process.env.AGENTS_CLI_DISABLE_AUTO_UPDATE && process.env.AGENTS_SKIP_MIGRATION !== '1';

const quietStart = launchesAgent(passedArgs)
  && (isPeerHop() || passedArgs.includes('--quiet') || Boolean(process.env[LAUNCH_LOG_ENV]));
if (quietStart) startQuietLaunch(passedArgs);

if (!isDocumentationRequest) {
  bootMark('bootstrap:evaluated');
  if (!isReadOnlyUpdatePreview) {
    await checkForUpdates(!quietStart && !launchesAgent(passedArgs));
    if (shouldPromptUpgrade(readUpdateCache(UPDATE_CHECK_FILE), VERSION)) startupClear = false;

    const { spawnDetachedSync } = await import('./lib/auto-pull.js');
    spawnDetachedSync();
  }
}

const metaFilePath = path.join(getUserAgentsDir(), 'agents.yaml');
const firstRun =
  passedArgs.length === 0 &&
  !fs.existsSync(metaFilePath) &&
  process.stdin.isTTY &&
  process.stdout.isTTY;

const RELINK_ATTEMPT_FILE = path.join(path.dirname(UPDATE_CHECK_FILE), '.relink-attempt');
if (!IS_DEV_BUILD && !isReadOnlyUpdatePreview && entryLinkIsStale(process.argv[1], path.dirname(__dirname))) {
  let attempted: string | undefined;
  try { attempted = fs.readFileSync(RELINK_ATTEMPT_FILE, 'utf-8').trim(); } catch {  }
  if (attempted !== VERSION) {
    await refreshAliasShims(path.dirname(__dirname));
    if (entryLinkIsStale(process.argv[1], path.dirname(__dirname))) {
      try { fs.writeFileSync(RELINK_ATTEMPT_FILE, VERSION); } catch {  }
    }
  }
}

if (firstRun) {
  try {
    const { runSetup } = await import('./commands/setup.js');
    await runSetup(program);
  } catch (err) {
    if (!(err instanceof Error && err.name === 'ExitPromptError')) {
      throw err;
    }
  }
  process.exit(0);
}

const SETUP_EXEMPT_COMMANDS = new Set(['setup', 'help', 'uninstall']);

if (process.env.AGENTS_SKIP_MIGRATION !== '1' && !isDocumentationRequest && !isReadOnlyUpdatePreview) {
  try {
    const { foldLegacySystemRepo } = await import('./lib/migrate-fold.js');
    foldLegacySystemRepo();
  } catch {  }
}

if (
  !firstRun &&
  requestedCommand &&
  !SETUP_EXEMPT_COMMANDS.has(requestedCommand) &&
  !isDocumentationRequest &&
  !isReadOnlyUpdatePreview
) {
  const { ensureInitialized } = await import('./commands/setup.js');
  await ensureInitialized(program);
}

if (process.env.AGENTS_SKIP_MIGRATION !== '1' && !isDocumentationRequest && !isReadOnlyUpdatePreview) {
  try {
    const sentinel = getMigratedSentinelPath();
    const sentinelValue = 'v22';
    let needRun = true;
    try {
      if (fs.existsSync(sentinel) && fs.readFileSync(sentinel, 'utf-8').trim() === sentinelValue) {
        needRun = false;
      }
    } catch {  }
    if (needRun) {
      startupClear = false;
      const { runMigration } = await import('./lib/installations/migrate.js');
      await runMigration();
      try {
        fs.mkdirSync(path.dirname(sentinel), { recursive: true });
        fs.writeFileSync(sentinel, sentinelValue);
      } catch {  }
    } else {
      const { pendingAccountMigrationMessage } = await import('./lib/accounts/migrate.js');
      const pending = pendingAccountMigrationMessage();
      if (pending) {
        process.stderr.write(pending + '\n');
        startupClear = false;
      }
    }
    if (!needRun &&
      fs.existsSync(path.join(getUserAgentsDir(), 'humans.yaml')) &&
      (await import('./lib/identity/client.js')).readSession()
    ) {
      const { migrateHumansToAccount } = await import('./lib/installations/migrate.js');
      await migrateHumansToAccount();
    }
  } catch {
    startupClear = false;
  }
}

if (
  process.platform === 'darwin' &&
  process.env.AGENTS_SKIP_MIGRATION !== '1' &&
  !isDocumentationRequest &&
  !isReadOnlyUpdatePreview
) {
  try {
    const { installMenubarLaunchAgentOnUpgrade } = await import('./lib/menubar/install-menubar.js');
    installMenubarLaunchAgentOnUpgrade();
  } catch {  }
}

if (passedArgs.length === 0) {
  program.outputHelp();
  process.exit(0);
}

try {
  if (!isReadOnlyUpdatePreview) {
    startupHealed = await maybeBootstrapShimIntegration(requestedCommand, isDocumentationRequest, verboseStartup, quietStart);
  }
  bootMark('bootstrap:pre-parse');
  await program.parseAsync();
} catch (err) {
  if (err instanceof Error && err.name === 'ExitPromptError') {
    process.exit(130);
  }
  if (err instanceof Error) {

    if (err.name === 'DeviceOffloadUnsupportedError') {
      console.error(err.message);
      process.exit(1);
    }
    if (err.name === 'SecretsClientError') {
      console.error(err.message);
      process.exit(1);
    }
  }
  throw err;
}
