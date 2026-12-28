
import type { Command } from 'commander';
import chalk from 'chalk';
import type { AgentId } from '../lib/types.js';
import { AGENTS } from '../lib/agents.js';
import { setHelpSections } from '../lib/help.js';
import {
  parseConfigKey,
  formatConfigKey,
  formatAgentVersion,
  devicePropertyToConfigName,
  configKeyStorageHint,
  listKnownConfigKeys,
  MENUBAR_CONFIG_KEYS,
  type ParsedConfigKey,
  type ParsedRunConfigKey,
  type ParsedDeviceConfigKey,
} from '../lib/config-keys.js';
import { budgetSnapshot, getBudgetValue, setBudgetValue, parseBudgetAmount } from '../lib/budget/config.js';
import {
  resolveRunDefaults,
  setRunDefaultModel,
  setRunDefaultMode,
  setRunDefaultEffort,
  unsetRunDefault,
  type RunDefaultEntry,
} from '../lib/run-defaults.js';
import { resolveTierOverride, setTierOverride, clearTierOverride } from '../lib/model-tier-overrides.js';
import {
  getConfigValue,
  setConfigValue,
  unsetConfigValue,
  listConfig,
  configKeySpec,
  type ConfigEntry,
} from '../lib/device-config.js';
import { readMeta, updateMeta, getActiveRulesPreset, setActiveRulesPreset, clearActiveRulesPreset } from '../lib/state.js';
import { getGlobalDefault, isVersionInstalled } from '../lib/installations/store.js';
import { resolveVersionAliasLoose, syncResourcesToVersion } from '../lib/installations/versions.js';
import { discoverRulesLayers } from '../lib/rules/compose.js';
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'yaml';
import { listNativeAccounts, readAccountRegistry } from '../lib/account-registry.js';
import { registryAccountServesHarness } from '../lib/accounting/account-pool.js';
import { MODEL_TIERS } from '../lib/model-tiers.js';
import { machineId } from '../lib/machine-id.js';
import { getProjectRoot, setProjectRoot } from '../lib/project-root.js';
import {
  readDaemonServicesConfig,
  readStoredDaemonLogLevel,
  daemonServicesConfigProblem,
  setDaemonServiceEnabled,
  writeDaemonLogLevel,
  DAEMON_SERVICE_IDS,
} from '../lib/daemon-services.js';
import { LOG_LEVELS, parseLogLevel, type LogLevel } from '../lib/daemon/diagnostics.js';
import { isDaemonRunning, readRunningDaemonServices, signalDaemonReload } from '../lib/daemon/daemon.js';
import {
  rawAgentAutoUpdateSetting,
  rawGlobalAutoUpdateSetting,
  setAgentAutoUpdateEnabled,
  setGlobalAutoUpdateEnabled,
  unsetAgentAutoUpdateEnabled,
  unsetGlobalAutoUpdateEnabled,
} from '../lib/installations/update-policy.js';

interface ConfigListOptions {
  json?: boolean;
  device?: string;
}


function parseBool(value: string, key: string): boolean {
  const v = value.trim().toLowerCase();
  if (v === 'on' || v === 'true') return true;
  if (v === 'off' || v === 'false') return false;
  throw new Error(`Config key '${key}' expects a boolean ('on' or 'off'), got '${value}'.`);
}

function parseStringList(raw: string, key: string): string[] {
  const text = raw.trim();
  if (!text.startsWith('[')) return text.split(',').map((item) => item.trim());
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`Config key '${key}' expects a JSON array of strings or comma-separated items, got '${raw}'.`);
  }
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string')) {
    throw new Error(`Config key '${key}' expects a JSON array of strings, got '${raw}'.`);
  }
  return parsed as string[];
}

export function parseLeadAccount(raw: string): string {
  const name = raw.trim();
  const names = [
    ...listNativeAccounts(readMeta()).filter((a) => a.agent === 'claude').map((a) => a.name),
    ...Object.values(readAccountRegistry().accounts).filter((a) => registryAccountServesHarness(a, 'claude', true)).map((a) => a.name),
  ].filter((n): n is string => Boolean(n));
  if (!names.includes(name)) {
    throw new Error(`lead.account '${name}' is not a Claude account here. Known: ${names.join(', ') || 'none'} (agents accounts list).`);
  }
  return name;
}

