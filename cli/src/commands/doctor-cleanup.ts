import chalk from 'chalk';
import { applyAccountMigration, previewAccountMigration, formatMigrationPlan } from '../lib/accounts/migrate.js';
import { confirm } from '@inquirer/prompts';
import type { AgentId } from '../lib/types.js';
import {
  diffVersionCommands,
  iterCommandsCapableVersions,
  removeCommandFromVersion,
} from '../lib/commands.js';
import {
  diffVersionSkills,
  iterSkillsCapableVersions,
  removeSkillFromVersion,
} from '../lib/plugins/skills.js';
import {
  listUnmanagedHooksInVersionHome,
  iterHooksCapableVersions,
  removeHookFromVersion,
} from '../lib/hooks/install.js';
import {
  diffVersionPlugins,
  iterPluginsCapableVersions,
  removePluginSkillFromVersion,
} from '../lib/plugins/plugins.js';
import {
  diffVersionSubagents,
  iterSubagentsCapableVersions,
  removeSubagentFromVersion,
} from '../lib/subagents.js';
import { getGlobalDefault } from '../lib/installations/versions.js';
import { resolveAgentName, formatAgentError } from '../lib/agents.js';
import { pruneDuplicates } from './view.js';
import { isInteractiveTerminal, isPromptCancelled } from './utils.js';

type ResourceType = 'commands' | 'skills' | 'hooks' | 'plugins' | 'subagents';
type StateType = 'sessions';
type PruneType = ResourceType | 'versions' | StateType;

const RESOURCE_TYPES: ResourceType[] = ['commands', 'skills', 'hooks', 'plugins', 'subagents'];
const STATE_TYPES: StateType[] = ['sessions'];
const ALL_TYPES: PruneType[] = [...RESOURCE_TYPES, 'versions', ...STATE_TYPES];

interface PruneOptions {
  all?: boolean;
  dryRun?: boolean;
  yes?: boolean;
  olderThan?: string;
}

interface OrphanGroup {
  type: ResourceType;
  agent: AgentId;
  version: string;
  orphans: string[];
}

function scopePairs(
  pairs: Array<{ agent: AgentId; version: string }>,
  all: boolean,
): Array<{ agent: AgentId; version: string }> {
  if (all) return pairs;
  return pairs.filter((p) => p.version === getGlobalDefault(p.agent));
}

function collectOrphans(types: ResourceType[], all: boolean): OrphanGroup[] {
  const groups: OrphanGroup[] = [];

  if (types.includes('commands')) {
    for (const { agent, version } of scopePairs(iterCommandsCapableVersions(), all)) {
      const diff = diffVersionCommands(agent, version);
      const removable = [...diff.orphans, ...diff.toRemove];
      if (removable.length > 0) {
        groups.push({ type: 'commands', agent, version, orphans: removable });
      }
    }
  }

  if (types.includes('skills')) {
    for (const { agent, version } of scopePairs(iterSkillsCapableVersions(), all)) {
      const diff = diffVersionSkills(agent, version);
      if (diff.orphans.length > 0) {
        groups.push({ type: 'skills', agent, version, orphans: diff.orphans });
      }
    }
  }

  if (types.includes('hooks')) {
    for (const { agent, version } of scopePairs(iterHooksCapableVersions(), all)) {
      const orphans = listUnmanagedHooksInVersionHome(agent, version);
      if (orphans.length > 0) {
        groups.push({ type: 'hooks', agent, version, orphans });
      }
    }
  }

  if (types.includes('plugins')) {
    for (const { agent, version } of scopePairs(iterPluginsCapableVersions(), all)) {
      const diff = diffVersionPlugins(agent, version);
      if (diff.orphans.length > 0) {
        groups.push({ type: 'plugins', agent, version, orphans: diff.orphans });
      }
    }
  }

  if (types.includes('subagents')) {
    for (const { agent, version } of scopePairs(iterSubagentsCapableVersions(), all)) {
      const diff = diffVersionSubagents(agent, version);
      if (diff.orphans.length > 0) {
        groups.push({ type: 'subagents', agent, version, orphans: diff.orphans });
      }
    }
  }

  return groups;
}

function removeOne(group: OrphanGroup, name: string): { success: boolean; error?: string } {
  switch (group.type) {
    case 'commands':
      return removeCommandFromVersion(group.agent, group.version, name);
    case 'skills':
      return removeSkillFromVersion(group.agent, group.version, name);
    case 'hooks':
      return removeHookFromVersion(group.agent, group.version, name);
    case 'plugins':
      return removePluginSkillFromVersion(group.agent, group.version, name);
    case 'subagents':
      return removeSubagentFromVersion(group.agent, group.version, name);
  }
}

interface ParsedTarget {
  resourceTypes: ResourceType[];
  includeVersions: boolean;
  stateType?: StateType;
  versionAgent?: AgentId;
}

