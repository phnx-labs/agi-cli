
import type { Command } from 'commander';
import chalk from 'chalk';
import ora from 'ora';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { confirm } from '@inquirer/prompts';
import type { AgentId } from '../lib/types.js';
import { DEFAULT_SYSTEM_REPO, systemRepoSlug } from '../lib/types.js';
import { getAgentsDir, getVersionsDir, ensureAgentsDir } from '../lib/state.js';
import { isGitRepo, cloneIntoExisting, pullRepo } from '../lib/git.js';
import { isPromptCancelled, isInteractiveTerminal } from './utils.js';
import { AGENTS, agentConfigDirName, getUnmanagedAgentInstalls, countSessionFiles, agentLabel } from '../lib/agents.js';
import { setGlobalDefault } from '../lib/installations/versions.js';
import { ensureShimCurrent, switchHomeFileSymlinks, isShimsInPath, addShimsToPath, getPathSetupInstructions, assertIsolationBoundary } from '../lib/installations/shims.js';
import { setHelpSections } from '../lib/help.js';
import { registerSetupBrowserCommand, runBrowserWizard } from './setup-browser.js';
import { registerSetupComputerCommand, runComputerWizard } from './setup-computer.js';
import { registerSetupSecretsCommand } from './setup-secrets.js';
import { registerSetupToolsCommand } from './setup-tools.js';
import { hasMintedSetupToken } from '../lib/auth-mint.js';
import { resolveTermBin } from '../lib/term-client.js';
import { getCliLaunch } from '../lib/cli-entry.js';
import { runPreferencesStep } from './setup-preferences.js';
import { browserInstalled } from '../lib/browser-client.js';
import { probeComputerTrust } from '../lib/computer-client.js';
import { loadDevices } from '../lib/devices/registry.js';
import { getConfigValue, isHeadedDeviceRole, selfConfiguredDeviceRole } from '../lib/device-config.js';
import { setupSecretsPrefsPath } from './setup-secrets.js';
import { SETUP_TOOLS, getCachedToolSetup, refreshToolSetup, type SetupTool } from '../lib/setup-tool-status.js';
import { spawnSync } from 'child_process';

const HOME = os.homedir();

async function importAgent(agentId: AgentId, version: string): Promise<{ success: boolean; skipped?: boolean; error?: string }> {
  const agent = AGENTS[agentId];
  assertIsolationBoundary(agentId, 'adopt your existing install');
  const configDir = agent.configDir;
  const versionsDir = getVersionsDir();
  const versionHome = path.join(versionsDir, agentId, version, 'home');
  const versionConfigDir = path.join(versionHome, agentConfigDirName(agentId));

  if (fs.existsSync(versionConfigDir)) {
    return { success: false, skipped: true, error: `${version} already installed` };
  }

  try {
    fs.mkdirSync(versionHome, { recursive: true });

    fs.renameSync(configDir, versionConfigDir);

    fs.symlinkSync(versionConfigDir, configDir);

    setGlobalDefault(agentId, version);

    switchHomeFileSymlinks(agentId, version);

    ensureShimCurrent(agentId);

    return { success: true };
  } catch (err) {
    return { success: false, error: (err as Error).message };
  }
}

interface RunSetupOptions {
  force?: boolean;
  suppressFooter?: boolean;
  systemRepo?: boolean;
  runHub?: () => Promise<void>;
  startDaemonFn?: () => { pid: number | null; method: string };
  isDaemonEnabledFn?: () => boolean;
}

