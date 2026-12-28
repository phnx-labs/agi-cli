import { validateBudgetCap } from './budget/config.js';

import { AGENTS } from './agents.js';
import type { AgentId } from './types.js';
import { MODEL_TIERS, type ModelTier } from './model-tiers.js';
import { VERSION_RE } from './run-defaults.js';
import { DAEMON_SERVICE_IDS, getDaemonServicesConfigPath, type DaemonServiceId } from './daemon-services.js';

export type ConfigScope = 'budget' | 'run' | 'interactive' | 'auto' | 'browser' | 'project' | 'device' | 'summarizer' | 'updates' | 'menubar' | 'lead' | 'rules' | 'daemon';

export const MENUBAR_MENU_PROPERTIES = [
  'defaultProject',
  'todoProject',
  'workingRowsShown',
  'showPreviews',
  'projectPriorityFilter',
  'hideCompletedMilestones',
  'bannerWhenNeedsYou',
  'includeOtherDeviceRequests',
  'groupBy',
  'thenBy',
  'projectScope',
  'projectSort',
  'ticketSort',
  'showPullRequests',
  'sessionUpdates',
  'showBrowserSessions',
  'showComputerSessions',
  'deviceSort',
  'headlessAgent',
  'headlessFallbackAgent',
  'headlessPlacement',
  'pinnedProjects',
  'tabOrder',
  'hiddenTabs',
  'groupTicketsByMilestone',
  'ticketGroup',
  'prGroupOpen',
  'prGroupMerged',
  'homeGoals',
  'homeSections',
  'sessionFilter',
  'artifactApps',
  'githubHidden',
  'githubDrafts',
  'githubBots',
  'notifyUrgent',
  'notifyHigh',
  'notifyNormal',
  'notifyLow',
] as const;

export const MENUBAR_STATUSBAR_PROPERTIES = ['goalCountdown'] as const;

export type MenubarSection = 'menu' | 'statusbar';

export const MENUBAR_CONFIG_KEYS: readonly string[] = [
  'menubar.enabled',
  'menubar.autoUpdate',
  ...MENUBAR_MENU_PROPERTIES.map((p) => `menubar.menu.${p}`),
  ...MENUBAR_STATUSBAR_PROPERTIES.map((p) => `menubar.statusbar.${p}`),
];

export interface ParsedRunConfigKey {
  scope: 'run';
  agent: AgentId;
  version: string;
  property: 'model' | 'mode' | 'effort' | 'tier';
  tier?: ModelTier;
}

export interface ParsedInteractiveConfigKey {
  scope: 'interactive';
  property: 'host';
}

export interface ParsedAutoConfigKey {
  scope: 'auto';
  property: 'pool';
}

export interface ParsedBrowserConfigKey {
  scope: 'browser';
  property: 'profile' | 'viewer' | 'device';
  device?: string;
}

export interface ParsedProjectConfigKey {
  scope: 'project';
  property: 'root';
}

export interface ParsedDeviceConfigKey {
  scope: 'device';
  device: string;
  property: DeviceConfigProperty;
}

export interface ParsedSummarizerConfigKey {
  scope: 'summarizer';
  property: 'enabled' | 'baseUrl' | 'model';
}

export interface ParsedLeadConfigKey {
  scope: 'lead';
  property: 'model' | 'account' | 'voice.bundle';
}

export interface ParsedRulesConfigKey {
  scope: 'rules';
  agent: AgentId;
  version: string;
  property: 'preset';
}

export interface ParsedUpdatesConfigKey {
  scope: 'updates';
  property: 'auto';
  agent?: AgentId;
}

export interface ParsedMenubarConfigKey {
  scope: 'menubar';
  section?: MenubarSection;
  property: string;
}

export type ParsedDaemonConfigKey =
  | { scope: 'daemon'; property: 'enabled' }
  | { scope: 'daemon'; property: 'logLevel' }
  | { scope: 'daemon'; property: 'service'; service: DaemonServiceId };

export type ParsedConfigKey =
  | { scope: 'budget'; property: string }
  | ParsedRunConfigKey
  | ParsedInteractiveConfigKey
  | ParsedAutoConfigKey
  | ParsedBrowserConfigKey
  | ParsedProjectConfigKey
  | ParsedDeviceConfigKey
  | ParsedSummarizerConfigKey
  | ParsedUpdatesConfigKey
  | ParsedMenubarConfigKey
  | ParsedLeadConfigKey
  | ParsedRulesConfigKey
  | ParsedDaemonConfigKey;

export type DeviceConfigProperty =
  | 'role'
  | 'max-agents'
  | 'daemon'
  | 'tmux'
  | 'browser.remote-control'
  | 'browser.task-idle-minutes'
  | 'notes'
  | 'browser.profile'
  | 'browser.viewer'
  | 'formFactor';