function parseValue(key: string, parsed: ParsedConfigKey, raw: string): unknown {
  switch (parsed.scope) {
    case 'budget':
      return parseBudgetAmount(parsed.property, raw);
    case 'run':
      return raw.trim();
    case 'interactive':
      return raw.trim();
    case 'auto':
      return raw.trim();
    case 'browser':
      return raw.trim();
    case 'project':
      return raw.trim();
    case 'summarizer':
      return parsed.property === 'enabled' ? parseBool(raw, key) : raw.trim();
    case 'updates':
      return parseBool(raw, key);
    case 'lead':
      return parsed.property === 'account' ? parseLeadAccount(raw) : raw.trim();
    case 'daemon': {
      if (parsed.property !== 'logLevel') return parseBool(raw, key);
      const level = parseLogLevel(raw.trim());
      if (!level) throw new Error(`Config key '${key}' expects one of ${LOG_LEVELS.join(', ').toLowerCase()}, got '${raw}'.`);
      return level;
    }
    case 'menubar': {
      const spec = configKeySpec(formatConfigKey(parsed));
      if (spec.type === 'bool') return parseBool(raw, key);
      if (spec.type === 'int') {
        if (!/^\d+$/.test(raw.trim())) {
          throw new Error(`Config key '${key}' expects an integer, got '${raw}'.`);
        }
        return Number.parseInt(raw.trim(), 10);
      }
      if (spec.type === 'string-list') return parseStringList(raw, key);
      return raw.trim();
    }
    case 'rules':
      return raw.trim();
    case 'device': {
      const property = parsed.property;
      switch (property) {
        case 'role':
          return raw.trim();
        case 'max-agents':
          if (!/^\d+$/.test(raw.trim())) {
            throw new Error(`Config key '${key}' expects an integer, got '${raw}'.`);
          }
          return Number.parseInt(raw.trim(), 10);
        case 'daemon':
        case 'tmux':
        case 'browser.remote-control':
          return parseBool(raw, key);
        case 'browser.task-idle-minutes':
          if (!/^\d+$/.test(raw.trim())) {
            throw new Error(`Config key '${key}' expects a non-negative integer, got '${raw}'.`);
          }
          return Number.parseInt(raw.trim(), 10);
        case 'notes':
          return raw.trim();
        case 'formFactor':
          return raw.trim();
        case 'browser.profile':
        case 'browser.viewer':
          return raw.trim();
      }
      const unhandled: never = property;
      throw new Error(`Config key '${key}' has no parse rule for device property '${String(unhandled)}'.`);
    }
  }
}

function setConfig(parsed: ParsedConfigKey, value: unknown): void {
  switch (parsed.scope) {
    case 'budget':
      setBudgetValue(parsed.property, value);
      return;
    case 'run': {
      const selector = `${parsed.agent}:${parsed.version}`;
      if (parsed.property === 'tier') {
        setTierOverride(selector, parsed.tier!, value as string);
        return;
      }
      if (parsed.property === 'model') {
        setRunDefaultModel(selector, value as string);
      } else if (parsed.property === 'mode') {
        setRunDefaultMode(selector, value as string);
      } else {
        setRunDefaultEffort(selector, value as string);
      }
      return;
    }
    case 'interactive': {
      setConfigValue('interactive.host', value as string);
      return;
    }
    case 'auto': {
      setConfigValue('auto.pool', value as string);
      return;
    }
    case 'browser': {
      if (parsed.property === 'device') {
        setConfigValue('browser.device', value as string);
        return;
      }
      setConfigValue(
        parsed.property === 'viewer' ? 'browser.viewer' : 'browser.profile',
        value as string,
        parsed.device ? { device: parsed.device } : undefined,
      );
      return;
    }
    case 'project':
      setProjectRoot(value as string);
      return;
    case 'summarizer': {
      setConfigValue(`summarizer.${parsed.property}`, value);
      return;
    }
    case 'updates': {
      if (parsed.agent) setAgentAutoUpdateEnabled(parsed.agent, value as boolean);
      else setGlobalAutoUpdateEnabled(value as boolean);
      return;
    }
    case 'menubar': {
      setConfigValue(formatConfigKey(parsed), value);
      return;
    }
    case 'lead':
      setConfigValue(formatConfigKey(parsed), value);
      return;
    case 'daemon':
      if (parsed.property === 'enabled') setConfigValue('daemon.enabled', value);
      else if (parsed.property === 'logLevel') reportMovedServicesFile(writeDaemonLogLevel(value as LogLevel));
      else reportMovedServicesFile(setDaemonServiceEnabled(parsed.service, value as boolean));
      return;
    case 'device': {
      const configName = devicePropertyToConfigName(parsed.property);
      if (parsed.property === 'notes') {
        const existing = (getConfigValue('notes', { device: parsed.device }).value as string[] | undefined) ?? [];
        setConfigValue('notes', [...existing, value as string], { device: parsed.device });
      } else {
        setConfigValue(configName, value, { device: parsed.device });
      }
      return;
    }
    case 'rules':
      applyRulesPreset(parsed.agent, parsed.version, value as string);
      return;
  }
}

