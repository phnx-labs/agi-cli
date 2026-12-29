import { ALL_AGENT_IDS } from './agents.js';
import { getBudgetValue, parseBudgetAmount, setBudgetValue } from './budget/config.js';
import { setRunDefault, unsetRunDefault } from './run-defaults.js';
import { clearTierOverride, setTierOverride } from './model-tier-overrides.js';
import { devicePropertyToConfigName, MENUBAR_CONFIG_KEYS, parseConfigKey, type ParsedConfigKey, type ParsedDeviceConfigKey } from './config-keys.js';
import { appendConfigValue, configKeySpec, deviceDocExists, getConfigValue, setConfigValue, unsetConfigValue } from './device-config.js';
import { machineId } from './machine-id.js';
import { assertValidDeviceName } from './devices/registry.js';

const originalKeys = ['lead.model', 'summarizer.model', 'summarizer.enabled', 'auto.pool'];

export const writableKeys = [
  ...originalKeys, 'interactive.host', 'browser.device', 'browser.profile', 'browser.viewer', 'lead.voice.bundle',
  'summarizer.baseUrl', 'updates.auto', ...ALL_AGENT_IDS.map(id => `updates.${id}.auto`), ...MENUBAR_CONFIG_KEYS,
];

export function canWriteSetting(key: string, unset: boolean, typed = true): boolean {
  if (!typed) return originalKeys.includes(key);
  return writableKeys.includes(key) || (unset && key === 'lead.account');
}

export function parseBool(value: string, key: string): boolean {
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

export function parseSetting(name: string, raw: string, key = name) {
  const spec = configKeySpec(name);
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

type DefaultKey = Extract<ParsedConfigKey, { scope: 'budget' | 'run' }>;

export function defaultKey(key: string): DefaultKey | undefined {
  if (!key.startsWith('budget.') && !key.startsWith('run.')) return;
  try {
    const parsed = parseConfigKey(key);
    if (parsed.scope === 'budget' || parsed.scope === 'run') return parsed;
  } catch {
    return;
  }
}

export function writeDefault(parsed: DefaultKey, raw?: string, cwd?: string) {
  let had: boolean;
  if (parsed.scope === 'budget') {
    if (raw !== undefined) {
      const value = parseBudgetAmount(parsed.property, raw);
      setBudgetValue(parsed.property, value);
      return { status: 'set' as const, value };
    }
    had = getBudgetValue(parsed.property, cwd) !== undefined;
    setBudgetValue(parsed.property, undefined);
  } else {
    const selector = `${parsed.agent}:${parsed.version}`;
    if (raw !== undefined) {
      const value = raw.trim();
      if (parsed.property === 'tier') setTierOverride(selector, parsed.tier!, value);
      else setRunDefault(selector, { [parsed.property]: value });
      return { status: 'set' as const, value };
    }
    had = parsed.property === 'tier' ? clearTierOverride(selector, parsed.tier) : unsetRunDefault(selector, parsed.property);
  }
  return { status: had ? 'unset' as const : 'absent' as const };
}

function parseDeviceProperty(key: string, parsed: ParsedDeviceConfigKey, raw: string) {
  const property = parsed.property;
  switch (property) {
    case 'role':
    case 'notes':
    case 'formFactor':
    case 'browser.profile':
    case 'browser.viewer':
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
  }
  const unhandled: never = property;
  throw new Error(`Config key '${key}' has no parse rule for device property '${String(unhandled)}'.`);
}

export function writeDeviceProperty(key: string, parsed: ParsedDeviceConfigKey, raw?: string) {
  const name = devicePropertyToConfigName(parsed.property);
  const target = { device: parsed.device };
  if (raw === undefined) {
    const had = getConfigValue(name, target).value !== undefined;
    unsetConfigValue(name, target);
    return { status: had ? 'unset' as const : 'absent' as const };
  }
  const value = parseDeviceProperty(key, parsed, raw);
  if (parsed.property === 'notes') appendConfigValue(name, value as string, target);
  else setConfigValue(name, value, target);
  return { status: 'set' as const, value };
}

export function deviceKey(key: string): ParsedDeviceConfigKey | undefined {
  if (!key.startsWith('devices.')) return;
  try {
    const parsed = parseConfigKey(key);
    if (parsed.scope !== 'device' || !devicePropertyToConfigName(parsed.property)) return;
    assertValidDeviceName(parsed.device);
    return parsed;
  } catch {
    return;
  }
}

export function createsDeviceDoc(key: string, target: string | null | undefined, raw?: string): boolean {
  if (raw === undefined || target === null) return false;
  const local = writableKeys.includes(key) && configKeySpec(key).scope === 'device';
  const device = target ?? deviceKey(key)?.device ?? (local ? machineId() : undefined);
  return device !== undefined && !deviceDocExists(device);
}

export function writeSetting(key: string, raw?: string, cwd?: string, shown = key) {
  const device = deviceKey(key);
  if (device) return writeDeviceProperty(key, device, raw);
  const parsed = defaultKey(key);
  if (parsed) return writeDefault(parsed, raw, cwd);
  if (!canWriteSetting(key, raw === undefined)) throw new Error('Unsupported config key');
  if (raw === undefined) {
    const had = getConfigValue(key).value !== undefined;
    unsetConfigValue(key);
    return { status: had ? 'unset' as const : 'absent' as const };
  }
  const value = parseSetting(key, raw, shown);
  setConfigValue(key, value);
  return { status: 'set' as const, value };
}