const DEVICE_CONFIG_PROPERTIES: DeviceConfigProperty[] = [
  'browser.viewer',
  'role',
  'max-agents',
  'daemon',
  'tmux',
  'browser.remote-control',
  'browser.task-idle-minutes',
  'notes',
  'browser.profile',
  'formFactor',
];

function parseAgentVersion(token: string): { agent: AgentId; version: string } {
  const sep = token.includes('@') ? '@' : ':';
  const [agentPart, versionPart = '*'] = token.split(sep);
  const agent = agentPart.toLowerCase();
  if (!(agent in AGENTS)) {
    throw new Error(
      `Unknown agent '${agentPart}'. Known agents: ${Object.keys(AGENTS).join(', ')}.`,
    );
  }
  if (!VERSION_RE.test(versionPart)) {
    throw new Error(
      `Invalid version '${versionPart}' in '${token}'. Use *, latest, or [A-Za-z0-9._+-]{1,64}.`,
    );
  }
  return { agent: agent as AgentId, version: versionPart };
}

export function formatAgentVersion(agent: AgentId, version: string): string {
  return `${agent}@${version}`;
}

export function parseConfigKey(key: string): ParsedConfigKey {
  const raw = key.trim();
  if (!raw) throw new Error('Config key is required.');

  const runMatch = raw.match(/^run\.(.+)\.(model|mode|effort)$/);
  if (runMatch) {
    const { agent, version } = parseAgentVersion(runMatch[1]);
    return { scope: 'run', agent, version, property: runMatch[2] as 'model' | 'mode' | 'effort' };
  }

  const tierMatch = raw.match(/^run\.(.+)\.tier\.(cheap|default|best|ultra)$/i);
  if (tierMatch) {
    const { agent, version } = parseAgentVersion(tierMatch[1]);
    return { scope: 'run', agent, version, property: 'tier', tier: tierMatch[2].toLowerCase() as ModelTier };
  }

  if (raw === 'interactive.host') {
    return { scope: 'interactive', property: 'host' };
  }

  if (raw === 'auto.pool') {
    return { scope: 'auto', property: 'pool' };
  }

  if (raw === 'browser.profile') {
    return { scope: 'browser', property: 'profile' };
  }

  if (raw === 'browser.viewer') {
    return { scope: 'browser', property: 'viewer' };
  }

  if (raw === 'browser.device') {
    return { scope: 'browser', property: 'device' };
  }

  if (raw === 'project.root') {
    return { scope: 'project', property: 'root' };
  }

  const summarizerMatch = raw.match(/^summarizer\.(enabled|baseUrl|model)$/);
  if (summarizerMatch) {
    return { scope: 'summarizer', property: summarizerMatch[1] as 'enabled' | 'baseUrl' | 'model' };
  }

  if (raw === 'lead.model') return { scope: 'lead', property: 'model' };
  if (raw === 'lead.account') return { scope: 'lead', property: 'account' };
  if (raw === 'lead.voice.bundle') return { scope: 'lead', property: 'voice.bundle' };

  if (raw === 'menubar.enabled') return { scope: 'menubar', property: 'enabled' };
  if (raw === 'menubar.autoUpdate') return { scope: 'menubar', property: 'autoUpdate' };

  const menubarMatch = raw.match(/^menubar\.(menu|statusbar)\.(.+)$/);
  if (menubarMatch) {
    if (!MENUBAR_CONFIG_KEYS.includes(raw)) {
      throw new Error(`Unknown AGI Menu preference '${key}'. Known keys: ${MENUBAR_CONFIG_KEYS.join(', ')}.`);
    }
    return { scope: 'menubar', section: menubarMatch[1] as MenubarSection, property: menubarMatch[2] };
  }

  if (raw === 'updates.auto') {
    return { scope: 'updates', property: 'auto' };
  }

  if (raw === 'daemon.enabled') return { scope: 'daemon', property: 'enabled' };
  if (raw === 'daemon.logLevel') return { scope: 'daemon', property: 'logLevel' };
  const daemonServiceMatch = raw.match(/^daemon\.services\.(.+)$/);
  if (daemonServiceMatch) {
    const service = daemonServiceMatch[1];
    if (!DAEMON_SERVICE_IDS.includes(service as DaemonServiceId)) {
      throw new Error(`Unknown daemon service '${service}'. Known: ${DAEMON_SERVICE_IDS.join(', ')}.`);
    }
    return { scope: 'daemon', property: 'service', service: service as DaemonServiceId };
  }

  const updatesAgentMatch = raw.match(/^updates\.(.+)\.auto$/);
  if (updatesAgentMatch) {
    const agentPart = updatesAgentMatch[1].toLowerCase();
    if (!(agentPart in AGENTS)) {
      throw new Error(`Unknown agent '${updatesAgentMatch[1]}' in '${key}'. Known agents: ${Object.keys(AGENTS).join(', ')}.`);
    }
    return { scope: 'updates', agent: agentPart as AgentId, property: 'auto' };
  }

  const deviceMatch = raw.match(
    /^devices\.(.+)\.(role|max-agents|daemon|tmux|notes|formFactor|browser\.remote-control|browser\.task-idle-minutes|browser\.profile|browser\.viewer|computer\.host)$/,
  );
  if (deviceMatch) {
    return {
      scope: 'device',
      device: deviceMatch[1],
      property: deviceMatch[2] as DeviceConfigProperty,
    };
  }

  if (raw.startsWith('budget.')) {
    const property = raw.slice(7);
    validateBudgetCap(property);
    return { scope: 'budget', property };
  }

  if (raw.startsWith('run.')) {
    throw new Error(
      `Invalid run config key '${key}'. Expected run.<agent@version>.<model|mode|effort> or run.<agent@version>.tier.<cheap|default|best|ultra>.`,
    );
  }
  if (raw.startsWith('interactive.')) {
    throw new Error(`Invalid interactive config key '${key}'. Use interactive.host.`);
  }
  if (raw.startsWith('auto.')) {
    throw new Error(`Invalid auto config key '${key}'. Use auto.pool.`);
  }
  if (raw.startsWith('browser.')) {
    throw new Error(`Invalid browser config key '${key}'. Use browser.profile, browser.viewer, or browser.device.`);
  }
  if (raw.startsWith('project.')) {
    throw new Error(`Invalid project config key '${key}'. Use project.root.`);
  }
  if (raw.startsWith('summarizer.')) {
    throw new Error(`Invalid summarizer config key '${key}'. Use summarizer.enabled, summarizer.baseUrl, or summarizer.model.`);
  }
  if (raw.startsWith('lead.')) {
    throw new Error(`Invalid lead config key '${key}'. Use lead.model, lead.account or lead.voice.bundle.`);
  }
  if (raw.startsWith('updates.')) {
    throw new Error(`Invalid updates config key '${key}'. Use updates.auto or updates.<agent>.auto.`);
  }
  if (raw.startsWith('daemon.')) {
    throw new Error(`Invalid daemon config key '${key}'. Use daemon.enabled, daemon.logLevel, or daemon.services.<id>.`);
  }
  if (raw.startsWith('menubar.')) {
    throw new Error(
      `Invalid AGI Menu config key '${key}'. Use ${MENUBAR_CONFIG_KEYS.join(', ')}.`,
    );
  }
  if (raw.startsWith('devices.')) {
    throw new Error(
      `Invalid device config key '${key}'. Expected devices.<name>.<${DEVICE_CONFIG_PROPERTIES.join('|')}>.`,
    );
  }

  const rulesMatch = raw.match(/^rules\.(.+)\.preset$/);
  if (rulesMatch) {
    const { agent, version } = parseAgentVersion(rulesMatch[1]);
    return { scope: 'rules', agent, version, property: 'preset' };
  }
  if (raw.startsWith('rules.')) {
    throw new Error(`Invalid rules config key '${key}'. Use rules.<agent@version>.preset.`);
  }

  throw new Error(
    `Unknown config scope in '${key}'. Use one of: run, interactive, auto, browser, project, devices, summarizer, updates, menubar, lead, rules, daemon.`,
  );
}

