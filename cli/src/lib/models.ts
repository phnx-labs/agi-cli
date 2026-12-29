import * as fs from 'fs';
import * as path from 'path';
import type { AgentId } from './types.js';
import chalk from 'chalk';
import { getVersionDir, getVersionHomePath } from './installations/versions.js';
import { getModelsCachePath } from './state.js';
import { atomicWriteFileSync, withFileLock } from './fs-atomic.js';
import { agentConfigDirName } from './agents.js';
import { stripJsonComments } from './permissions-registry.js';
import { resolveRunDefaults } from './run-defaults.js';
import { getModelPricing } from './pricing/index.js';
import { levenshtein } from './fuzzy.js';
import { resolveHarnessAdapter } from './harness/index.js';
import type { HarnessModelCatalogSource, ModelInfo, ModelSource, ModelSourceKind } from './harness/models.js';

export type { ModelPerCloud, ReasoningLevel, ModelInfo, ModelSourceKind, ModelSource } from './harness/models.js';

export interface ModelCatalog {
  agent: AgentId;
  version: string;
  source: ModelSourceKind;
  sourcePath: string;
  models: ModelInfo[];
  aliases: Record<string, string>;
}

const CACHE_PATH = getModelsCachePath();

const CACHE_SCHEMA_VERSION = 5;

const EMPTY_CATALOG_RETRY_MS = 24 * 60 * 60 * 1000;

interface CacheEntry {
  sourcePath: string;
  mtime: number;
  catalog: ModelCatalog;
  attemptedAt?: number;
}

interface CacheFile {
  schema: number;
  entries: Record<string, CacheEntry>;
}

let memoryCache: CacheFile | null = null;

function cacheKey(agent: AgentId, version: string): string {
  return `${agent}@${version}`;
}

function readCacheFile(): CacheFile {
  try {
    const raw = JSON.parse(fs.readFileSync(CACHE_PATH, 'utf-8'));
    if (raw && raw.schema === CACHE_SCHEMA_VERSION && raw.entries) return raw as CacheFile;
  } catch {
  }
  return { schema: CACHE_SCHEMA_VERSION, entries: {} };
}

function loadCache(): CacheFile {
  memoryCache ??= readCacheFile();
  return memoryCache;
}

function saveCacheEntry(key: string, entry: CacheEntry): void {
  loadCache().entries[key] = entry;
  try {
    fs.mkdirSync(path.dirname(CACHE_PATH), { recursive: true });
    withFileLock(CACHE_PATH, () => {
      const onDisk = readCacheFile();
      onDisk.entries[key] = entry;
      atomicWriteFileSync(CACHE_PATH, JSON.stringify(onDisk));
      memoryCache = { ...onDisk, entries: { ...memoryCache?.entries, ...onDisk.entries } };
    }, { realpath: false, acquireTimeoutMs: 2000 });
  } catch {
  }
}

function locateWith(catalogSource: HarnessModelCatalogSource | undefined, agent: AgentId, version: string): ModelSource | null {
  return catalogSource ? catalogSource.locate({ version, versionDir: getVersionDir(agent, version) }) : null;
}

export function locateModelSource(agent: AgentId, version: string): ModelSource | null {
  return locateWith(resolveHarnessAdapter(agent).models?.catalog, agent, version);
}

export function getModelCatalog(agent: AgentId, version: string): ModelCatalog | null {
  const catalogSource = resolveHarnessAdapter(agent).models?.catalog;
  const src = locateWith(catalogSource, agent, version);
  if (!catalogSource || !src) return null;

  let mtime = 0;
  try {
    mtime = fs.statSync(src.path).mtimeMs;
  } catch {
    return null;
  }

  const cache = loadCache();
  const key = cacheKey(agent, version);
  const cached = cache.entries[key];
  if (cached && cached.sourcePath === src.path && cached.mtime === mtime) {
    const isFresh =
      cached.catalog.models.length > 0 ||
      Date.now() - (cached.attemptedAt ?? 0) < EMPTY_CATALOG_RETRY_MS;
    if (isFresh) return cached.catalog;
  }

  const { models, aliases } = catalogSource.extract(src);

  for (const m of models) {
    const p = getModelPricing(m.id);
    if (p) m.pricing = p;
  }

  const catalog: ModelCatalog = {
    agent,
    version,
    source: src.kind,
    sourcePath: src.path,
    models,
    aliases,
  };

  saveCacheEntry(key, { sourcePath: src.path, mtime, catalog, attemptedAt: Date.now() });
  return catalog;
}

