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

  it.runIf(process.platform !== 'win32')('treats the package\'s own Blood binary on PATH as the running install', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-shadow-blood-'));
    const entry = path.join(tmpDir, 'pkg', 'dist', 'index.js');
    const native = path.join(tmpDir, 'pkg', 'dist', 'bin', 'agents');
    const binDir = path.join(tmpDir, 'prefix-bin');
    fs.mkdirSync(path.dirname(native), { recursive: true });
    fs.mkdirSync(binDir);
    writeBinary(entry, 'typescript');
    writeBinary(native, 'blood');
    fs.symlinkSync(native, path.join(binDir, 'agents'));
    process.env.PATH = withSystemPath(binDir);
    try {
      expect(detectAgentsBinaryShadows(entry, [binDir])).toEqual([]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  describe.skipIf(process.platform === 'win32')('wrapper scripts', () => {
    const savedHome = process.env.HOME;
    const fixtures = path.join(__dirname, 'testdata', 'binary-shadow');

    afterEach(() => {
      process.env.HOME = savedHome;
    });

    function installUnder(home: string, prefix: string, viaLauncher = false): [string, string] {
      const entry = path.join(home, prefix, 'lib', 'node_modules', '@phnx-labs', 'agents-cli', 'dist', 'index.js');
      fs.mkdirSync(path.dirname(entry), { recursive: true });
      fs.writeFileSync(entry, `#!/usr/bin/env node\nconsole.log('${prefix}');\n`, { mode: 0o755 });
      const launcher = path.join(path.dirname(entry), 'bin', 'agents');
      fs.mkdirSync(path.dirname(launcher), { recursive: true });
      fs.writeFileSync(launcher, `#!/bin/sh\nexec node "${entry}" "$@"\n`, { mode: 0o755 });
      const bin = path.join(home, prefix, 'bin', 'agents');
      fs.mkdirSync(path.dirname(bin), { recursive: true });
      fs.symlinkSync(path.relative(path.dirname(bin), viaLauncher ? launcher : entry), bin);
      return [bin, entry];
    }

    function shadowsWith(fixture: string, currentPrefix: string, viaLauncher = false): string[] {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-shadow-wrapper-'));
      process.env.HOME = home;
      try {
        const installs: Record<string, [string, string]> = {
          '.local': installUnder(home, '.local', viaLauncher),
          '.npm-global': installUnder(home, '.npm-global', viaLauncher),
        };
        const [current] = installs[currentPrefix];
        const wrapperDir = path.join(home, 'usr-local-bin');
        fs.mkdirSync(wrapperDir);
        const wrapper = path.join(wrapperDir, 'agents');
        fs.copyFileSync(path.join(fixtures, fixture), wrapper);
        fs.chmodSync(wrapper, 0o755);
        process.env.PATH = withSystemPath(path.dirname(current));
        return detectAgentsBinaryShadows(current, [wrapperDir])
          .map((s) => path.relative(home, s.path));
      } finally {
        fs.rmSync(home, { recursive: true, force: true });
      }
    }

    it.each(['nvm-wrapper.sh', 'braced-home-wrapper.sh', 'tilde-wrapper.sh', 'direct-bin-wrapper.sh'])(
      '%s execs this install, so it is not a shadow',
      (fixture) => {
        expect(shadowsWith(fixture, '.local')).toEqual([]);
      },
    );

    it.each(['direct-bin-wrapper.sh', 'nvm-wrapper.sh'])('%s execs this install through its dist/bin/agents link, so it is not a shadow', (fixture) => {
      expect(shadowsWith(fixture, '.local', true)).toEqual([]);
    });

    it('reports the nvm wrapper when this process runs a different install', () => {
      expect(shadowsWith('nvm-wrapper.sh', '.npm-global')).toEqual([path.join('usr-local-bin', 'agents')]);
      expect(shadowsWith('nvm-wrapper.sh', '.npm-global', true)).toEqual([path.join('usr-local-bin', 'agents')]);
    });

    it.each(['echo-names-entry.sh', 'override-entry.sh', 'guarded-other-install.sh', 'entry-as-argument.sh', 'or-exec-entry.sh', 'earlier-launch.sh'])(
      '%s can run another install, so it is a shadow',
      (fixture) => {
        expect(shadowsWith(fixture, '.local')).toEqual([path.join('usr-local-bin', 'agents')]);
      },
    );
  });
});
