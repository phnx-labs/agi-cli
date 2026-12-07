import * as fs from 'fs';
import * as path from 'path';
import type { ModelPricing } from '../pricing/index.js';

export interface ModelPerCloud {
  firstParty: string;
  bedrock?: string;
  vertex?: string;
  foundry?: string;
  anthropicAws?: string;
  mantle?: string | null;
}

export interface ReasoningLevel {
  effort: string;
  description?: string;
}

export interface ModelInfo {
  id: string;
  displayName?: string;
  description?: string;
  alias?: string;
  isDefault?: boolean;
  perCloud?: ModelPerCloud;
  reasoningLevels?: ReasoningLevel[];
  defaultReasoningLevel?: string;
  pricing?: ModelPricing;
}

export type ModelSourceKind = 'bundle' | 'binary' | 'cli';

export interface ModelSource {
  path: string;
  kind: ModelSourceKind;
}

export interface ExtractedCatalog {
  models: ModelInfo[];
  aliases: Record<string, string>;
}

export interface ModelSourceCtx {
  version: string;
  versionDir: string;
}

export interface NativeModelConfig {
  paths: (home: string) => string[];
  jsonc: boolean;
}

export interface HarnessModelCatalogSource {
  locate(ctx: ModelSourceCtx): ModelSource | null;
  extract(src: ModelSource): ExtractedCatalog;
}

export interface HarnessModelHooks {
  catalog?: HarnessModelCatalogSource;
  nativeConfig?: NativeModelConfig;
  readSelectedModel?(versionHome: string): string | null;
  reasoningFlags?(level: string): string[];
}

export function emptyCatalog(): ExtractedCatalog {
  return { models: [], aliases: {} };
}

export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
}

export function capEffortAtHigh(level: string): string {
  return level === 'xhigh' || level === 'max' ? 'high' : level;
}

export function findOnPath(command: string): string | null {
  const pathEnv = process.env.PATH || '';
  const exts = process.platform === 'win32' ? (process.env.PATHEXT || '').split(';') : [''];
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const full = path.join(dir, command + ext);
      try {
        if (fs.statSync(full).isFile()) return full;
      } catch {
      }
    }
  }
  return null;
}

export function locateNodeBinOrPath(versionDir: string, command: string, onPath: boolean): ModelSource | null {
  const cli = path.join(versionDir, 'node_modules', '.bin', command);
  if (fs.existsSync(cli)) return { path: cli, kind: 'cli' };
  if (!onPath) return null;
  const pathBin = findOnPath(command);
  return pathBin ? { path: pathBin, kind: 'cli' } : null;
}

export function locateOnPath(command: string): ModelSource | null {
  const pathBin = findOnPath(command);
  return pathBin ? { path: pathBin, kind: 'cli' } : null;
}

export function extractStrings(filePath: string, minLen = 6): string {
  const buf = fs.readFileSync(filePath);
  const out: string[] = [];
  let run: number[] = [];
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    if ((b >= 0x20 && b <= 0x7e) || b === 0x09 || b === 0x0a) {
      run.push(b);
    } else {
      if (run.length >= minLen) out.push(Buffer.from(run).toString('utf8'));
      run = [];
    }
  }
  if (run.length >= minLen) out.push(Buffer.from(run).toString('utf8'));
  return out.join('\n');
}