function parseTarget(arg: string | undefined): ParsedTarget {
  if (!arg) {
    return { resourceTypes: RESOURCE_TYPES, includeVersions: true };
  }
  if (RESOURCE_TYPES.includes(arg as ResourceType)) {
    return { resourceTypes: [arg as ResourceType], includeVersions: false };
  }
  if (STATE_TYPES.includes(arg as StateType)) {
    return { resourceTypes: [], includeVersions: false, stateType: arg as StateType };
  }
  if (arg === 'versions') {
    return { resourceTypes: [], includeVersions: true };
  }
  const agentId = resolveAgentName(arg);
  if (agentId) {
    return { resourceTypes: [], includeVersions: true, versionAgent: agentId };
  }
  console.log(chalk.red(`Unknown prune target: ${arg}`));
  console.log(chalk.gray(`Available types: accounts, ${ALL_TYPES.join(', ')}`));
  console.log(chalk.gray(formatAgentError(arg)));
  process.exit(1);
}

async function runSessionsPrune(options: PruneOptions): Promise<void> {
  if (options.olderThan || options.yes || options.dryRun) {
    console.log(chalk.gray('Session prune flags are accepted for compatibility but do not delete data.'));
  }
  console.log(chalk.yellow('Session history is durable. agents-cli does not hard-delete session records.'));
  console.log(chalk.gray('Browse sessions with: sessions'));
}

async function runOrphanPrune(
  resourceTypes: ResourceType[],
  options: PruneOptions,
): Promise<void> {
  const groups = collectOrphans(resourceTypes, options.all === true);

  if (groups.length === 0) {
    console.log(chalk.green('No orphans.'));
    return;
  }

  const total = groups.reduce((n, g) => n + g.orphans.length, 0);

  console.log(chalk.bold('Orphans (in version home, unmanaged by any source)\n'));
  for (const g of groups) {
    const label = `${g.type} · ${g.agent}@${g.version}`;
    console.log(`  ${chalk.cyan(label)}  ${g.orphans.join(', ')}`);
  }
  console.log();

  if (options.dryRun) {
    console.log(chalk.gray(`${total} orphan(s). Run without --dry-run to delete.`));
    return;
  }

  if (!options.yes) {
    if (!isInteractiveTerminal()) {
      console.log(chalk.yellow('Non-interactive shell: pass -y to confirm, or --dry-run to preview.'));
      process.exit(1);
    }
    let ok = false;
    try {
      ok = await confirm({
        message: `Delete ${total} orphan${total === 1 ? '' : 's'}?`,
        default: false,
      });
    } catch (err) {
      if (isPromptCancelled(err)) {
        console.log(chalk.gray('Cancelled'));
        return;
      }
      throw err;
    }
    if (!ok) {
      console.log(chalk.gray('Cancelled'));
      return;
    }
  }

  let removed = 0;
  let failures = 0;
  for (const g of groups) {
    for (const name of g.orphans) {
      const r = removeOne(g, name);
      if (r.success) {
        removed++;
      } else {
        failures++;
        console.log(chalk.red(`  ! ${g.type} ${g.agent}@${g.version} ${name}: ${r.error}`));
      }
    }
  }

  const summary = `Pruned ${removed} orphan${removed === 1 ? '' : 's'}`;
  console.log(chalk.green(summary) + (failures > 0 ? chalk.red(`, ${failures} failed`) : '') + '.');
}

export async function cleanupInstallations(target: string | undefined, options: PruneOptions): Promise<void> {
  if (target === 'accounts') {
    const plan = await previewAccountMigration();
    console.log(formatMigrationPlan(plan));
    if (options.dryRun || plan.totals.slots + plan.totals.trash + plan.totals.deferred === 0) return;
    if (!options.yes) {
      if (!isInteractiveTerminal()) throw new Error('Pass --yes to confirm account conversion, or --dry-run to preview.');
      if (!await confirm({ message: 'Convert these account homes into slots?', default: false })) return;
    }
    const result = await applyAccountMigration(undefined, {}, plan);
    console.log(`Account conversion complete. Recovery manifest: ${result.manifestPath}`);
    if (result.plan.totals.deferred) console.log('Busy homes were left in place. Run agents doctor --fix accounts again after they stop.');
    return;
  }
  const parsed = parseTarget(target);

  if (parsed.stateType) {
    switch (parsed.stateType) {
      case 'sessions':
        await runSessionsPrune(options);
        break;
    }
    return;
  }

  if (parsed.resourceTypes.length > 0) {
    await runOrphanPrune(parsed.resourceTypes, options);
    if (parsed.includeVersions) console.log();
  }

  if (parsed.includeVersions) {
    const versionLabel = parsed.versionAgent ? ` for ${parsed.versionAgent}` : '';
    console.log(chalk.bold(`Duplicate versions${versionLabel}`));
    await pruneDuplicates(parsed.versionAgent, options.yes === true, options.dryRun === true);
  }
}
