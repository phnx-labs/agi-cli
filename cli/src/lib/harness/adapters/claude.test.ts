import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { claudeAdapter, claudeCredentialBypassesKeychain, claudeLoginTrapPreflight } from './claude.js';
import type { ExecConfigEnvCtx } from '../adapter.js';
import type { ConfiguredDeviceRole } from '../../device-config.js';

describe('claudeAdapter.applyExecConfigEnv — role-aware CLAUDE_CODE_OAUTH_TOKEN', () => {
  const VERSION_HOME = '/tmp/rush-2395-version-home';
  const OWN_TOKEN = 'sk-ant-oat01-own-account';
  const FOREIGN_TOKEN = 'sk-ant-oat01-someone-else';

  function resolvedToken(opts: {
    interactive: boolean;
    deviceRole?: ConfiguredDeviceRole;
    setupToken: string | null;
    ambient?: string;
  }): string | undefined {
    const result: NodeJS.ProcessEnv = {};
    if (opts.ambient !== undefined) result.CLAUDE_CODE_OAUTH_TOKEN = opts.ambient;
    const ctx: ExecConfigEnvCtx = {
      agent: 'claude',
      version: 'test',
      versionHome: VERSION_HOME,
      interactive: opts.interactive,
      deviceRole: opts.deviceRole,
      resolveClaudeSetupToken: () => opts.setupToken,
    };
    claudeAdapter.applyExecConfigEnv!(result, ctx);
    return result.CLAUDE_CODE_OAUTH_TOKEN;
  }

  describe('worker device (or unmarked) — headless runs use the setup-token', () => {
    it('injects the per-account setup-token on a headless worker run', () => {
      expect(resolvedToken({ interactive: false, deviceRole: 'worker', setupToken: OWN_TOKEN }))
        .toBe(OWN_TOKEN);
    });

    it('the setup-token wins over an ambient inherited value (worker headless)', () => {
      expect(resolvedToken({
        interactive: false,
        deviceRole: 'worker',
        setupToken: OWN_TOKEN,
        ambient: 'sk-ant-oat01-shared-must-not-win',
      })).toBe(OWN_TOKEN);
    });

    it('strips an ambient token when NO setup-token resolves (provisioned-box leak)', () => {
      expect(resolvedToken({
        interactive: false,
        deviceRole: 'worker',
        setupToken: null,
        ambient: 'sk-ant-oat01-shared-rotating',
      })).toBeUndefined();
    });

    it('treats an UNMARKED device (undefined role) as a worker — still injects on headless', () => {
      expect(resolvedToken({ interactive: false, deviceRole: undefined, setupToken: OWN_TOKEN }))
        .toBe(OWN_TOKEN);
    });
  });

  describe('worker device — INTERACTIVE runs also use the setup-token (PHNX-3502)', () => {
    it('injects the per-account setup-token on an interactive worker run', () => {
      expect(resolvedToken({ interactive: true, deviceRole: 'worker', setupToken: OWN_TOKEN }))
        .toBe(OWN_TOKEN);
    });

    it('the setup-token wins over an ambient inherited value (worker interactive)', () => {
      expect(resolvedToken({
        interactive: true,
        deviceRole: 'worker',
        setupToken: OWN_TOKEN,
        ambient: 'sk-ant-oat01-shared-must-not-win',
      })).toBe(OWN_TOKEN);
    });

    it('strips an ambient token when NO setup-token resolves (interactive worker)', () => {
      expect(resolvedToken({
        interactive: true,
        deviceRole: 'worker',
        setupToken: null,
        ambient: 'sk-ant-oat01-shared-rotating',
      })).toBeUndefined();
    });

    it('treats an UNMARKED device (undefined role) as a worker — still injects on interactive', () => {
      expect(resolvedToken({ interactive: true, deviceRole: undefined, setupToken: OWN_TOKEN }))
        .toBe(OWN_TOKEN);
    });
  });

  describe('personal device — every run defers to the per-version login', () => {
    it('a HEADLESS run on a personal box does NOT inject the setup-token (the RUSH-2395 fix)', () => {
      expect(resolvedToken({ interactive: false, deviceRole: 'personal', setupToken: OWN_TOKEN }))
        .toBeUndefined();
    });

    it('strips an inherited copy of OUR OWN setup-token so the login wins (headless personal)', () => {
      expect(resolvedToken({
        interactive: false,
        deviceRole: 'personal',
        setupToken: OWN_TOKEN,
        ambient: OWN_TOKEN,
      })).toBeUndefined();
    });

    it('leaves a DIFFERENT ambient token alone — a deliberately-exported value survives (#2383)', () => {
      expect(resolvedToken({
        interactive: false,
        deviceRole: 'personal',
        setupToken: OWN_TOKEN,
        ambient: FOREIGN_TOKEN,
      })).toBe(FOREIGN_TOKEN);
    });

    it('an INTERACTIVE run on a personal box also defers to the login', () => {
      expect(resolvedToken({ interactive: true, deviceRole: 'personal', setupToken: OWN_TOKEN }))
        .toBeUndefined();
    });

    it('a desktop box is in the same headed bucket — a headless run defers to the login too', () => {
      expect(resolvedToken({ interactive: false, deviceRole: 'desktop', setupToken: OWN_TOKEN }))
        .toBeUndefined();
    });
  });

  describe('interactive runs on a HEADED device still defer to the login', () => {
    it('interactive on personal/desktop is unaffected by the worker fix', () => {
      expect(resolvedToken({ interactive: true, deviceRole: 'personal', setupToken: OWN_TOKEN }))
        .toBeUndefined();
      expect(resolvedToken({ interactive: true, deviceRole: 'desktop', setupToken: OWN_TOKEN }))
        .toBeUndefined();
    });
  });
});