function unsetConfig(parsed: ParsedConfigKey): boolean {
  switch (parsed.scope) {
    case 'budget': {
      const had = getBudgetValue(parsed.property) !== undefined;
      setBudgetValue(parsed.property, undefined);
      return had;
    }
    case 'run': {
      const selector = `${parsed.agent}:${parsed.version}`;
      if (parsed.property === 'tier') {
        return clearTierOverride(selector, parsed.tier);
      }
      return unsetRunDefault(selector);
    }
    case 'interactive': {
      const had = getConfigValue('interactive.host').value !== undefined;
      unsetConfigValue('interactive.host');
      return had;
    }
    case 'auto': {
      const had = getConfigValue('auto.pool').value !== undefined;
      unsetConfigValue('auto.pool');
      return had;
    }
    case 'browser': {
      if (parsed.property === 'device') {
        const had = getConfigValue('browser.device').value !== undefined;
        unsetConfigValue('browser.device');
        return had;
      }
      const target = parsed.device ? { device: parsed.device } : undefined;
      const name = parsed.property === 'viewer' ? 'browser.viewer' : 'browser.profile';
      const had = getConfigValue(name, target).value !== undefined;
      unsetConfigValue(name, target);
      return had;
    }
    case 'project': {
      const had = getProjectRoot() !== undefined;
      updateMeta((meta) => ({ ...meta, projectRoot: undefined }));
      return had;
    }
    case 'summarizer': {
      const name = `summarizer.${parsed.property}`;
      const had = getConfigValue(name).value !== undefined;
      unsetConfigValue(name);
      return had;
    }
    case 'updates': {
      if (parsed.agent) {
        const had = rawAgentAutoUpdateSetting(parsed.agent) !== undefined;
        unsetAgentAutoUpdateEnabled(parsed.agent);
        return had;
      }
      const had = rawGlobalAutoUpdateSetting() !== undefined;
      unsetGlobalAutoUpdateEnabled();
      return had;
    }
    case 'menubar': {
      const name = formatConfigKey(parsed);
      const had = getConfigValue(name).value !== undefined;
      unsetConfigValue(name);
      return had;
    }
    case 'lead': {
      const name = formatConfigKey(parsed);
      const had = getConfigValue(name).value !== undefined;
      unsetConfigValue(name);
      return had;
    }
    case 'daemon': {
      if (parsed.property === 'enabled') {
        const had = getConfigValue('daemon.enabled').value !== undefined;
        unsetConfigValue('daemon.enabled');
        return had;
      }
      if (parsed.property === 'logLevel') {
        const had = readStoredDaemonLogLevel() !== undefined;
        if (had || daemonServicesConfigProblem()) reportMovedServicesFile(writeDaemonLogLevel(undefined));
        return had;
      }
      const had = readDaemonServicesConfig().services[parsed.service] === false;
      if (had || daemonServicesConfigProblem()) reportMovedServicesFile(setDaemonServiceEnabled(parsed.service, true));
      return had;
    }
    case 'device': {
      const configName = devicePropertyToConfigName(parsed.property);
      const had = getConfigValue(configName, { device: parsed.device }).value !== undefined;
      unsetConfigValue(configName, { device: parsed.device });
      return had;
    }
    case 'rules':
      return unsetRulesPreset(parsed.agent, parsed.version);
  }
}

