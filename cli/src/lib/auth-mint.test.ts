import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';

import {
  assertValidSetupToken,
  buildMintCommand,
  driveSetupTokenMint,
  extractClaudeSetupToken,
  extractMintUrl,
  hasMintedSetupToken,
  MINT_FLOWS,
  seedReservedAuthToken,
  seedReservedStoreKey,
  adoptLegacyReservedStoreItems,
  stripAnsi,
  workerCredentialEnv,
  workerCredentialStoreKey,
} from './auth-mint.js';
import { harnessWorkerKinds } from './harness-auth-capabilities.js';
import {
  AUTH_BUNDLE,
  claudeAccountTokenKey,
  isValidClaudeSetupToken,
  readReservedCredential,
  resolveClaudeSetupToken,
} from './claude-account-token.js';
import { _resetSecretsClientForTest, bundleBackendSync, bundleExistsSync, readAndResolveBundleEnvSync, secretsKeychainItem, storeSetSync } from './secrets-client.js';
import { standaloneKeychainIsFileBacked, useFreshSecretsHome } from '../../tests/secrets-standalone.js';
import type { TermDriver } from './term-driver.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name: string): string => fs.readFileSync(path.join(here, 'testdata', name), 'utf-8');

const TOKEN = 'sk-ant-oat01-abcdefghijklmnopqrstuvwxyz012345';
const EMAIL = 'ada@example.com';

function fakeDriver(frames: { screen: string; exited?: boolean }[]): TermDriver & { writes: string[]; execs: string[]; stopped: string[] } {
  let i = 0;
  const writes: string[] = [];
  const execs: string[] = [];
  const stopped: string[] = [];
  return {
    writes,
    execs,
    stopped,
    async start() { return 'sess-mint'; },
    async exec(_id, command) { execs.push(command); },
    async write(_id, input) { writes.push(input); },
    async screen() {
      const frame = frames[Math.min(i, frames.length - 1)]!;
      i++;
      return { screen: frame.screen, exited: Boolean(frame.exited) };
    },
    async stop(id) { stopped.push(id); },
  };
}

describe('mint flow table', () => {
  it('claude is the one harness with a real interactive mint command', () => {
    expect(Object.values(MINT_FLOWS).filter((f) => f.auth === 'setup-token').map((f) => f.harness)).toEqual(['claude']);
    expect(MINT_FLOWS.claude.mintArgs).toEqual(['setup-token']);
  });

  it('api-key collection flows stay in lockstep with HARNESS_AUTH worker kinds', () => {
    const flows = Object.values(MINT_FLOWS).filter((f) => f.auth === 'api-key');
    expect(flows.map((f) => f.harness).sort()).toEqual(['codex', 'cursor', 'droid', 'grok', 'opencode']);
    for (const flow of flows) {
      const kinds = harnessWorkerKinds(flow.harness);
      expect(
        kinds.some((k) => k === `api-key:${flow.apiKeyEnv}` || k === 'api-key:provider'),
        `${flow.harness}: MINT_FLOWS apiKeyEnv must match a HARNESS_AUTH api-key worker kind`,
      ).toBe(true);
    }
  });

  it('keys worker credentials by account id (hyphens stripped, never by name/email)', () => {
    expect(workerCredentialEnv('claude')).toBe('CLAUDE_CODE_OAUTH_TOKEN');
    expect(workerCredentialEnv('grok')).toBe('XAI_API_KEY');
    expect(workerCredentialStoreKey('claude', '12f8a2df-d37b-4205-9658-498c2070736a'))
      .toBe('CLAUDE_CODE_OAUTH_TOKEN_12f8a2dfd37b42059658498c2070736a');
    expect(workerCredentialStoreKey('codex', 'id_1')).toBe('OPENAI_API_KEY_id_1');
    expect(() => workerCredentialStoreKey('claude', '../escape')).toThrow(/Invalid account id/);
    expect(() => workerCredentialEnv('kimi')).toThrow(/logs in per box/);
  });

  it('buildMintCommand quotes HOME and the binary', () => {
    expect(buildMintCommand(MINT_FLOWS.claude, '/opt/claude', '/tmp/home with space')).toBe(
      "HOME='/tmp/home with space' /opt/claude setup-token",
    );
  });
});

