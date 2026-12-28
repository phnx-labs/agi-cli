import type { AgentId, Meta } from './types.js';
import {
  AUTH_BUNDLE,
  claudeAccountTokenKey,
  isValidClaudeSetupToken,
  readReservedCredential,
  invalidateClaudeSetupTokenCache,
} from './claude-account-token.js';
import { listNativeAccounts, readAccountRegistry } from './account-registry.js';
import {
  bundleBackendSync,
  isSecretsClientError,
  bundleExistsSync,
  keychainRef,
  readBundleSync,
  rotateBundleSecretSync,
  secretsKeychainItem,
  writeBundleWithItemsSync,
} from './secrets-client.js';
import type { SecretsBundle } from './secrets-types.js';
import {
  assertStorableCredentialKind,
  reservedStoreName,
  type StorableCredentialKind,
} from './secrets-policy.js';
import { shellQuote } from './ssh-exec.js';
import {
  defaultTermDriver,
  type DriveOptions,
  type TermDriver,
} from './term-driver.js';
import { showUrl } from './open-url.js';

export const CLAUDE_SETUP_TOKEN_CAPTURE_RE = /sk-ant-oat01-[A-Za-z0-9_-]+/;

export interface MintFlow {
  harness: AgentId;
  provider: string;
  auth: 'setup-token' | 'api-key';
  mintArgs: string[] | null;
  apiKeyEnv?: string;
  verificationUrlRegex?: RegExp;
  tokenCapture?: RegExp;
}

