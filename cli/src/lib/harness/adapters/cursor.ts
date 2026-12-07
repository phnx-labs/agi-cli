import type { HarnessAdapter } from '../adapter.js';
import { stripForeignConfigDir } from '../adapter.js';
import { execFileSync } from 'child_process';
import { emptyCatalog, locateOnPath, stripAnsi, type ExtractedCatalog, type ModelInfo } from '../models.js';

export const cursorAdapter: HarnessAdapter = {
  id: 'cursor',

  applyExecConfigEnv(result, ctx) {
    if (ctx.versionHome) {
      result.AGENTS_REAL_HOME ||= result.HOME;
      result.HOME = ctx.versionHome;
      result.AGENT_CLI_CREDENTIAL_STORE = 'file';
    }
    stripForeignConfigDir(result);
  },

  execPreModeArgs(ctx) {
    return ctx.resolvedMode !== 'skip' && !ctx.interactive ? ['--trust'] : undefined;
  },

  execModeArgs(ctx) {
    return ctx.resolvedMode === 'plan' && !ctx.interactive ? ['--mode', 'ask'] : undefined;
  },


  models: {
    catalog: {
      locate: () => locateOnPath('cursor-agent'),
      extract: (src) => extractCursorCatalog(src.path),
    },
  },
};

function extractCursorCatalog(binaryPath: string): ExtractedCatalog {
  let stdout: string;
  try {
    stdout = execFileSync(binaryPath, ['--list-models'], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 15_000,
      maxBuffer: 8 * 1024 * 1024,
    });
  } catch {
    return emptyCatalog();
  }

  const plain = stripAnsi(stdout);
  const models: ModelInfo[] = [];
  const seen = new Set<string>();

  for (const raw of plain.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const m = line.match(/^([A-Za-z0-9][A-Za-z0-9.\-_]*)\s+-\s+(.+)$/);
    if (!m) continue;
    const id = m[1];
    if (seen.has(id)) continue;
    seen.add(id);
    const rest = m[2];
    const flagMatch = rest.match(/\s+\(([^)]+)\)\s*$/);
    const flags = flagMatch ? flagMatch[1].split(',').map((s) => s.trim().toLowerCase()) : [];
    const displayName = (flagMatch ? rest.slice(0, flagMatch.index) : rest).trim();
    models.push({
      id,
      displayName,
      isDefault: flags.includes('default'),
    });
  }

  return { models, aliases: {} };
}