export async function runSetup(program: Command, options: RunSetupOptions = {}): Promise<void> {
  const agentsDir = getAgentsDir();
  const alreadyConfigured = isGitRepo(agentsDir);

  if (alreadyConfigured && !options.force && options.suppressFooter) return;
  const { repairFeedHooks } = await import('../lib/feed/hooks.js');
  for (const warning of repairFeedHooks()) console.error(chalk.yellow(`Feed hook setup warning: ${warning}`));

  if (alreadyConfigured && !options.force) {
    await registerUrlSchemeIfMissing();
    await (options.runHub ?? runSetupHub)();
    return;
  }

  const unmanaged = await getUnmanagedAgentInstalls();
  const sessionCounts: Partial<Record<AgentId, number>> = {};
  for (const install of unmanaged) {
    sessionCounts[install.agentId] = countSessionFiles(install.agentId);
  }

  const systemRepo = process.env.AGENTS_SYSTEM_REPO || DEFAULT_SYSTEM_REPO;

  console.log(chalk.bold('\nWelcome to agents-cli.'));

  if (options.systemRepo === false) {
    ensureAgentsDir();
    console.log(chalk.gray('Skipping system repo clone (--no-system-repo).'));
    console.log(chalk.gray(`Populate ~/.agents/.system/ yourself before running other commands that depend on it.\n`));
  } else {
    console.log(
      chalk.gray(
        alreadyConfigured
          ? `Updating the system repo from ${systemRepoSlug(systemRepo)} in ~/.agents/.system/.\n`
          : `Cloning the system repo from ${systemRepoSlug(systemRepo)} into ~/.agents/.system/.\n`,
      ),
    );

    ensureAgentsDir();

    const spinner = ora(alreadyConfigured ? 'Updating system repo...' : 'Cloning system repo...').start();

    if (isGitRepo(agentsDir)) {
      const result = await pullRepo(agentsDir);
      if (!result.success) {
        spinner.fail(`Pull failed: ${result.error}`);
        console.log(chalk.gray('Fix the issue and re-run: agents setup --force'));
        process.exit(1);
      }
      spinner.succeed(`Updated to ${result.commit}`);
    } else {
      try {
        const { execSync } = await import('child_process');
        execSync('git --version', { stdio: 'ignore' });
      } catch {
        spinner.fail('git is not installed');
        console.log(chalk.gray('Install git first: https://git-scm.com/downloads'));
        process.exit(1);
      }

      const result = await cloneIntoExisting(systemRepo, agentsDir);
      if (!result.success) {
        spinner.fail(`Clone failed: ${result.error}`);
        console.log(chalk.gray('Fix the issue and re-run: agents setup --force'));
        process.exit(1);
      }
      spinner.succeed(`Cloned ${systemRepoSlug(systemRepo)} (${result.commit})`);
    }
  }

  try {
    const enabled = options.isDaemonEnabledFn
      ? options.isDaemonEnabledFn()
      : (await import('../lib/device-config.js')).isDaemonEnabled();
    if (enabled) {
      const start = options.startDaemonFn
        ?? (await import('../lib/daemon/daemon.js')).startDaemon;
      const started = start();
      if (started.method !== 'already-running' && started.pid) {
        console.log(chalk.gray(`Started the always-on agents daemon (pid ${started.pid}).`));
      }
    }
  } catch {  }

  const { runDeviceSync } = await import('../lib/devices/sync.js');
  const dev = await runDeviceSync({ soft: true });
  if (dev.ok) {
    const { setDeviceDiscoveryStatus } = await import('../lib/devices/discovery-policy.js');
    for (const name of dev.syncedNames) setDeviceDiscoveryStatus(name, 'approved');
  }
  if (dev.ok && dev.synced > 0) {
    console.log(chalk.gray(`Discovered ${dev.synced} device${dev.synced === 1 ? '' : 's'} on your tailnet (agents devices list).`));
  }

  if (unmanaged.length > 0 && isInteractiveTerminal()) {
    console.log(chalk.bold('\nFound existing installations:\n'));

    const maxAgentLen = Math.max(...unmanaged.map(i => agentLabel(i.agentId).length));
    for (const install of unmanaged) {
      const label = agentLabel(install.agentId).padEnd(maxAgentLen);
      const sessions = sessionCounts[install.agentId] || 0;
      const sessionStr = sessions > 0 ? `${sessions} sessions` : 'no sessions';
      const versionStr = install.version ? `v${install.version}` : '';
      console.log(`  ${chalk.cyan(label)}  ${install.configDir}  ${chalk.gray(sessionStr)}  ${chalk.gray(versionStr)}`);
    }

    console.log();
    const shouldImport = await confirm({
      message: 'Import these under agents-cli management?',
      default: true,
    });

    if (shouldImport) {
      console.log();
      for (const install of unmanaged) {
        const version = install.version || 'unknown';
        const spinner = ora(`Importing ${agentLabel(install.agentId)} v${version}...`).start();

        const result = await importAgent(install.agentId, version);
        if (result.success) {
          spinner.succeed(`${agentLabel(install.agentId)} imported`);
        } else if (result.skipped) {
          spinner.warn(`${agentLabel(install.agentId)}: ${result.error} (skipped)`);
        } else {
          spinner.fail(`${agentLabel(install.agentId)}: ${result.error}`);
        }
      }

      if (!isShimsInPath()) {
        const pathResult = addShimsToPath();
        if (pathResult.success && !pathResult.alreadyPresent) {
          console.log(chalk.green(`\nAdded shims to ${pathResult.location}`));
          console.log(chalk.gray(pathResult.reloadHint));
        } else if (!pathResult.success) {
          console.log(chalk.yellow('\nTo enable version switching, add shims to PATH:'));
          console.log(chalk.gray(getPathSetupInstructions()));
        }
      }

      const totalSessions = Object.values(sessionCounts).reduce((a, b) => a + (b || 0), 0);
      if (totalSessions > 0) {
        const breakdown = unmanaged
          .filter(i => (sessionCounts[i.agentId] || 0) > 0)
          .map(i => `${agentLabel(i.agentId)} (${sessionCounts[i.agentId] || 0})`)
          .join(', ');
        console.log(chalk.gray(`\n${totalSessions} sessions available across ${breakdown}`));
        console.log(chalk.cyan('  sessions') + chalk.gray('  # browse them'));
      }
    }
  }

  await registerUrlSchemeIfMissing();

  if (options.suppressFooter) return;

  await (options.runHub ?? runSetupHub)();

  console.log(chalk.bold('\nSetup complete. Try:'));
  console.log(chalk.cyan('  agents view                 ') + chalk.gray(' # see what\'s installed'));
  console.log(chalk.cyan('  agents run <agent> "hello"  ') + chalk.gray(' # run an agent'));
  console.log(chalk.gray('\nWhen you want your own editable repo, scaffold one with:'));
  console.log(chalk.cyan('  agents repos add --init'));
}