function getConfig(parsed: ParsedConfigKey): unknown {
  switch (parsed.scope) {
    case 'budget':
      return getBudgetValue(parsed.property);
    case 'run': {
      const defaults = resolveRunDefaults(parsed.agent, parsed.version);
      if (parsed.property === 'tier') {
        return resolveTierOverride(parsed.agent, parsed.version)[parsed.tier!];
      }
      return defaults[parsed.property];
    }
    case 'interactive':
      return getConfigValue('interactive.host').value;
    case 'auto':
      return getConfigValue('auto.pool').value;
    case 'browser': {
      if (parsed.property === 'device') {
        return getConfigValue('browser.device').value;
      }
      return getConfigValue(
        parsed.property === 'viewer' ? 'browser.viewer' : 'browser.profile',
        parsed.device ? { device: parsed.device } : undefined,
      ).value;
    }
    case 'project':
      return getProjectRoot();
    case 'summarizer':
      return getConfigValue(`summarizer.${parsed.property}`).value;
    case 'updates':
      return parsed.agent ? rawAgentAutoUpdateSetting(parsed.agent) : rawGlobalAutoUpdateSetting();
    case 'menubar':
      return getConfigValue(formatConfigKey(parsed)).value;
    case 'lead':
      return getConfigValue(formatConfigKey(parsed)).value;
    case 'daemon':
      if (parsed.property === 'enabled') return getConfigValue('daemon.enabled').value;
      if (parsed.property === 'logLevel') return readStoredDaemonLogLevel()?.toLowerCase();
      return readDaemonServicesConfig().services[parsed.service];
    case 'device': {
      const configName = devicePropertyToConfigName(parsed.property);
      return getConfigValue(configName, { device: parsed.device }).value;
    }
    case 'rules':
      return getActiveRulesPreset(parsed.agent, resolveRulesVersion(parsed.agent, parsed.version));
  }
}

function resolveRulesVersion(agent: AgentId, version: string): string {
  let resolved = version;
  if (version === 'default' || version === 'pinned' || version === 'any') {
    const globalDefault = getGlobalDefault(agent);
    if (!globalDefault) {
      throw new Error(`No global default version for ${agent}. Pass rules.${agent}@<version>.preset.`);
    }
    resolved = globalDefault;
  } else if (version === 'latest' || version === 'oldest') {
    const picked = resolveVersionAliasLoose(agent, version);
    if (!picked) throw new Error(`No ${agent} versions installed.`);
    resolved = picked;
  }
  if (!isVersionInstalled(agent, resolved)) {
    throw new Error(`${agent}@${resolved} is not installed.`);
  }
  return resolved;
}

function knownRulesPresets(): string[] {
  const names = new Set<string>();
  for (const layer of discoverRulesLayers()) {
    const yamlPath = path.join(layer.rulesDir, 'rules.yaml');
    if (!fs.existsSync(yamlPath)) continue;
    try {
      const parsed = yaml.parse(fs.readFileSync(yamlPath, 'utf-8')) as { presets?: Record<string, unknown> } | null;
      for (const name of Object.keys(parsed?.presets || {})) names.add(name);
    } catch {  }
  }
  return Array.from(names).sort();
}

function applyRulesPreset(agent: AgentId, versionToken: string, preset: string): void {
  const version = resolveRulesVersion(agent, versionToken);
  const presets = knownRulesPresets();
  if (!presets.includes(preset)) {
    throw new Error(`Unknown preset: ${preset}. Available: ${presets.join(', ') || 'none'}.`);
  }
  setActiveRulesPreset(agent, version, preset);
  syncResourcesToVersion(agent, version);
}

function unsetRulesPreset(agent: AgentId, versionToken: string): boolean {
  const version = resolveRulesVersion(agent, versionToken);
  const had = clearActiveRulesPreset(agent, version);
  if (had) syncResourcesToVersion(agent, version);
  return had;
}

function formatValue(value: unknown): string {
  if (value === undefined) return chalk.gray('(unset)');
  if (typeof value === 'boolean') return value ? chalk.green('true') : chalk.red('false');
  return chalk.cyan(JSON.stringify(value));
}

