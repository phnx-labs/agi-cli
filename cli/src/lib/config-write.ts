import { ALL_AGENT_IDS } from './agents.js';
import { MENUBAR_CONFIG_KEYS } from './config-keys.js';
import { configKeySpec, getConfigValue, setConfigValue, unsetConfigValue } from './device-config.js';

const originalKeys = ['lead.model', 'summarizer.model', 'summarizer.enabled', 'auto.pool'];

export const writableKeys = [
  ...originalKeys, 'interactive.host', 'browser.device', 'lead.voice.bundle', 'summarizer.baseUrl', 'updates.auto',
  ...ALL_AGENT_IDS.map(id => `updates.${id}.auto`),
  ...MENUBAR_CONFIG_KEYS.filter(key => key !== 'menubar.enabled'),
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

export function writeSetting(key: string, raw?: string) {
  if (!canWriteSetting(key, raw === undefined)) throw new Error('Unsupported config key');
  if (raw === undefined) {
    const had = getConfigValue(key).value !== undefined;
    unsetConfigValue(key);
    return { status: had ? 'unset' as const : 'absent' as const };
  }
  const value = parseSetting(key, raw);
  setConfigValue(key, value);
  return { status: 'set' as const, value };
}