export function formatConfigKey(parsed: ParsedConfigKey): string {
  switch (parsed.scope) {
    case 'budget':
      return `budget.${parsed.property}`;
    case 'run':
      if (parsed.property === 'tier') {
        return `run.${formatAgentVersion(parsed.agent, parsed.version)}.tier.${parsed.tier}`;
      }
      return `run.${formatAgentVersion(parsed.agent, parsed.version)}.${parsed.property}`;
    case 'interactive':
      return 'interactive.host';
    case 'auto':
      return 'auto.pool';
    case 'browser':
      return parsed.device
        ? `devices.${parsed.device}.browser.${parsed.property}`
        : `browser.${parsed.property}`;
    case 'project':
      return 'project.root';
    case 'device':
      return `devices.${parsed.device}.${parsed.property}`;
    case 'summarizer':
      return `summarizer.${parsed.property}`;
    case 'updates':
      return parsed.agent ? `updates.${parsed.agent}.auto` : 'updates.auto';
    case 'menubar':
      return parsed.section ? `menubar.${parsed.section}.${parsed.property}` : `menubar.${parsed.property}`;
    case 'lead':
      return `lead.${parsed.property}`;
    case 'rules':
      return `rules.${formatAgentVersion(parsed.agent, parsed.version)}.preset`;
    case 'daemon':
      return parsed.property === 'service' ? `daemon.services.${parsed.service}` : `daemon.${parsed.property}`;
  }
}