async function registerUrlSchemeIfMissing(): Promise<void> {
  if (!isInteractiveTerminal() || !isHeadedDeviceRole(selfConfiguredDeviceRole())) return;
  const { agentsUrlSchemeStatus, registerAgentsUrlScheme } = await import('../lib/deeplink/register.js');
  if (agentsUrlSchemeStatus().registered) return;
  const scheme = registerAgentsUrlScheme({ ifMissing: true });
  if (scheme.registered) console.log(chalk.gray('Registered the agents:// URL scheme (artifact session deep links).'));
  else console.log(chalk.yellow(`Could not register the agents:// URL scheme: ${scheme.detail}`));
}

export async function ensureInitialized(program: Command): Promise<void> {
  const agentsDir = getAgentsDir();
  if (isGitRepo(agentsDir)) return;

  if (!isInteractiveTerminal()) {
    console.error(chalk.red('agents-cli is not set up. Run: agents setup'));
    process.exit(1);
  }

  console.log(chalk.yellow('\nagents-cli has not been set up yet.'));
  const proceed = await confirm({
    message: 'Run `agents setup` now?',
    default: true,
  }).catch(() => false);

  if (!proceed) {
    console.log(chalk.gray('Skipped. Run `agents setup` when ready.'));
    process.exit(0);
  }

  await runSetup(program, { suppressFooter: true });
}

type SetupPhase = 'browser' | 'computer' | 'secrets' | 'term' | 'accounts' | 'fleet' | 'preferences';
type SetupStatusState = 'ready' | 'missing' | 'n/a';
interface SetupStatusRow {
  phase: 'core' | SetupPhase;
  state: SetupStatusState;
  detail: string;
}