describe('extractClaudeSetupToken — the #1767 guard', () => {
  it('pulls the token out of a real completed setup-token screen', () => {
    expect(extractClaudeSetupToken(fixture('claude-setup-token-done.txt'))).toBe(TOKEN);
  });

  it('returns null on the authorize-URL screen (no token yet)', () => {
    expect(extractClaudeSetupToken(fixture('claude-setup-token.txt'))).toBeNull();
  });

  it('extracts a clean token from the #1767 ANSI-banner blob instead of treating the blob as the token', () => {
    const blob = '\x1b[?2004h\x1b[?1004hWelcome to Claude Code\n  sk-ant-oat01-abcdefghijklmnopqrstuvwxyz012345\n';
    expect(isValidClaudeSetupToken(blob)).toBe(false);
    expect(extractClaudeSetupToken(blob)).toBe(TOKEN);
    expect(assertValidSetupToken(extractClaudeSetupToken(blob)!)).toBe(TOKEN);
  });

  it('refuses a banner with no token', () => {
    expect(extractClaudeSetupToken('\x1b[32mWelcome to Claude Code\x1b[0m')).toBeNull();
    expect(() => assertValidSetupToken('\x1b[32mWelcome to Claude Code\x1b[0m')).toThrow(/Not a Claude setup-token/);
  });

  it('refuses two distinct tokens rather than guessing', () => {
    expect(() => extractClaudeSetupToken(`a ${TOKEN} b sk-ant-oat01-other-token-zzzz`)).toThrow(/2 distinct setup-tokens/);
  });

  it('strips CSI sequences so a wrapped URL still parses', () => {
    const raw = '\x1b[1mhttps://claude.ai/oauth/authorize?state=abc\x1b[0m';
    expect(stripAnsi(raw)).toContain('https://claude.ai/oauth/authorize?state=abc');
    expect(extractMintUrl(fixture('claude-setup-token.txt'), MINT_FLOWS.claude)).toMatch(/^https:\/\/claude\.ai\/oauth\/authorize/);
  });
});

describe('driveSetupTokenMint', () => {
  const fast = { initialDelayMs: 0, pollMs: 1, timeoutMs: 400 };
  const flow = MINT_FLOWS.claude;

  it('opens the authorize URL then captures the token from a later screen', async () => {
    const opened: string[] = [];
    const driver = fakeDriver([
      { screen: fixture('claude-setup-token.txt') },
      { screen: fixture('claude-setup-token-done.txt') },
    ]);
    const r = await driveSetupTokenMint('HOME=/tmp/x /bin/claude setup-token', flow, {
      driver,
      openUrl: async (url) => { opened.push(url); },
      drive: fast,
    });
    expect(driver.execs[0]).toContain('setup-token');
    expect(opened[0]).toMatch(/^https:\/\/claude\.ai\/oauth\/authorize/);
    expect(r.token).toBe(TOKEN);
    expect(driver.stopped).toEqual(['sess-mint']);
  });

  it('driveSetupTokenMint with json writes no Authorize URL on stdout', async () => {
    const logs: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((...a) => {
      logs.push(a.map(String).join(' '));
    });
    const driver = fakeDriver([
      { screen: fixture('claude-setup-token.txt') },
      { screen: fixture('claude-setup-token-done.txt') },
    ]);
    try {
      await driveSetupTokenMint('claude setup-token', flow, {
        driver,
        json: true,
        openUrl: async () => {},
        drive: fast,
        code: 'AUTHCODE#state',
      });
      expect(logs).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it('pastes --code into the PTY after the URL appears', async () => {
    const driver = fakeDriver([
      { screen: fixture('claude-setup-token.txt') },
      { screen: fixture('claude-setup-token-done.txt') },
    ]);
    await driveSetupTokenMint('claude setup-token', flow, {
      driver,
      openUrl: async () => {},
      drive: fast,
      code: 'AUTHCODE#state',
    });
    expect(driver.writes).toEqual(['AUTHCODE#state\r']);
  });

  it('stops the PTY and fails loud when the process exits with no token', async () => {
    const driver = fakeDriver([{ screen: 'denied', exited: true }]);
    await expect(driveSetupTokenMint('claude setup-token', flow, {
      driver,
      openUrl: async () => {},
      drive: fast,
    })).rejects.toThrow(/exited before printing/);
    expect(driver.stopped).toContain('sess-mint');
  });
});

const fileBacked = await standaloneKeychainIsFileBacked();

function useSignedInHome(): () => string {
  let home = '';
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-mint-home-'));
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.claude', '.claude.json'),
      JSON.stringify({ oauthAccount: { emailAddress: EMAIL } }),
    );
  });
  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });
  return () => home;
}