export function listKnownConfigKeys(): string[] {
  const keys: string[] = ['budget.per_run', 'budget.per_day', 'budget.per_project', 'budget.per_agent.<agent>', 'budget.on_exceed', 'budget.require_confirm_over'];
  keys.push(
    'run.<agent@version>.model',
    'run.<agent@version>.mode',
    'run.<agent@version>.effort',
    'rules.<agent@version>.preset',
  );
  for (const tier of MODEL_TIERS) {
    keys.push(`run.<agent@version>.tier.${tier}`);
  }
  keys.push(
    'interactive.host',
    'auto.pool',
    'browser.profile',
    'browser.viewer',
    'browser.device',
    'project.root',
    'summarizer.enabled',
    'summarizer.baseUrl',
    'summarizer.model',
    'updates.auto',
    'updates.<agent>.auto',
    'lead.model',
    'lead.account',
    'lead.voice.bundle',
    'daemon.enabled',
    'daemon.logLevel',
    'daemon.services.<id>',
  );
  keys.push(...MENUBAR_CONFIG_KEYS);
  for (const prop of DEVICE_CONFIG_PROPERTIES) {
    keys.push(`devices.<name>.${prop}`);
  }
  return keys;
}

export function devicePropertyToConfigName(property: DeviceConfigProperty): string {
  switch (property) {
    case 'role':
      return 'role';
    case 'max-agents':
      return 'agents.max-concurrent';
    case 'daemon':
      return 'daemon.enabled';
    case 'tmux':
      return 'tmux.enabled';
    case 'browser.remote-control':
      return 'browser.remote-control';
    case 'browser.task-idle-minutes':
      return 'browser.task-idle-minutes';
    case 'notes':
      return 'notes';
    case 'browser.profile':
      return 'browser.profile';
    case 'browser.viewer':
      return 'browser.viewer';
    case 'formFactor':
      return 'formFactor';
  }
}

export function configKeyStorageHint(parsed: ParsedConfigKey): string {
  switch (parsed.scope) {
    case 'budget':
      return `budget.${parsed.property}`;
    case 'run':
      if (parsed.property === 'tier') {
        return `model.tiers.${parsed.agent}:${parsed.version}.${parsed.tier}`;
      }
      return `run.defaults.${parsed.agent}:${parsed.version}.${parsed.property}`;
    case 'interactive':
      return 'config.interactiveHost';
    case 'auto':
      return 'config.autoPool';
    case 'browser': {
      if (parsed.property === 'device') {
        return 'config.defaultBrowserDevice (central agents.yaml; syncs fleet-wide)';
      }
      const yamlKey = parsed.property === 'viewer' ? 'browserViewer' : 'defaultBrowserProfile';
      return parsed.device
        ? `devices/${parsed.device}/agents.yaml config.${yamlKey}`
        : `devices/<self>/agents.yaml config.${yamlKey}`;
    }
    case 'project':
      return 'devices.<self>.projectRoot';
    case 'device':
      return `devices/${parsed.device}/agents.yaml config (${devicePropertyToConfigName(parsed.property)}; fleet default: fleet.defaults.config)`;
    case 'summarizer': {
      const yamlKey = parsed.property === 'enabled'
        ? 'summarizerEnabled'
        : parsed.property === 'baseUrl' ? 'summarizerBaseUrl' : 'summarizerModel';
      return `config.${yamlKey} (central agents.yaml; syncs fleet-wide)`;
    }
    case 'updates':
      return parsed.agent
        ? `config.updatesAgentAuto.${parsed.agent} (central agents.yaml; syncs fleet-wide)`
        : 'config.updatesAuto (central agents.yaml; syncs fleet-wide)';
    case 'lead':
      return `config.${{ model: 'leadModel', account: 'leadAccount', 'voice.bundle': 'leadVoiceBundle' }[parsed.property]} (central agents.yaml; syncs fleet-wide)`;
    case 'daemon':
      if (parsed.property === 'enabled') return 'devices/<self>/agents.yaml config (daemon.enabled)';
      return parsed.property === 'logLevel'
        ? `${getDaemonServicesConfigPath()} logLevel (this machine)`
        : `${getDaemonServicesConfigPath()} services.${parsed.service} (this machine)`;
    case 'menubar':
      if (parsed.property === 'enabled') return 'devices/<self>/agents.yaml config.menubarEnabled';
      return `config.menubar${parsed.section === 'menu' ? 'Menu' : parsed.section === 'statusbar' ? 'Statusbar' : ''}${parsed.property.charAt(0).toUpperCase()}${parsed.property.slice(1)} (central agents.yaml; syncs fleet-wide)`;
    case 'rules':
      return `versions.${parsed.agent}.${parsed.version}.rulesPreset`;
  }
}
