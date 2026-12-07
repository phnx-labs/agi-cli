import * as path from 'path';
import { getHistoryDir } from '../../state.js';
import { codexHomeShimBash, codexShortKey, resolveCodexHome } from '../../codex-home.js';
import { codexEditWritableRoots, codexPolicyArgs } from '../../codex-policy.js';
import type { HarnessAdapter } from '../adapter.js';
import { stripForeignConfigDir } from '../adapter.js';
import * as fs from 'fs';
import { capEffortAtHigh, extractStrings, type ExtractedCatalog, type ModelInfo, type ModelSource, type ReasoningLevel } from '../models.js';

function shimShellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export const codexAdapter: HarnessAdapter = {
  id: 'codex',

  applyExecConfigEnv(result, ctx) {
    if (ctx.version && ctx.versionHome) {
      const originHome = path.join(ctx.versionHome, '.codex');
      const historyDir = getHistoryDir();
      const agentsUserDir = path.dirname(historyDir);
      result.CODEX_HOME = resolveCodexHome(originHome, agentsUserDir, codexShortKey(originHome, ctx.version, historyDir));
    }
    stripForeignConfigDir(result, ['CODEX_HOME']);
  },

  shimConfigEnvBash(ctx) {
    return codexHomeShimBash(
      `$VERSION_DIR/home/${ctx.configDirName}`,
      `$AGENTS_USER_DIR/.codex-homes/$VERSION`,
    );
  },

  shimLaunchArgs() {
    return ` ${[
      '-c',
      'check_for_update_on_startup=false',
      ...codexPolicyArgs('edit'),
    ].map(shimShellQuote).join(' ')}`;
  },

  shimExecTail(launchArgs) {
    return `_repo_agents=""
case "$PWD" in
  */.agents/worktrees/*) _repo_agents="\${PWD%%/.agents/worktrees/*}/.agents" ;;
  *)
    _d="$PWD"
    # Stop before $HOME so a dotfiles repo at $HOME is not treated as the project
    # root (mirrors repoRootForCwd's home exclusion in project-key.ts).
    while [ -n "$_d" ] && [ "$_d" != "/" ] && [ "$_d" != "$HOME" ]; do
      if [ -e "$_d/.git" ]; then _repo_agents="$_d/.agents"; break; fi
      _d=$(dirname "$_d")
    done
    ;;
esac
if [ -n "$_repo_agents" ] && [ -d "$_repo_agents" ]; then
  exec "$BINARY"${launchArgs} --add-dir "$_repo_agents" "$@"
fi
exec "$BINARY"${launchArgs} "$@"`;
  },

  execModeArgs(ctx) {
    const writableRoots = [
      ...codexEditWritableRoots(ctx.cwd),
      ...ctx.addDirs,
    ];
    return codexPolicyArgs(ctx.resolvedMode, writableRoots);
  },


  models: {
    catalog: {
      locate: ({ versionDir }) => locateCodexBinary(versionDir),
      extract: (src) => extractCodexCatalog(extractStrings(src.path)),
    },
    reasoningFlags: (level) => (level === 'auto' ? [] : ['-c', `model_reasoning_effort=${capEffortAtHigh(level)}`]),
  },
};

const CODEX_TARGET_TRIPLES = ['aarch64-apple-darwin', 'x86_64-apple-darwin', 'x86_64-unknown-linux-musl', 'aarch64-unknown-linux-musl', 'x86_64-pc-windows-msvc', 'aarch64-pc-windows-msvc'];

function currentTargetTriple(): string | null {
  switch (`${process.platform}-${process.arch}`) {
    case 'darwin-arm64': return 'aarch64-apple-darwin';
    case 'darwin-x64': return 'x86_64-apple-darwin';
    case 'linux-x64': return 'x86_64-unknown-linux-musl';
    case 'linux-arm64': return 'aarch64-unknown-linux-musl';
    case 'win32-x64': return 'x86_64-pc-windows-msvc';
    case 'win32-arm64': return 'aarch64-pc-windows-msvc';
    default: return null;
  }
}

function locateCodexBinary(versionDir: string): ModelSource | null {
  const triple = currentTargetTriple();
  const orderedTriples = triple ? [triple, ...CODEX_TARGET_TRIPLES.filter((t) => t !== triple)] : CODEX_TARGET_TRIPLES;

  const platformPkgFor = (t: string) => `codex-${t.includes('apple') ? 'darwin' : t.includes('linux') ? 'linux' : 'win32'}-${t.includes('aarch64') ? 'arm64' : 'x64'}`;

  for (const t of orderedTriples) {
    const candidates = [
      path.join(versionDir, 'node_modules', '@openai', platformPkgFor(t), 'vendor', t, 'bin', 'codex'),
      path.join(versionDir, 'node_modules', '@openai', platformPkgFor(t), 'vendor', t, 'codex', 'codex'),
      path.join(versionDir, 'node_modules', '@openai', 'codex', 'vendor', t, 'bin', 'codex'),
      path.join(versionDir, 'node_modules', '@openai', 'codex', 'vendor', t, 'codex', 'codex'),
    ];
    for (const p of candidates) {
      if (fs.existsSync(p)) return { path: p, kind: 'binary' };
    }
  }
  return null;
}

function extractCodexCatalog(text: string): ExtractedCatalog {
  const models: ModelInfo[] = [];
  const seen = new Set<string>();

  const slugRe = /"slug":\s*"([^"]+)"/g;
  let m: RegExpExecArray | null;
  while ((m = slugRe.exec(text)) !== null) {
    const slug = m[1];
    if (seen.has(slug)) continue;
    seen.add(slug);

    const window = text.slice(Math.max(0, m.index - 200), m.index + 1500);

    const displayMatch = window.match(/"display_name":\s*"([^"]+)"/);
    const descMatch = window.match(/"description":\s*"([^"]+)"/);
    const defaultLevelMatch = window.match(/"default_reasoning_level":\s*"([^"]+)"/);

    const reasoningLevels: ReasoningLevel[] = [];
    const levelsBlock = window.match(/"supported_reasoning_levels":\s*\[([\s\S]*?)\]/);
    if (levelsBlock) {
      const levelRe = /\{\s*"effort":\s*"([^"]+)"(?:,\s*"description":\s*"([^"]+)")?\s*\}/g;
      let lm: RegExpExecArray | null;
      while ((lm = levelRe.exec(levelsBlock[1])) !== null) {
        reasoningLevels.push({ effort: lm[1], description: lm[2] });
      }
    }

    models.push({
      id: slug,
      displayName: displayMatch?.[1],
      description: descMatch?.[1],
      defaultReasoningLevel: defaultLevelMatch?.[1],
      reasoningLevels: reasoningLevels.length > 0 ? reasoningLevels : undefined,
    });
  }

  return { models, aliases: {} };
}
