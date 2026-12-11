import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

describe('OpenCode 2.x launches', () => {
  let root: string;
  afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });

  async function load() {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-launch-'));
    vi.stubEnv('HOME', root);
    vi.stubEnv('OPENCODE_CONFIG_CONTENT', '');
    vi.resetModules();
    const store = await import('../../installations/store.js');
    const exec = await import('../../exec.js');
    return { store, exec };
  }

  it('runs headless 2.x on a private server and keeps --agent and --model', async () => {
    const { exec } = await load();
    const cmd = exec.buildExecCommand({
      agent: 'opencode', version: '2.5.1', mode: 'plan', effort: 'auto', model: 'opencode/big-pickle', prompt: 'go',
    });
    expect(cmd.slice(1, 3)).toEqual(['run', '--standalone']);
    expect(cmd).toEqual(expect.arrayContaining(['--agent', 'plan', '--model', 'opencode/big-pickle']));
  });

  it('gives the 2.x TUI only flags it accepts and carries mode and model in OPENCODE_CONFIG_CONTENT', async () => {
    const { store, exec } = await load();
    fs.mkdirSync(store.installationDir('opencode', '1.18.15'), { recursive: true });
    store.createInstallation('opencode', '1.18.15', '2.5.1');
    const options = {
      agent: 'opencode' as const, version: '1.18.15', mode: 'plan' as const, effort: 'auto' as const,
      model: 'opencode/big-pickle', prompt: 'go', interactive: true,
    };
    const cmd = exec.buildExecCommand(options);
    expect(cmd.slice(1)).toEqual(['--standalone', '--prompt', 'go']);
    expect(JSON.parse(exec.buildExecEnv(options).OPENCODE_CONFIG_CONTENT!)).toEqual({
      default_agent: 'plan',
      model: 'opencode/big-pickle',
    });
  });

  it('names OPENCODE_CONFIG_CONTENT when the inherited value is not JSON', async () => {
    const { exec } = await load();
    vi.stubEnv('OPENCODE_CONFIG_CONTENT', '{not json');
    expect(() => exec.buildExecEnv({
      agent: 'opencode', version: '2.5.1', mode: 'edit', effort: 'auto', prompt: 'go', interactive: true,
    })).toThrow(/OPENCODE_CONFIG_CONTENT is not valid JSON/);
  });

  it('keeps the 1.x command line unchanged', async () => {
    const { exec } = await load();
    const options = {
      agent: 'opencode' as const, version: '1.19.6', mode: 'edit' as const, effort: 'auto' as const,
      model: 'opencode/big-pickle', prompt: 'go', interactive: true,
    };
    const cmd = exec.buildExecCommand(options);
    expect(cmd).not.toContain('--standalone');
    expect(cmd).toEqual(expect.arrayContaining(['--agent', 'build', '--model', 'opencode/big-pickle', '--prompt', 'go']));
    expect(exec.buildExecEnv(options).OPENCODE_CONFIG_CONTENT).toBeFalsy();
  });
});