export interface ResolvedModel {
  forwarded: string;
  canonical?: string;
  warning?: string;
}

export function resolveModel(agent: AgentId, version: string, requested: string): ResolvedModel {
  const catalog = getModelCatalog(agent, version);
  if (!catalog) {
    return { forwarded: requested };
  }

  const aliasTarget = catalog.aliases[requested];
  if (aliasTarget) {
    return { forwarded: requested, canonical: aliasTarget };
  }

  const knownIds = new Set(catalog.models.map((m) => m.id));
  if (knownIds.has(requested)) {
    return { forwarded: requested, canonical: requested };
  }

  const stripped = requested.replace(/\[[^\]]+\]$/, '');
  if (knownIds.has(stripped)) {
    return { forwarded: requested, canonical: requested };
  }

  // Catalogs are advisory: new provider model IDs must pass through unchanged.
  const suggestions = pickSuggestions(requested, catalog);
  const hint = suggestions.length > 0 ? ` (closest: ${suggestions.join(', ')})` : '';
  return {
    forwarded: requested,
    warning: `model "${requested}" not in known catalog for ${agent}@${version}; forwarding as-is${hint}`,
  };
}

export function resolveEffectiveModel(
  agent: AgentId,
  version: string,
  requested?: string,
): string | null {
  if (requested && requested.trim() !== '') {
    const resolved = resolveModel(agent, version, requested);
    return resolved.canonical ?? resolved.forwarded;
  }
  const catalog = getModelCatalog(agent, version);
  if (!catalog) return null;
  const def = catalog.models.find((m) => m.isDefault);
  return def?.id ?? null;
}

export type ConfiguredModelSource = 'run-default' | 'config' | 'cli-default';

export interface ConfiguredModel {
  model: string;
  source: ConfiguredModelSource;
}

export function resolveConfiguredModel(agent: AgentId, version: string, home?: string): ConfiguredModel | null {
  // Precedence is explicit run default, native config, native selection, then catalog default.
  const runModel = resolveRunDefaults(agent, version).model;
  if (runModel && runModel.trim() !== '') return { model: runModel, source: 'run-default' };

  const nativeModel = readNativeConfigModel(agent, version, home);
  if (nativeModel) return { model: nativeModel, source: 'config' };

  const selected = readNativeSelectedModel(agent, version);
  if (selected) return { model: selected, source: 'cli-default' };

  const catalog = getModelCatalog(agent, version);
  if (catalog) {
    const flagged = catalog.models.find((m) => m.isDefault);
    return { model: flagged?.id ?? 'default', source: 'cli-default' };
  }

  return null;
}

function readNativeConfigModel(agent: AgentId, version: string, home?: string): string | null {
  const resolvedHome = home ?? getVersionHomePath(agent, version);
  const native = resolveHarnessAdapter(agent).models?.nativeConfig;
  const candidates = native?.paths(resolvedHome)
    ?? [path.join(resolvedHome, agentConfigDirName(agent), 'settings.json')];
  for (const configPath of candidates) {
    try {
      const raw = fs.readFileSync(configPath, 'utf8');
      const parsed = JSON.parse(native?.jsonc ? stripJsonComments(raw) : raw) as { model?: unknown };
      if (typeof parsed.model === 'string' && parsed.model.trim() !== '') return parsed.model;
    } catch {
    }
  }
  return null;
}

function readNativeSelectedModel(agent: AgentId, version: string): string | null {
  const read = resolveHarnessAdapter(agent).models?.readSelectedModel;
  return read ? read(getVersionHomePath(agent, version)) : null;
}

export function formatAgentIdentity(...parts: Array<string | null | undefined>): string {
  return parts.filter((p): p is string => !!p && p.length > 0).join(` ${chalk.gray('·')} `);
}

function pickSuggestions(requested: string, catalog: ModelCatalog): string[] {
  const all = [...catalog.models.map((m) => m.id), ...Object.keys(catalog.aliases)];
  return all
    .map((id) => ({ id, score: similarity(requested, id) }))
    .filter((s) => s.score > 0.5)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map((s) => s.id);
}

function similarity(a: string, b: string): number {
  const longer = a.length >= b.length ? a : b;
  const shorter = a.length >= b.length ? b : a;
  if (longer.length === 0) return 1;
  const distance = levenshtein(longer, shorter);
  return (longer.length - distance) / longer.length;
}

export function buildReasoningFlags(agent: AgentId, level: string): string[] {
  return resolveHarnessAdapter(agent).models?.reasoningFlags?.(level.toLowerCase()) ?? [];
}