function* listRunConfigEntries(): Generator<{ key: string; value: unknown; hint: string }> {
  const meta = readMeta();
  for (const [selector, defaults] of Object.entries(meta.run?.defaults ?? {})) {
    const [agent, version] = selector.split(':');
    if (!agent || !version) continue;
    const base = `run.${formatAgentVersion(agent as AgentId, version)}`;
    const d = defaults as Record<string, unknown>;
    for (const prop of ['model', 'mode', 'effort'] as const) {
      if (d[prop] !== undefined) {
        const key = `${base}.${prop}`;
        yield { key, value: d[prop], hint: configKeyStorageHint(parseConfigKey(key)) };
      }
    }
  }
  for (const [selector, tiers] of Object.entries(meta.model?.tiers ?? {})) {
    const [agent, version] = selector.split(':');
    if (!agent || !version) continue;
    const base = `run.${formatAgentVersion(agent as AgentId, version)}.tier`;
    for (const tier of MODEL_TIERS) {
      const value = (tiers as Record<string, string>)[tier];
      if (value !== undefined) {
        const key = `${base}.${tier}`;
        yield { key, value, hint: configKeyStorageHint(parseConfigKey(key)) };
      }
    }
  }
}

function* listCentralConfigEntries(): Generator<{ key: string; value: unknown; hint: string }> {
  const meta = readMeta();
  if (meta.config?.interactiveHost !== undefined) {
    yield { key: 'interactive.host', value: meta.config.interactiveHost, hint: 'config.interactiveHost' };
  }
  if (meta.config?.autoPool !== undefined) {
    yield { key: 'auto.pool', value: meta.config.autoPool, hint: 'config.autoPool' };
  }
  if (meta.projectRoot !== undefined) {
    yield { key: 'project.root', value: meta.projectRoot, hint: 'devices.<self>.projectRoot' };
  }
  const browserProfile = getConfigValue('browser.profile').value;
  if (browserProfile !== undefined) {
    const key = 'browser.profile';
    yield { key, value: browserProfile, hint: configKeyStorageHint(parseConfigKey(key)) };
  }

  const browserViewer = getConfigValue('browser.viewer').value;
  if (browserViewer !== undefined) {
    const key = 'browser.viewer';
    yield { key, value: browserViewer, hint: configKeyStorageHint(parseConfigKey(key)) };
  }

  const browserDevice = getConfigValue('browser.device').value;
  if (browserDevice !== undefined) {
    const key = 'browser.device';
    yield { key, value: browserDevice, hint: configKeyStorageHint(parseConfigKey(key)) };
  }

  for (const key of ['summarizer.enabled', 'summarizer.baseUrl', 'summarizer.model'] as const) {
    const value = getConfigValue(key).value;
    if (value !== undefined) {
      yield { key, value, hint: configKeyStorageHint(parseConfigKey(key)) };
    }
  }

  for (const key of ['lead.model', 'lead.account', 'lead.voice.bundle'] as const) {
    const value = getConfigValue(key).value;
    if (value !== undefined) yield { key, value, hint: configKeyStorageHint(parseConfigKey(key)) };
  }

  const globalAutoUpdate = rawGlobalAutoUpdateSetting();
  if (globalAutoUpdate !== undefined) {
    yield { key: 'updates.auto', value: globalAutoUpdate, hint: configKeyStorageHint(parseConfigKey('updates.auto')) };
  }
  for (const agent of Object.keys(AGENTS) as AgentId[]) {
    const value = rawAgentAutoUpdateSetting(agent);
    if (value !== undefined) {
      const key = `updates.${agent}.auto`;
      yield { key, value, hint: configKeyStorageHint(parseConfigKey(key)) };
    }
  }

  const logLevel = readStoredDaemonLogLevel();
  if (logLevel !== undefined) {
    yield { key: 'daemon.logLevel', value: logLevel.toLowerCase(), hint: configKeyStorageHint(parseConfigKey('daemon.logLevel')) };
  }
  const services = readDaemonServicesConfig().services;
  for (const id of DAEMON_SERVICE_IDS) {
    if (services[id] !== false) continue;
    const key = `daemon.services.${id}`;
    yield { key, value: false, hint: configKeyStorageHint(parseConfigKey(key)) };
  }

  for (const key of MENUBAR_CONFIG_KEYS) {
    const value = getConfigValue(key).value;
    if (value !== undefined) {
      yield { key, value, hint: configKeyStorageHint(parseConfigKey(key)) };
    }
  }

  for (const [agent, versions] of Object.entries(meta.versions ?? {})) {
    for (const [version, slot] of Object.entries(versions ?? {})) {
      if (!slot?.rulesPreset) continue;
      const key = `rules.${formatAgentVersion(agent as AgentId, version)}.preset`;
      yield { key, value: slot.rulesPreset, hint: configKeyStorageHint(parseConfigKey(key)) };
    }
  }
}

