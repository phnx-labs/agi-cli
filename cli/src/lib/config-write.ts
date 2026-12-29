import { getConfigValue, setConfigValue, unsetConfigValue } from './device-config.js';

export const writableKeys = ['lead.model', 'summarizer.model', 'summarizer.enabled', 'auto.pool'];

export function parseBool(value: string, key: string): boolean {
  const v = value.trim().toLowerCase();
  if (v === 'on' || v === 'true') return true;
  if (v === 'off' || v === 'false') return false;
  throw new Error(`Config key '${key}' expects a boolean ('on' or 'off'), got '${value}'.`);
}

export function writeSetting(key: string, raw?: string) {
  if (!writableKeys.includes(key)) throw new Error('Unsupported config key');
  if (raw === undefined) {
    const had = getConfigValue(key).value !== undefined;
    unsetConfigValue(key);
    return { status: had ? 'unset' as const : 'absent' as const };
  }
  const value = key === 'summarizer.enabled' ? parseBool(raw, key) : raw.trim();
  setConfigValue(key, value);
  return { status: 'set' as const, value };
}
