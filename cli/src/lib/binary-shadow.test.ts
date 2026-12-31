import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { detectAgentsBinaryShadows, sameFile } from './binary-shadow.js';

describe('detectAgentsBinaryShadows', () => {
  const savedPath = process.env.PATH;

  afterEach(() => {
    process.env.PATH = savedPath ?? '';
  });

  function withSystemPath(tmpDir: string): string {
    return `${tmpDir}${path.delimiter}${savedPath ?? ''}`;
  }

  function binaryPath(tmpDir: string, name: string): string {
    return path.join(tmpDir, process.platform === 'win32' ? `${name}.cmd` : name);
  }

  function writeBinary(file: string, output: string): void {
    const contents = process.platform === 'win32'
      ? `@echo off\r\necho ${output}\r\n`
      : `#!/bin/sh\necho ${output}\n`;
    fs.writeFileSync(file, contents, { mode: 0o755 });
  }

  it('returns empty when only the current agents binary exists', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-shadow-one-'));
    const agents = binaryPath(tmpDir, 'agents');
    writeBinary(agents, 'current');
    process.env.PATH = withSystemPath(tmpDir);
    try {
      expect(detectAgentsBinaryShadows(agents, [])).toEqual([]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('detects a shadowing binary earlier on PATH', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-shadow-path-'));
    const realAgents = binaryPath(tmpDir, 'real-agents');
    const shadowAgents = binaryPath(tmpDir, 'agents');
    writeBinary(realAgents, 'real');
    writeBinary(shadowAgents, 'shadow');
    process.env.PATH = withSystemPath(tmpDir);
    try {
      const shadows = detectAgentsBinaryShadows(realAgents, []);
      expect(shadows).toHaveLength(1);
      expect(sameFile(shadows[0].path, shadowAgents)).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('detects a latent shadow in a well-known install directory', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-shadow-wellknown-'));
    const realAgents = binaryPath(tmpDir, 'agents');
    const shadowDir = path.join(tmpDir, 'extra-bin');
    const shadowAgents = binaryPath(shadowDir, 'agents');
    writeBinary(realAgents, 'real');
    fs.mkdirSync(shadowDir, { recursive: true });
    writeBinary(shadowAgents, 'shadow');
    process.env.PATH = withSystemPath(tmpDir);
    try {
      const shadows = detectAgentsBinaryShadows(realAgents, [shadowDir]);
      expect(shadows.some((s) => s.path === shadowAgents)).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  describe.skipIf(process.platform === 'win32')('wrapper scripts', () => {
    const savedHome = process.env.HOME;
    const wrapperFixture = path.join(__dirname, 'testdata', 'binary-shadow', 'nvm-wrapper.sh');

    afterEach(() => {
      process.env.HOME = savedHome;
    });

    function installUnder(home: string, prefix: string): string {
      const entry = path.join(home, prefix, 'lib', 'node_modules', '@phnx-labs', 'agents-cli', 'dist', 'index.js');
      fs.mkdirSync(path.dirname(entry), { recursive: true });
      writeBinary(entry, '1.24.4');
      const bin = path.join(home, prefix, 'bin', 'agents');
      fs.mkdirSync(path.dirname(bin), { recursive: true });
      fs.symlinkSync(path.relative(path.dirname(bin), entry), bin);
      return bin;
    }

    function copyWrapper(home: string): string {
      const dir = path.join(home, 'usr-local-bin');
      fs.mkdirSync(dir, { recursive: true });
      const wrapper = path.join(dir, 'agents');
      fs.copyFileSync(wrapperFixture, wrapper);
      fs.chmodSync(wrapper, 0o755);
      return dir;
    }

    it('does not report a wrapper that execs this install as a shadow', () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-shadow-wrapper-'));
      process.env.HOME = home;
      const current = installUnder(home, '.local');
      const wrapperDir = copyWrapper(home);
      process.env.PATH = withSystemPath(path.dirname(current));
      try {
        expect(detectAgentsBinaryShadows(current, [wrapperDir])).toEqual([]);
      } finally {
        fs.rmSync(home, { recursive: true, force: true });
      }
    });

    it('still reports a wrapper that execs a different install', () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-shadow-wrapper-other-'));
      process.env.HOME = home;
      installUnder(home, '.local');
      const current = installUnder(home, '.npm-global');
      const wrapperDir = copyWrapper(home);
      process.env.PATH = withSystemPath(path.dirname(current));
      try {
        const shadows = detectAgentsBinaryShadows(current, [wrapperDir]);
        expect(shadows.map((s) => s.path)).toEqual([path.join(wrapperDir, 'agents')]);
      } finally {
        fs.rmSync(home, { recursive: true, force: true });
      }
    });
  });
});
