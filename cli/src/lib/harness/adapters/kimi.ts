import * as path from 'path';
import type { HarnessAdapter } from '../adapter.js';
import { stripForeignConfigDir, slotAwareConfigEnvBash } from '../adapter.js';
import { execFileSync } from 'child_process';
import { emptyCatalog, locateNodeBinOrPath, type ExtractedCatalog, type ModelInfo } from '../models.js';

export const kimiAdapter: HarnessAdapter = {
  id: 'kimi',

  applyExecConfigEnv(result, ctx) {
    if (ctx.versionHome) {
      result.KIMI_CODE_HOME = path.join(ctx.versionHome, '.kimi-code');
    }
    stripForeignConfigDir(result, ['KIMI_CODE_HOME']);
  },

  shimConfigEnvBash(ctx) {
    return `
# Kimi Code CLI honors KIMI_CODE_HOME to relocate ~/.kimi-code (config.toml,
# mcp.json, sessions, skills, hooks). Point it at the versioned home.
# An account-slot launch has already chosen the home (AGENTS_EXEC_HOME); the pin
# yields to it — see slotAwareConfigEnvBash.
${slotAwareConfigEnvBash([{ env: 'KIMI_CODE_HOME', rel: ctx.configDirName }], '$VERSION_DIR/home')}
`;
  },

  execModeArgs(ctx) {
    if (ctx.interactive) return undefined;
    if (ctx.resolvedMode === 'plan') {
      throw new Error(
        `Internal error: kimi reached headless command build with resolved mode 'plan'; ` +
          `resolveHeadlessMode should have downgraded it to auto (capabilities.headlessPlan is false).`,
      );
    }
    return [];
  },


  models: {
    catalog: {
      locate: ({ versionDir }) => locateNodeBinOrPath(versionDir, 'kimi', true),
      extract: (src) => extractKimiCatalog(src.path),
    },
  },
};

function extractKimiCatalog(binaryPath: string): ExtractedCatalog {
  let jsonOut: string;
  try {
    jsonOut = execFileSync(binaryPath, ['provider', 'list', '--json'], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 15_000,
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch {
    return emptyCatalog();
  }

  const firstBrace = jsonOut.indexOf('{');
  if (firstBrace === -1) return emptyCatalog();
  let parsed: any;
  try {
    parsed = JSON.parse(jsonOut.slice(firstBrace));
  } catch {
    return emptyCatalog();
  }

  let defaultId: string | null = null;
  try {
    const plain = execFileSync(binaryPath, ['provider', 'list'], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 10_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const m = plain.match(/Default model:\s*(\S+)/);
    if (m) defaultId = m[1];
  } catch {
  }

  const modelsObj = parsed?.models && typeof parsed.models === 'object' ? parsed.models : {};
  const models: ModelInfo[] = [];
  for (const id of Object.keys(modelsObj)) {
    const info = modelsObj[id] ?? {};
    models.push({
      id,
      displayName: typeof info.displayName === 'string' ? info.displayName : undefined,
      isDefault: defaultId != null && id === defaultId,
    });
  }

  return { models, aliases: {} };
}
