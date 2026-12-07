import { execFileSync } from 'child_process';
import type { HarnessAdapter } from '../adapter.js';
import { emptyCatalog, locateNodeBinOrPath, type ExtractedCatalog, type ModelInfo } from '../models.js';

export const openclawAdapter: HarnessAdapter = {
  id: 'openclaw',

  models: {
    catalog: {
      locate: ({ versionDir }) => locateNodeBinOrPath(versionDir, 'openclaw', true),
      extract: (src) => extractOpenClawCatalog(src.path),
    },
  },
};

function extractOpenClawCatalog(binaryPath: string): ExtractedCatalog {
  let stdout: string;
  try {
    stdout = execFileSync(binaryPath, ['models', 'list', '--all', '--json'], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 20_000,
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch {
    return emptyCatalog();
  }

  const firstBrace = stdout.indexOf('{');
  if (firstBrace === -1) return emptyCatalog();
  let parsed: any;
  try {
    parsed = JSON.parse(stdout.slice(firstBrace));
  } catch {
    return emptyCatalog();
  }

  const rawModels = Array.isArray(parsed?.models) ? parsed.models : [];
  const models: ModelInfo[] = rawModels
    .filter((m: any) => typeof m?.key === 'string')
    .map((m: any) => ({
      id: m.key,
      displayName: typeof m.name === 'string' ? m.name : undefined,
      isDefault: m.available === true && m.tags?.includes?.('default'),
    }));

  return { models, aliases: {} };
}