export const MINT_FLOWS: Record<string, MintFlow> = {
  claude: {
    harness: 'claude',
    provider: 'anthropic',
    auth: 'setup-token',
    mintArgs: ['setup-token'],
    verificationUrlRegex: /(https:\/\/[^\s"'<>]+)/i,
    tokenCapture: CLAUDE_SETUP_TOKEN_CAPTURE_RE,
  },
  codex: { harness: 'codex', provider: 'openai', auth: 'api-key', mintArgs: null, apiKeyEnv: 'OPENAI_API_KEY' },
  grok: { harness: 'grok', provider: 'xai', auth: 'api-key', mintArgs: null, apiKeyEnv: 'XAI_API_KEY' },
  opencode: { harness: 'opencode', provider: 'opencode', auth: 'api-key', mintArgs: null, apiKeyEnv: 'OPENCODE_API_KEY' },
  cursor: { harness: 'cursor', provider: 'cursor', auth: 'api-key', mintArgs: null, apiKeyEnv: 'CURSOR_API_KEY' },
  droid: { harness: 'droid', provider: 'factory', auth: 'api-key', mintArgs: null, apiKeyEnv: 'FACTORY_API_KEY' },
};

export function stripAnsi(text: string): string {
  return text.replace(/\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g, '');
}

export function extractClaudeSetupToken(screen: string): string | null {
  // Capture exactly one clean token; terminal output must never be guessed into a credential.
  const text = stripAnsi(screen);
  const matches = text.match(new RegExp(CLAUDE_SETUP_TOKEN_CAPTURE_RE.source, 'g')) ?? [];
  const unique = [...new Set(matches.filter(isValidClaudeSetupToken))];
  if (unique.length === 0) return null;
  if (unique.length > 1) {
    throw new Error(
      `Screen contained ${unique.length} distinct setup-tokens; refusing to guess. Re-run mint and capture a single sk-ant-oat01- token.`,
    );
  }
  return unique[0]!;
}

export function extractMintUrl(screen: string, flow: MintFlow): string | undefined {
  if (!flow.verificationUrlRegex) return undefined;
  const text = stripAnsi(screen);
  const m = text.match(flow.verificationUrlRegex);
  if (!m) return undefined;
  const raw = (m[1] ?? m[0]).trim();
  return raw.replace(/[.,;:]+$/, '') || undefined;
}

export function assertValidSetupToken(token: string): string {
  const cleaned = token.trim();
  if (!isValidClaudeSetupToken(cleaned)) {
    throw new Error(
      'Not a Claude setup-token (expected a single-line sk-ant-oat01-… value). The #1767 capture stored the TTY banner as the token — that is not a token. Re-run `claude setup-token` and paste only the sk-ant-oat01- line.',
    );
  }
  return cleaned;
}

export function seedReservedAuthToken(email: string, token: string): { key: string } {
  const cleaned = assertValidSetupToken(token);
  const key = claudeAccountTokenKey(email);
  if (bundleExistsSync(AUTH_BUNDLE)) {
    const backend = bundleBackendSync(AUTH_BUNDLE);
    if (backend !== 'file') {
      throw new Error(
        `Reserved bundle '${AUTH_BUNDLE}' exists with backend '${backend}', but usage/probe only reads a FILE-backed auth bundle. Recreate it with: secrets create ${AUTH_BUNDLE} --backend file --policy never --i-understand --force`,
      );
    }
    const bundle = readBundleSync(AUTH_BUNDLE);
    if (key in bundle.vars) {
      rotateBundleSecretSync(bundle, key, { newValue: cleaned, meta: { type: 'token' } });
      invalidateClaudeSetupTokenCache();
      return { key };
    }
    const item = secretsKeychainItem(AUTH_BUNDLE, key);
    bundle.vars[key] = keychainRef(key);
    if (!bundle.meta) bundle.meta = {};
    bundle.meta[key] = { type: 'token' };
    writeBundleWithItemsSync(bundle, new Map([[item, cleaned]]));
    invalidateClaudeSetupTokenCache();
    return { key };
  }
  const item = secretsKeychainItem(AUTH_BUNDLE, key);
  const bundle: SecretsBundle = {
    name: AUTH_BUNDLE,
    backend: 'file',
    policy: 'never',
    description: 'Reserved per-account Claude setup-tokens for unattended usage/probe (never copy native OAuth).',
    vars: { [key]: keychainRef(key) },
    meta: { [key]: { type: 'token' } },
  };
  writeBundleWithItemsSync(bundle, new Map([[item, cleaned]]));
  invalidateClaudeSetupTokenCache();
  return { key };
}

export function workerCredentialEnv(harness: AgentId): string {
  if (harness === 'claude') return 'CLAUDE_CODE_OAUTH_TOKEN';
  const flow = MINT_FLOWS[harness];
  if (flow?.auth === 'api-key' && flow.apiKeyEnv) return flow.apiKeyEnv;
  throw new Error(`No portable worker credential env for '${harness}' — it logs in per box.`);
}

/**
 * The reserved-store key for one account's worker credential:
 * `<ENV>_<accountId>` — keyed by account id, never by name or email, so a
 * rename or an email change never breaks the key. Hyphens are stripped because
 * the bundle key grammar (`BUNDLE_KEY_PATTERN`) is env-var-shaped.
 */
export function workerCredentialStoreKey(harness: AgentId, accountId: string): string {
  const slug = accountId.replace(/-/g, '');
  if (!/^[A-Za-z0-9_]+$/.test(slug) || !slug) {
    throw new Error(`Invalid account id '${accountId}' for a worker credential key.`);
  }
  return `${workerCredentialEnv(harness)}_${slug}`;
}

/**
 * Write (or rotate) one account's worker credential in the reserved
 * `__<harness>__` store (PHNX-3940). Only non-rotating kinds may enter
 * (`assertStorableCredentialKind` refuses a rotating OAuth/session credential at
 * this boundary — RUSH-1958). FILE-backed, policy `never`, same contract as the
 * legacy `auth` bundle: a keychain- or vault-backed store of this name fails
 * loud, since worker provisioning reads the file backend.
 */
export function seedReservedStoreKey(
  harness: AgentId,
  kind: StorableCredentialKind,
  key: string,
  value: string,
): { bundle: string; key: string } {
  // Reserved worker bundles are real file-backed policy-never stores, never rotating OAuth/session credentials.
  assertStorableCredentialKind(kind, harness);
  return writeReservedStoreItem(
    reservedStoreName(harness),
    key,
    value,
    `Reserved ${harness} worker credentials (${kind}), one key per account; pushed to worker devices by the daemon. Never a native OAuth session.`,
  );
}

export function writeReservedStoreItem(
  name: string,
  key: string,
  value: string,
  description: string,
): { bundle: string; key: string } {
  const cleaned = value.trim();
  if (!cleaned) throw new Error(`Empty value for reserved store '${name}' key ${key}.`);
  const item = secretsKeychainItem(name, key);
  try {
    if (bundleExistsSync(name)) {
      const backend = bundleBackendSync(name);
      if (backend !== 'file') {
        throw new Error(
          `Reserved store '${name}' exists with backend '${backend}', but worker provisioning only reads a FILE-backed store. Recreate it with: secrets delete ${name} --yes`,
        );
      }
      const bundle = readBundleSync(name);
      if (key in bundle.vars) {
        rotateBundleSecretSync(bundle, key, { newValue: cleaned, meta: { type: 'token' } });
        return { bundle: name, key };
      }
      bundle.vars[key] = keychainRef(key);
      if (!bundle.meta) bundle.meta = {};
      bundle.meta[key] = { type: 'token' };
      writeBundleWithItemsSync(bundle, new Map([[item, cleaned]]));
      return { bundle: name, key };
    }
    const bundle: SecretsBundle = {
      name,
      backend: 'file',
      policy: 'never',
      description,
      vars: { [key]: keychainRef(key) },
      meta: { [key]: { type: 'token' } },
    };
    writeBundleWithItemsSync(bundle, new Map([[item, cleaned]]));
    return { bundle: name, key };
  } catch (err) {
    if (isSecretsClientError(err, 'OPERATION_FAILED')) {
      throw new Error(
        `Could not write the reserved store '${name}' as a bundle: ${err.message}. agents-cli needs @phnx-labs/secrets-cli 0.1.1 or newer, which accepts the __<name>__ bundle name: npm i -g @phnx-labs/secrets-cli@latest`,
      );
    }
    throw err;
  }
}

export interface AdoptLegacyReservedItemsResult {
  adopted: Array<{ bundle: string; key: string }>;
  errors: Array<{ bundle: string; key: string; message: string }>;
}

export function adoptLegacyReservedStoreItems(
  meta: Pick<Meta, 'accounts' | 'deviceAccounts'>,
): AdoptLegacyReservedItemsResult {
  // Local and idempotent: skip present keys, adopt legacy bare items into the file bundle, never contact peers, and report per-key failures.
  const result: AdoptLegacyReservedItemsResult = { adopted: [], errors: [] };
  for (const account of listNativeAccounts(meta)) {
    const cred = account.workerCredential;
    if (!cred || !cred.bundle.startsWith('__')) continue;
    if (cred.kind !== 'setup-token' && cred.kind !== 'api-key') continue;
    try {
      if (bundleExistsSync(cred.bundle) && cred.key in readBundleSync(cred.bundle).vars) continue;
      const value = readReservedCredential(cred.bundle, cred.key);
      if (value === null) continue;
      seedReservedStoreKey(account.agent, cred.kind, cred.key, value);
      result.adopted.push({ bundle: cred.bundle, key: cred.key });
    } catch (err) {
      result.errors.push({ bundle: cred.bundle, key: cred.key, message: (err as Error).message });
    }
  }
  return result;
}

export interface MintDriveHooks {
  driver?: TermDriver;
  openUrl?: (url: string) => Promise<void>;
  readCode?: () => Promise<string | undefined>;
  drive?: DriveOptions;
}

export interface DriveMintResult {
  token: string;
  url?: string;
  sessionId: string;
}

export interface DriveSetupTokenMintOpts extends MintDriveHooks {
  code?: string;
  json?: boolean;
}

function emitMintProgress(line: string, json?: boolean): void {
  // Machine-readable stdout stays clean.
  if (!json) console.log(line);
}

export async function driveSetupTokenMint(
  command: string,
  flow: MintFlow,
  opts: DriveSetupTokenMintOpts = {},
): Promise<DriveMintResult> {
  // The terminal is torn down on every path, and its token is returned only in memory, never logged.
  if (flow.auth !== 'setup-token' || !flow.tokenCapture) {
    throw new Error(`Harness '${flow.harness}' has no interactive mint command.`);
  }
  const driver = opts.driver ?? defaultTermDriver();
  const initialDelayMs = opts.drive?.initialDelayMs ?? 1500;
  const pollMs = opts.drive?.pollMs ?? 500;
  const timeoutMs = opts.drive?.timeoutMs ?? 180_000;
  const json = opts.json === true;
  const openUrl = opts.openUrl ?? (async (url: string) => {
    const shown = await showUrl(url);
    if (shown.via === 'none') {
      console.error(`Could not open a browser — open this yourself:\n  ${url}`);
    }
  });

  const id = await driver.start();
  let opened: string | undefined;
  let wroteCode = false;
  let askedCode = false;
  try {
    await driver.exec(id, command);
    await sleep(initialDelayMs);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const { screen, exited } = await driver.screen(id);
      const url = extractMintUrl(screen, flow);
      const token = extractClaudeSetupToken(screen);
      if (token) {
        const capturedUrl = url ?? opened;
        if (capturedUrl) emitMintProgress(`Authorize URL: ${capturedUrl}`, json);
        return { token, url: capturedUrl, sessionId: id };
      }
      if (url && url !== opened) {
        opened = url;
        await openUrl(url);
      }
      if (url && !wroteCode && !askedCode) {
        const code = opts.code ?? await opts.readCode?.();
        askedCode = true;
        if (code?.trim()) {
          await driver.write(id, `${code.trim()}\r`);
          wroteCode = true;
        }
      }
      if (exited) {
        throw new Error(
          opened
            ? `Mint process exited before printing a setup-token. Authorize URL was ${opened}. Re-run and complete the browser step, or seed with --token-stdin.`
            : 'Mint process exited before printing an authorize URL or a setup-token.',
        );
      }
      if (Date.now() >= deadline) {
        throw new Error(
          opened
            ? `Timed out waiting for a setup-token after opening ${opened}. Paste the code with --code, or seed an already-minted token with --token-stdin.`
            : 'Timed out waiting for `claude setup-token` to print an authorize URL.',
        );
      }
      await sleep(pollMs);
    }
  } catch (e) {
    await driver.stop(id).catch(() => {});
    throw e;
  } finally {
    await driver.stop(id).catch(() => {});
  }
}

export function buildMintCommand(flow: MintFlow, bin: string, home: string, env: Record<string, string> = {}): string {
  if (flow.auth !== 'setup-token' || !flow.mintArgs) {
    throw new Error(`Harness '${flow.harness}' has no interactive mint command.`);
  }
  const args = flow.mintArgs.map(shellQuote).join(' ');
  const envPrefix = [
    `HOME=${shellQuote(home)}`,
    ...Object.entries(env).map(([k, v]) => `${k}=${shellQuote(v)}`),
  ].join(' ');
  return `${envPrefix} ${shellQuote(bin)} ${args}`;
}

/**
 * True when a Claude setup-token is already seeded on this box (setup status).
 *
 * Read-only status probe (`agents setup`, `agents doctor`) — neither the
 * account-registry read nor the reserved auth-bundle check MUST crash the whole
 * command because the secret store could not be reached (the macOS Keychain
 * helper source unavailable — PHNX-3385 — or the standalone `secrets` CLI
 * missing / unspawnable); the client's calls fail loud by contract, but that
 * contract is for destructive-write guards, not a diagnostic. An unreachable
 * store here just means "cannot confirm," reported honestly rather than
 * propagated.
 */
export function hasMintedSetupToken(): { ready: boolean; detail: string } {
  try {
    const records = Object.values(readAccountRegistry().accounts);
    const setup = records.filter((a) => a.auth === 'setup-token' && a.provider === 'anthropic');
    if (setup.length) {
      return { ready: true, detail: `${setup.length} Claude setup-token account${setup.length === 1 ? '' : 's'}` };
    }
    if (bundleExistsSync(AUTH_BUNDLE) && bundleBackendSync(AUTH_BUNDLE) === 'file') {
      const bundle = readBundleSync(AUTH_BUNDLE);
      const keys = Object.keys(bundle.vars).filter((k) => k.startsWith('CLAUDE_CODE_OAUTH_TOKEN_'));
      if (keys.length) return { ready: true, detail: `reserved auth bundle (${keys.length} account key${keys.length === 1 ? '' : 's'})` };
    }
  } catch (err) {
    return { ready: false, detail: `could not check the secret store: ${(err as Error).message}` };
  }
  return { ready: false, detail: 'no Claude setup-token minted — agents accounts add claude [name]' };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