function* listDeviceConfigEntries(device: string): Generator<{ key: string; value: unknown; hint: string }> {
  for (const entry of listConfig({ device })) {
    if (entry.value === undefined) continue;
    const prefix = `devices.${device}.`;
    let key: string;
    switch (entry.spec.name) {
      case 'agents.max-concurrent':
        key = `${prefix}max-agents`;
        break;
      case 'daemon.enabled':
        key = device === machineId() ? 'daemon.enabled' : `${prefix}daemon`;
        break;
      case 'tmux.enabled':
        key = `${prefix}tmux`;
        break;
      case 'browser.remote-control':
        key = `${prefix}browser.remote-control`;
        break;
      case 'browser.task-idle-minutes':
        key = `${prefix}browser.task-idle-minutes`;
        break;
      case 'notes':
        key = `${prefix}notes`;
        break;
      case 'formFactor':
        key = `${prefix}formFactor`;
        break;
      case 'browser.profile':
        if (device === machineId()) continue;
        key = `${prefix}browser.profile`;
        break;
      case 'browser.viewer':
        if (device === machineId()) continue;
        key = `${prefix}browser.viewer`;
        break;
      default:
        continue;
    }
    yield { key, value: entry.value, hint: configKeyStorageHint(parseConfigKey(key)) };
  }
}

function reportMovedServicesFile(movedTo: string | undefined): void {
  if (movedTo) console.error(chalk.yellow(`The daemon services file could not be read; it is kept as ${movedTo} and a fresh one was written.`));
}

function applyDaemonConfigLive(parsed: ParsedConfigKey): void {
  if (parsed.scope !== 'daemon') return;
  if (parsed.property === 'enabled') {
    if (isDaemonRunning()) console.log(chalk.gray('The daemon keeps running; daemon.enabled only decides what auto-starts it. Stop it: agents daemon stop'));
    return;
  }
  if (!isDaemonRunning()) return;
  if (parsed.property === 'service' && readDaemonServicesConfig().services[parsed.service] !== false) {
    const running = readRunningDaemonServices();
    if (running && !running.includes(parsed.service)) {
      console.log(chalk.yellow(`${parsed.service} was off when this daemon started, so it starts on the next restart: agents daemon restart`));
      return;
    }
  }
  console.log(signalDaemonReload()
    ? chalk.gray('Reload signal sent. Confirm: agents daemon')
    : chalk.yellow('Reload signal not delivered; it applies on the next daemon start: agents daemon restart'));
}

