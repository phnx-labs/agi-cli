import * as path from 'path';
import type { AgentId } from '../../types.js';
import type { HarnessAdapter } from '../adapter.js';
import { slotAwareConfigEnvBash, stripForeignConfigDir } from '../adapter.js';
import { isHeadedDeviceRole, type ConfiguredDeviceRole } from '../../device-config.js';
import * as fs from 'fs';
import { spawnSync } from 'child_process';
import { extractStrings, type ExtractedCatalog, type ModelInfo, type ModelPerCloud } from '../models.js';

export const claudeAdapter: HarnessAdapter = {
  id: 'claude',

  applyExecConfigEnv(result, ctx) {
    const { versionHome } = ctx;
    const setupToken = versionHome ? ctx.resolveClaudeSetupToken(versionHome) : null;
    if (versionHome) {
      result.CLAUDE_CONFIG_DIR = path.join(versionHome, '.claude');
      if (result.DISABLE_AUTOUPDATER === undefined) {
        result.DISABLE_AUTOUPDATER = '1';
      }
    }
    const headedDevice = isHeadedDeviceRole(ctx.deviceRole);
    if (headedDevice) {
      if (setupToken && result.CLAUDE_CODE_OAUTH_TOKEN === setupToken) {
        delete result.CLAUDE_CODE_OAUTH_TOKEN;
      }
    } else {
      if (setupToken) {
        result.CLAUDE_CODE_OAUTH_TOKEN = setupToken;
      } else {
        delete result.CLAUDE_CODE_OAUTH_TOKEN;
      }
    }
    stripForeignConfigDir(result, ['CLAUDE_CONFIG_DIR']);
  },

  shimConfigEnvBash(ctx) {
    return `
# Claude stores OAuth credentials in the macOS keychain. Scope them to the
# selected version's config directory so switching versions also switches the
# live Claude account. An account-slot launch (PHNX-3940 T5) has already chosen
# the config dir (AGENTS_EXEC_HOME) and the pin yields to it — see
# slotAwareConfigEnvBash.
${slotAwareConfigEnvBash([{ env: 'CLAUDE_CONFIG_DIR', rel: ctx.configDirName }], '$VERSION_DIR/home')}
# Managed installs are pinned in a per-version dir; Claude Code's background
# auto-updater would rewrite the pinned binary in place. Disable it so a pin
# stays a pin. An explicit user value always wins.
export DISABLE_AUTOUPDATER="\${DISABLE_AUTOUPDATER:-1}"
# On Linux sandboxes (no keychain), fall back to a per-version token file.
# The env var always wins if already set; no-op on macOS.
if [ "\$(uname -s)" = "Linux" ] && [ -z "\${CLAUDE_CODE_OAUTH_TOKEN:-}" ] && [ -f "\$CLAUDE_CONFIG_DIR/.oauth_token" ]; then
  CLAUDE_CODE_OAUTH_TOKEN=\$(cat "\$CLAUDE_CONFIG_DIR/.oauth_token")
  export CLAUDE_CODE_OAUTH_TOKEN
fi
`;
  },

  models: {
    catalog: {
      locate: ({ versionDir }) => {
        const pkg = path.join(versionDir, 'node_modules', '@anthropic-ai', 'claude-code');
        const bundle = path.join(pkg, 'cli.js');
        if (fs.existsSync(bundle)) return { path: bundle, kind: 'bundle' };
        const bin = path.join(pkg, 'bin', 'claude.exe');
        if (fs.existsSync(bin)) return { path: bin, kind: 'binary' };
        return null;
      },
      extract: (src) => extractClaudeCatalog(extractStrings(src.path)),
    },
    reasoningFlags: (level) => ['--effort', level],
  },
};

let loginKeychainLocked: boolean | undefined;

const KEYCHAIN_FREE_CREDENTIAL_ENV = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX'] as const;

export function claudeEnvCredential(env: Record<string, string | undefined>): boolean {
  return KEYCHAIN_FREE_CREDENTIAL_ENV.some((key) => Boolean(env[key]) && env[key] !== '0' && env[key] !== 'false');
}

export function claudeCredentialBypassesKeychain(env: Record<string, string | undefined>): boolean {
  if (claudeEnvCredential(env)) return true;
  if (!env.CLAUDE_CONFIG_DIR) return false;
  try {
    const settings = JSON.parse(fs.readFileSync(path.join(env.CLAUDE_CONFIG_DIR, 'settings.json'), 'utf-8')) as { apiKeyHelper?: unknown };
    return typeof settings.apiKeyHelper === 'string' && settings.apiKeyHelper.trim().length > 0;
  } catch {
    return false;
  }
}

export function claudeLoginKeychainLocked(): boolean {
  if (process.platform !== 'darwin') return false;
  loginKeychainLocked ??= spawnSync('/usr/bin/security', ['show-keychain-info'], { stdio: 'ignore', timeout: 5_000 }).status !== 0;
  return loginKeychainLocked;
}

/**
 * Refuses, before spawn, a Claude run that has no credential it can reach. A worker
 * authenticates only from its synced setup-token (invariant 7): with none, a headless
 * run 401s but an interactive TUI drops to Claude's login screen, whose login the
 * worker never keeps (the PHNX-3502 re-login loop). A headed Mac authenticates only
 * from its native login in the login keychain, which a process descended from an SSH
 * login cannot open: Claude then reads the blank `.credentials.json` beside it and
 * reports "OAuth session expired" for a login that works at the desk. Neither case
 * is fixed by logging in again here, so the message names the real fixes.
 */