describe('claudeLoginTrapPreflight — refuse the worker login-screen trap', () => {
  it('refuses an interactive worker run with NO setup-token (the bug)', () => {
    const msg = claudeLoginTrapPreflight({
      agent: 'claude',
      interactive: true,
      deviceRole: 'worker',
      hasWorkerCredential: false,
      machine: 'yosemite-m5',
    });
    expect(msg).toBeTruthy();
    expect(msg).toContain("yosemite-m5");
    expect(msg).toContain('agents accounts default claude');
    expect(msg).toContain('agents run claude#');
    expect(msg).not.toMatch(/log ?in here/i);
    expect(msg).not.toMatch(
      /rate[\s-]?limit|usage[\s-]?limit|quota\s*(exceeded|reached|limit)|\b429\b|5[\s-]?hour[\s-]?limit|too many requests|overloaded|spend[\s-]?limit|out of (?:usage )?credits/i,
    );
  });

  it('does NOT gate an UNMARKED device (undefined role) — may be an unconfigured personal box whose first-run login is legitimate', () => {
    expect(
      claudeLoginTrapPreflight({
        agent: 'claude',
        interactive: true,
        deviceRole: undefined,
        hasWorkerCredential: false,
      }),
    ).toBeNull();
  });

  it('allows the run when a credential will reach the child (setup-token OR an explicit --env override)', () => {
    expect(
      claudeLoginTrapPreflight({
        agent: 'claude',
        interactive: true,
        deviceRole: 'worker',
        hasWorkerCredential: true,
      }),
    ).toBeNull();
  });

  it('does NOT gate a headless worker run — the 401 is already loud', () => {
    expect(
      claudeLoginTrapPreflight({
        agent: 'claude',
        interactive: false,
        deviceRole: 'worker',
        hasWorkerCredential: false,
      }),
    ).toBeNull();
  });

  it('does NOT gate a headed box whose login keychain opens — its native login prompt is the correct flow', () => {
    for (const deviceRole of ['personal', 'desktop'] as const) {
      expect(
        claudeLoginTrapPreflight({
          agent: 'claude',
          interactive: true,
          deviceRole,
          hasWorkerCredential: false,
          loginKeychainLocked: false,
        }),
      ).toBeNull();
    }
  });

  it('refuses a headed run, headless or not, when this session cannot open the login keychain and no token reaches it', () => {
    for (const interactive of [false, true]) {
      const msg = claudeLoginTrapPreflight({
        agent: 'claude',
        interactive,
        deviceRole: 'personal',
        hasWorkerCredential: false,
        loginKeychainLocked: true,
        machine: 'zion',
      });
      expect(msg).toContain("login keychain on 'zion'");
      expect(msg).toContain('security unlock-keychain');
      expect(msg).toContain('`--auth setup-token` provider account');
    }
    expect(claudeLoginTrapPreflight({
      agent: 'claude', interactive: false, deviceRole: 'personal', hasWorkerCredential: true, loginKeychainLocked: true,
    })).toBeNull();
  });

  it('only applies to claude — another harness is never gated here', () => {
    expect(
      claudeLoginTrapPreflight({
        agent: 'codex',
        interactive: true,
        deviceRole: 'worker',
        hasWorkerCredential: false,
      }),
    ).toBeNull();
  });
});

describe('claudeCredentialBypassesKeychain — what a locked keychain does not stop', () => {
  it.each(['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX'])('%s counts as a credential', (key) => {
    expect(claudeCredentialBypassesKeychain({ [key]: '1' })).toBe(true);
  });

  it('an apiKeyHelper in the config dir settings counts; none, or a 0 flag, does not', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-cfg-'));
    expect(claudeCredentialBypassesKeychain({ CLAUDE_CONFIG_DIR: dir, CLAUDE_CODE_USE_BEDROCK: '0' })).toBe(false);
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ apiKeyHelper: '/usr/local/bin/key' }));
    expect(claudeCredentialBypassesKeychain({ CLAUDE_CONFIG_DIR: dir })).toBe(true);
  });
});

describe('a default run on a headed Mac whose keychain is locked', () => {
  it('reaches the child when ANTHROPIC_API_KEY, an apiKeyHelper or an env token carries it', () => {
    for (const env of [{ ANTHROPIC_API_KEY: 'k' }, { CLAUDE_CODE_OAUTH_TOKEN: 't' }]) {
      expect(claudeLoginTrapPreflight({
        agent: 'claude', interactive: false, deviceRole: 'personal', loginKeychainLocked: true,
        hasWorkerCredential: claudeCredentialBypassesKeychain(env),
      })).toBeNull();
    }
  });
});