export async function getSetupStatus(): Promise<SetupStatusRow[]> {
  const browserCliInstalled = browserInstalled();
  const configuredBrowserProfile = getConfigValue('browser.profile').value as string | undefined;
  const browserReady = browserCliInstalled && !!configuredBrowserProfile;
  const computerState = process.platform === 'darwin' ? (await probeComputerTrust() ? 'ready' : 'missing') : 'n/a';
  const devices = await loadDevices();
  const coreReady = isGitRepo(getAgentsDir());
  const secretsReady = fs.existsSync(setupSecretsPrefsPath());
  const termReady = resolveTermBin() !== null;
  const minted = hasMintedSetupToken();
  const interactiveHost = getConfigValue('interactive.host').value;
  const defaultBrowser = getConfigValue('browser.profile').value;
  return [
    { phase: 'core', state: coreReady ? 'ready' : 'missing', detail: coreReady ? 'system repo ready' : 'system repo missing' },
    { phase: 'browser', state: browserReady ? 'ready' : 'missing', detail: browserReady ? `profile ${configuredBrowserProfile}` : !browserCliInstalled ? 'browser CLI not installed (npm i -g @phnx-labs/browser-cli)' : 'no default profile (agents setup browser)' },
    { phase: 'computer', state: computerState, detail: computerState === 'ready' ? 'helper trusted' : computerState === 'n/a' ? 'macOS local setup only' : 'helper not running or not trusted' },
    { phase: 'secrets', state: secretsReady ? 'ready' : 'missing', detail: secretsReady ? 'defaults chosen' : 'defaults not chosen' },
    { phase: 'term', state: termReady ? 'ready' : 'missing', detail: termReady ? 'installed' : 'not installed (accounts add/login spawn it)' },
    { phase: 'accounts', state: minted.ready ? 'ready' : 'missing', detail: minted.detail },
    { phase: 'fleet', state: Object.keys(devices).length ? 'ready' : 'missing', detail: Object.keys(devices).length ? `${Object.keys(devices).length} device${Object.keys(devices).length === 1 ? '' : 's'} registered` : 'no devices registered' },
    { phase: 'preferences', state: interactiveHost || defaultBrowser ? 'ready' : 'missing', detail: [interactiveHost && `host ${interactiveHost}`, defaultBrowser && `browser ${defaultBrowser}`].filter(Boolean).join(' · ') || 'interactive host and browser unset' },
  ];
}

function renderSetupStatus(rows: SetupStatusRow[]): void {
  console.log(chalk.bold('\nagents setup — onboarding\n'));
  for (const row of rows) {
    const marker = row.state === 'ready' ? chalk.green('[x]') : row.state === 'n/a' ? chalk.gray('[-]') : chalk.yellow('[ ]');
    const label = row.phase[0].toUpperCase() + row.phase.slice(1);
    console.log(`  ${marker} ${label.padEnd(12)} ${chalk.gray(row.detail)}`);
  }
}

export const PHASE_COMMANDS: Readonly<Record<'term' | 'accounts' | 'fleet', readonly string[]>> = {
  term: ['setup', 'tools', '--tool', 'term'],
  accounts: ['accounts', 'add', 'claude'],
  fleet: ['devices', 'sync'],
};

function runAgentsCommand(args: readonly string[]): void {
  const launch = getCliLaunch([...args]);
  const res = spawnSync(launch.command, launch.args, { stdio: 'inherit', env: process.env });
  if (res.error) throw res.error;
  if (res.status !== 0) console.log(chalk.yellow(`agents ${args.join(' ')} exited ${res.status ?? 'abnormally'}.`));
}

async function runSetupPhase(phase: SetupPhase): Promise<void> {
  if (phase === 'browser') await runBrowserWizard();
  else if (phase === 'computer') await runComputerWizard();
  else if (phase === 'secrets') await import('./setup-secrets.js').then((m) => m.runSecretsSetupWizard());
  else if (phase === 'preferences') await runPreferencesStep();
  else runAgentsCommand(PHASE_COMMANDS[phase]);
}