export function claudeLoginTrapPreflight(args: {
  agent: AgentId;
  interactive: boolean;
  deviceRole?: ConfiguredDeviceRole;
  hasWorkerCredential: boolean;
  loginKeychainLocked?: boolean;
  machine?: string;
}): string | null {
  if (args.agent !== 'claude' || args.hasWorkerCredential) return null;
  if (isHeadedDeviceRole(args.deviceRole)) {
    if (!args.loginKeychainLocked) return null;
    const where = args.machine ? `'${args.machine}'` : 'this Mac';
    return [
      `Claude cannot open the login keychain on ${where} from this session (an SSH login keeps it locked).`,
      `Do one of these:`,
      `  • Run from the Mac's own desktop session (a Terminal there, or a Lead started from it)`,
      `  • Or unlock the keychain in this shell first:   security unlock-keychain`,
      `  • Or run on a \`--auth setup-token\` provider account:   agents run claude#<that account> …   (agents accounts list shows them)`,
      `This account's native login signs in from the desktop session of ${args.machine ?? 'this Mac'}, not from this SSH session.`,
    ].join('\n');
  }
  if (!args.interactive || args.deviceRole !== 'worker') return null;

  const where = args.machine ? `worker '${args.machine}'` : 'this worker';
  return [
    `No Claude worker credential is available on ${where} for the account this run selected.`,
    `A worker authenticates from a synced setup-token, never an interactive login — so`,
    `Claude Code's "Select login method" screen here would not persist (it is the source`,
    `of the repeated re-login). Do one of these instead:`,
    ``,
    `  • Pin a live account for this run:   agents run claude#<name> …   (e.g. claude#work)`,
    `  • Or set the fleet-wide default:     agents accounts default claude <name>`,
    `  • If that account has no token yet, mint it on a HEADED box (e.g. your laptop):`,
    `        agents accounts login claude#<name>`,
    ``,
    `See which accounts are LIVE (signed in, with headroom) with:  agents accounts list`,
  ].join('\n');
}

export function dropBareLegacyIds(ids: string[]): string[] {
  // Drop only a dash-boundary prefix with a longer sibling; unrelated IDs remain valid.
  return ids.filter(
    (id) => !ids.some((other) => other !== id && other.startsWith(`${id}-`)),
  );
}

export function scanClaudeCatalogIds(text: string): string[] {
  const idRe =
    /(?<![A-Za-z0-9_])(?=(claude-(?:opus|sonnet|haiku|fable|mythos)-\d+(?:-\d+)*(?:-(?:fast|v\d+))?))\1(?![A-Za-z0-9])(?!\.\d)/g;
  const scanned = new Set<string>();
  let sm: RegExpExecArray | null;
  while ((sm = idRe.exec(text)) !== null) {
    scanned.add(sm[0]);
    if (sm.index === idRe.lastIndex) idRe.lastIndex++;
  }
  return dropBareLegacyIds([...scanned]);
}

function extractClaudeCatalog(text: string): ExtractedCatalog {
  const aliases: Record<string, string> = {};

  const aliasMapMatch = text.match(/\{opus:"(claude-[^"]+)",sonnet:"(claude-[^"]+)",haiku:"(claude-[^"]+)"\}/);
  if (aliasMapMatch) {
    aliases.opus = aliasMapMatch[1];
    aliases.sonnet = aliasMapMatch[2];
    aliases.haiku = aliasMapMatch[3];
  }

  const constMatch = text.match(/\{OPUS_ID:"([^"]+)",OPUS_NAME:"([^"]+)",SONNET_ID:"([^"]+)",SONNET_NAME:"([^"]+)",HAIKU_ID:"([^"]+)",HAIKU_NAME:"([^"]+)"/);
  const displayNames: Record<string, string> = {};
  if (constMatch) {
    displayNames[constMatch[1]] = constMatch[2];
    displayNames[constMatch[3]] = constMatch[4];
    displayNames[constMatch[5]] = constMatch[6];
  }

  const perCloud: Record<string, ModelPerCloud> = {};
  const perCloudRe = /\{firstParty:"(claude-[^"]+)",bedrock:"([^"]+)"(?:,vertex:"([^"]+)")?(?:,foundry:"([^"]+)")?(?:,anthropicAws:"([^"]+)")?(?:,mantle:(?:null|"([^"]*)"))?/g;
  let m: RegExpExecArray | null;
  while ((m = perCloudRe.exec(text)) !== null) {
    const id = m[1];
    if (perCloud[id]) continue;
    perCloud[id] = {
      firstParty: id,
      bedrock: m[2],
      vertex: m[3],
      foundry: m[4],
      anthropicAws: m[5],
      mantle: m[6] ?? null,
    };
  }

  const aliasReverse: Record<string, string> = {};
  for (const [a, id] of Object.entries(aliases)) aliasReverse[id] = a;
  const defaults = new Set(Object.values(aliases));

  const build = (ids: Iterable<string>): ModelInfo[] =>
    Array.from(new Set(ids))
      .filter((id) => /^claude-(opus|sonnet|haiku|fable|mythos)-/.test(id))
      .sort()
      .map((id) => ({
        id,
        displayName: displayNames[id],
        alias: aliasReverse[id],
        isDefault: defaults.has(id),
        perCloud: perCloud[id],
      }));

  let models = build([
    ...Object.values(aliases),
    ...Object.keys(displayNames),
    ...Object.keys(perCloud),
  ]);

  if (models.length < 2) {
    const filtered = scanClaudeCatalogIds(text);
    if (filtered.length >= 2) models = build(filtered);
  }

  return { models, aliases };
}