export function registerConfigCommand(program: Command): void {
  const config = program
    .command('config')
    .description('Get, set, list, and unset run defaults, tier overrides, rule presets, the projects root, device options, and spend caps.');

  setHelpSections(config, {
    examples: `
      agents config set run.claude@*.model best
      agents config set run.claude@*.tier.best claude-opus-4-8
      agents config set run.claude@2.1.45.model claude-opus-4-8
      agents config set run.claude@*.mode auto
      agents config set interactive.host zion
      agents config set browser.profile work
      agents config set project.root ~/src/github.com/<you>
      agents config set devices.mac-mini.max-agents 4
      agents config set updates.auto off
      agents config set updates.claude.auto off
      agents config set menubar.menu.tabOrder home,goals,sessions,inbox
      agents config set menubar.menu.pinnedProjects '["Rush","AGI Menu"]'
      agents config set menubar.menu.homeGoals company,myDay
      agents config set menubar.statusbar.goalCountdown on
      agents config set daemon.enabled off
      agents config set daemon.services.device-probe off
      agents config set daemon.logLevel debug
      agents config get run.claude@*.model
      agents config unset run.claude@*.tier.best
      agents config list
      agents config set budget.per_day 50
    `,
    notes: `
      Every agent/harness reference uses agent@version. Use * for all versions.
      Tier overrides are part of the run namespace: run.<agent@version>.tier.<tier>.
      Project root is auto-inferred from the current Git repository when unset.
      A list key takes the whole list: comma-separated, or a JSON array for names with commas.
      Spend caps use budget.<cap>; config list includes current spend.
    `,
  });

  config
    .command('list')
    .description('List configured config keys and their values')
    .option('--device <name>', 'List config for a specific device instead of this machine')
    .option('--json', 'Output machine-readable JSON')
    .action((opts: ConfigListOptions) => {
      try {
        const entries: Array<{ key: string; value: unknown; hint: string }> = [];

        if (!opts.device) {
          const budget = budgetSnapshot();
          for (const [key, value] of Object.entries(budget.config)) {
            if (key === 'per_agent') {
              for (const [agent, cap] of Object.entries(value as Record<string, number>)) entries.push({ key: `budget.per_agent.${agent}`, value: cap, hint: `Spent today: ${budget.perAgentSpend[agent] ?? 0} USD` });
            } else entries.push({ key: `budget.${key}`, value, hint: key === 'per_day' ? `Spent today: ${budget.daySpend} USD` : key === 'per_project' ? `Project spend: ${budget.projectSpend} USD` : 'Spend cap configuration' });
          }
          entries.push({ key: 'budget.spend', value: { day: budget.daySpend, project: budget.projectSpend, per_agent_day: budget.perAgentSpend }, hint: 'Current spend in USD (read-only)' });
          entries.push(...listRunConfigEntries());
          entries.push(...listCentralConfigEntries());
          entries.push(...listDeviceConfigEntries(machineId()));
        } else {
          entries.push(...listDeviceConfigEntries(opts.device));
        }

        entries.sort((a, b) => a.key.localeCompare(b.key));
        const servicesProblem = opts.device ? undefined : daemonServicesConfigProblem();
        if (servicesProblem) console.error(chalk.yellow(`${servicesProblem}, so the daemon keys show their defaults. Repair: agents config unset daemon.logLevel`));

        if (opts.json) {
          process.stdout.write(JSON.stringify(entries, null, 2) + '\n');
          return;
        }

        if (entries.length === 0) {
          console.log(chalk.gray('No config values set.'));
          console.log(chalk.gray("Set one with: agents config set run.claude@*.model best"));
          return;
        }

        console.log(chalk.bold('Config\n'));
        for (const { key, value, hint } of entries) {
          console.log(`  ${chalk.cyan(key.padEnd(42))} ${formatValue(value)}`);
          console.log(`  ${''.padEnd(42)} ${chalk.gray(hint)}`);
        }
      } catch (err: any) {
        console.error(chalk.red(err.message));
        process.exit(1);
      }
    });

  config
    .command('get <key>')
    .description('Get the current value of a config key')
    .option('--json', 'Output machine-readable JSON')
    .action((key: string, opts: { json?: boolean }) => {
      try {
        const parsed = parseConfigKey(key);
        const value = getConfig(parsed);
        if (opts.json) {
          process.stdout.write(JSON.stringify({ key, value: value ?? null }, null, 2) + '\n');
          return;
        }
        console.log(`${chalk.cyan(key)} = ${formatValue(value)}`);
      } catch (err: any) {
        console.error(chalk.red(err.message));
        process.exit(1);
      }
    });

  config
    .command('set <key> <value>')
    .description('Set a config key')
    .action((key: string, value: string) => {
      try {
        const parsed = parseConfigKey(key);
        const typed = parseValue(key, parsed, value);
        setConfig(parsed, typed);
        console.log(chalk.green('Set:') + ` ${chalk.cyan(key)} = ${formatValue(parsed.scope === 'daemon' && parsed.property === 'logLevel' ? (typed as string).toLowerCase() : typed)}`);
        applyDaemonConfigLive(parsed);
      } catch (err: any) {
        console.error(chalk.red(err.message));
        process.exit(1);
      }
    });

  config
    .command('unset <key>')
    .description('Unset a config key (restore default behavior)')
    .action((key: string) => {
      try {
        const parsed = parseConfigKey(key);
        const removed = unsetConfig(parsed);
        if (removed) applyDaemonConfigLive(parsed);
        if (removed) {
          console.log(chalk.green(`Unset ${key}`));
        } else {
          console.log(chalk.gray(`No value set for ${key}`));
        }
      } catch (err: any) {
        console.error(chalk.red(err.message));
        process.exit(1);
      }
    });


}