export async function runSetupHub(deps: {
  interactive?: boolean;
  selectPhase?: (rows: SetupStatusRow[]) => Promise<SetupPhase | 'exit'>;
  runPhase?: (phase: SetupPhase) => Promise<void>;
} = {}): Promise<void> {
  const interactive = deps.interactive ?? isInteractiveTerminal();
  if (!interactive) {
    const rows = await getSetupStatus();
    renderSetupStatus(rows);
    if (rows.some((row) => row.phase === 'core' && row.state === 'missing')) process.exitCode = 1;
    return;
  }
  try {
    while (true) {
      const rows = await getSetupStatus();
      renderSetupStatus(rows);
      let pick: SetupPhase | 'exit';
      if (deps.selectPhase) {
        pick = await deps.selectPhase(rows);
      } else {
        const { select } = await import('@inquirer/prompts');
        pick = await select<SetupPhase | 'exit'>({
          message: 'Choose a phase to configure',
          choices: [
            ...rows.filter((row): row is SetupStatusRow & { phase: SetupPhase } => row.phase !== 'core' && row.state !== 'n/a').map((row) => ({
              name: `${row.state === 'ready' ? '[x]' : '[ ]'} ${row.phase.padEnd(12)} ${row.detail}`,
              value: row.phase,
            })),
            { name: 'Exit setup', value: 'exit' as const },
          ],
        });
      }
      if (pick === 'exit') return;
      console.log();
      await (deps.runPhase ?? runSetupPhase)(pick);
    }
  } catch (err) {
    if (isPromptCancelled(err)) return;
    console.log(chalk.yellow(`Optional setup skipped: ${(err as Error).message}`));
  }
}

export function registerSetupCommand(program: Command): void {
  const setupCmd = program
    .command('setup')
    .description('Set up agents-cli, or re-open the capability onboarding hub.')
    .option('-f, --force', 'Re-run setup even if ~/.agents/.system/ already exists (use with caution)')
    .option('--no-system-repo', 'Skip cloning the system repo (you must populate ~/.agents/.system/ yourself)');

  registerSetupBrowserCommand(setupCmd);
  registerSetupComputerCommand(setupCmd);
  registerSetupToolsCommand(setupCmd);
  registerSetupSecretsCommand(setupCmd);

  setupCmd.command('status')
    .description('Show setup readiness for core, browser, computer, secrets, term, accounts, fleet, and preferences.')
    .option('--json', 'print machine-readable JSON')
    .option('--tool <name>', 'Read cached standalone tool status: browser, computer, secrets, term, or all')
    .option('--refresh', 'Explicitly refresh only the selected standalone tool health checks')
    .action(async (options: { json?: boolean; tool?: string; refresh?: boolean }) => {
      if (options.tool || options.refresh) {
        const selected = options.tool ?? 'all';
        if (selected !== 'all' && !SETUP_TOOLS.includes(selected as SetupTool)) throw new Error('Unknown tool. Choose browser, computer, secrets, term, or all.');
        const rows = options.refresh
          ? await refreshToolSetup(selected as SetupTool | 'all')
          : getCachedToolSetup().filter((row) => selected === 'all' || row.tool === selected);
        if (options.json) console.log(JSON.stringify(rows));
        else for (const row of rows) console.log(`${row.tool}: ${row.installed === false ? 'not installed' : row.readiness} · ${row.detail}`);
        return;
      }
      const rows = await getSetupStatus();
      if (options.json) console.log(JSON.stringify(rows, null, 2));
      else renderSetupStatus(rows);
      if (rows.some((row) => row.state === 'missing')) process.exitCode = 1;
    });

  setHelpSections(setupCmd, {
    examples: `
      # First-time setup (clones the system repo into ~/.agents/.system/)
      agents setup

      # Re-run after corruption or to repair ~/.agents/.system/
      agents setup --force

      # Where each capability stands, then the standalone CLIs at their pinned versions
      agents setup status
      agents setup tools
    `,
    notes: `
      What it does:
        1. Clones the system repo into ~/.agents/.system/
        2. Imports any unmanaged agent installations it finds
        3. Registers the agents:// URL scheme (artifact session deep links)
        4. Opens a re-runnable capability menu with live ready/missing status

      Each menu entry runs the command that owns it, which you can also run directly:
        browser, computer, secrets  agents setup browser | computer | secrets
        term                        agents setup tools --tool term
        accounts                    agents accounts add claude [name]
        fleet                       agents devices sync
        preferences                 asks which machine you sit at and picks a default browser profile

      To install CLIs from agents.yaml and sync resources into version homes:
        agents sync --local -y
    `,
  });

  setupCmd.action(async (options) => {
      try {
        await runSetup(program, options);
      } catch (err) {
        if (isPromptCancelled(err)) {
          console.log(chalk.yellow('\nCancelled'));
          return;
        }
        throw err;
      }
    });
}