describe('seedReservedAuthToken — the reserved file-backed auth bundle', () => {
  useFreshSecretsHome();
  const home = useSignedInHome();

  it('seeds the reserved file-backed auth bundle so resolveClaudeSetupToken reads it', () => {
    expect(hasMintedSetupToken().ready).toBe(false);
    const { key } = seedReservedAuthToken(EMAIL, TOKEN);
    expect(key).toBe(claudeAccountTokenKey(EMAIL));
    expect(bundleExistsSync(AUTH_BUNDLE)).toBe(true);
    expect(bundleBackendSync(AUTH_BUNDLE)).toBe('file');
    expect(resolveClaudeSetupToken(home())).toBe(TOKEN);
    const { env } = readAndResolveBundleEnvSync(AUTH_BUNDLE, { caller: 'test', agentOnly: true });
    expect(env[key]).toBe(TOKEN);
    expect(hasMintedSetupToken().ready).toBe(true);
  });

  it('seedReservedStoreKey writes __<harness>__ as a file-backed bundle the push can read, rotates in place, and refuses rotating kinds', () => {
    const accountId = '12f8a2df-d37b-4205-9658-498c2070736a';
    const key = workerCredentialStoreKey('claude', accountId);
    const first = seedReservedStoreKey('claude', 'setup-token', key, TOKEN);
    expect(first).toEqual({ bundle: '__claude__', key });
    expect(readReservedCredential('__claude__', key)).toBe(TOKEN);
    expect(bundleExistsSync('__claude__')).toBe(true);
    expect(bundleBackendSync('__claude__')).toBe('file');
    const resolved = readAndResolveBundleEnvSync('__claude__', { caller: 'test', agentOnly: true, keyMode: 'storage' });
    expect(resolved.env[key]).toBe(TOKEN);
    expect(resolved.bundle.policy).toBe('never');

    seedReservedStoreKey('claude', 'setup-token', key, `${TOKEN}rotated`);
    expect(readReservedCredential('__claude__', key)).toBe(`${TOKEN}rotated`);
    expect(readAndResolveBundleEnvSync('__claude__', { caller: 'test', agentOnly: true, keyMode: 'storage' }).env[key]).toBe(`${TOKEN}rotated`);

    const grokKey = workerCredentialStoreKey('grok', accountId);
    seedReservedStoreKey('grok', 'api-key', grokKey, 'xai-test');
    expect(readReservedCredential('__grok__', grokKey)).toBe('xai-test');
    expect(bundleBackendSync('__grok__')).toBe('file');
    expect(readAndResolveBundleEnvSync('__grok__', { caller: 'test', agentOnly: true, keyMode: 'storage' }).env[grokKey]).toBe('xai-test');

    expect(() => seedReservedStoreKey('codex', 'oauth-session' as never, 'OPENAI_API_KEY_x', 'v'))
      .toThrow(/rotating session/);
  });

  it('adoptLegacyReservedStoreItems folds a pre-bundle raw reserved item into its file-backed bundle, once', () => {
    const accountId = '3dbc408e-a885-4571-8137-2c7ddc84a2ad';
    const key = workerCredentialStoreKey('cursor', accountId);
    storeSetSync('file', secretsKeychainItem('__cursor__', key), 'crsr_legacy_value');
    expect(readReservedCredential('__cursor__', key)).toBe('crsr_legacy_value');
    expect(bundleExistsSync('__cursor__')).toBe(false);

    const meta = { accounts: { native: { [accountId]: { id: accountId, name: 'gmail', agent: 'cursor' as const, identityKey: 'cursor:user=u', scope: 'version' as const, identityLabel: 'g.io', workerCredential: { bundle: '__cursor__', key, kind: 'api-key' as const, mintedAt: 'm1' } } } } };
    const first = adoptLegacyReservedStoreItems(meta);
    expect(first).toEqual({ adopted: [{ bundle: '__cursor__', key }], errors: [] });
    expect(bundleBackendSync('__cursor__')).toBe('file');
    const resolved = readAndResolveBundleEnvSync('__cursor__', { caller: 'test', agentOnly: true, keyMode: 'storage' });
    expect(resolved.env[key]).toBe('crsr_legacy_value');
    expect(resolved.bundle.policy).toBe('never');
    expect(readReservedCredential('__cursor__', key)).toBe('crsr_legacy_value');

    expect(adoptLegacyReservedStoreItems(meta)).toEqual({ adopted: [], errors: [] });
  });

  it('reports not-ready instead of crashing when the standalone secrets CLI is unreachable (PHNX-3385)', () => {
    const savedBin = process.env.SECRETS_BIN;
    process.env.SECRETS_BIN = path.join(os.tmpdir(), 'no-such-secrets-cli');
    _resetSecretsClientForTest();
    try {
      const status = hasMintedSetupToken();
      expect(status.ready).toBe(false);
      expect(status.detail).toMatch(/could not check the secret store/);
    } finally {
      if (savedBin === undefined) delete process.env.SECRETS_BIN;
      else process.env.SECRETS_BIN = savedBin;
      _resetSecretsClientForTest();
    }
  });

  it('rotates an existing account key in place and keeps a second account beside it', () => {
    seedReservedAuthToken(EMAIL, TOKEN);
    const rotated = 'sk-ant-oat01-rotatedtokenvaluezzzzzzzzzz';
    expect(seedReservedAuthToken(EMAIL, rotated).key).toBe(claudeAccountTokenKey(EMAIL));
    const other = 'bob@example.com';
    const otherToken = 'sk-ant-oat01-bobtokenvalue0123456789';
    seedReservedAuthToken(other, otherToken);
    const { bundle, env } = readAndResolveBundleEnvSync(AUTH_BUNDLE, { caller: 'test', agentOnly: true });
    expect(bundle.backend).toBe('file');
    expect(env[claudeAccountTokenKey(EMAIL)]).toBe(rotated);
    expect(env[claudeAccountTokenKey(other)]).toBe(otherToken);
    expect(resolveClaudeSetupToken(home())).toBe(rotated);
  });

  it('refuses to seed the #1767 TTY blob into the reserved bundle', () => {
    const blob = '\x1b[?2004hWelcome to Claude Code\n  sk-ant-oat01-abcdefghijklmnopqrstuvwxyz012345\n';
    expect(() => seedReservedAuthToken(EMAIL, blob)).toThrow(/Not a Claude setup-token/);
    expect(bundleExistsSync(AUTH_BUNDLE)).toBe(false);
    expect(resolveClaudeSetupToken(home())).toBeNull();
  });
});
