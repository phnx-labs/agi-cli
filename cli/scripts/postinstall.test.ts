import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const REPO_ROOT = path.resolve(__dirname, '..');
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

const makeTempHome = () => makeTempDir('agents-postinstall-home-');
const LAUNCHER = path.join(REPO_ROOT, 'scripts', 'agents-launcher.sh');
const launcherText = () => fs.readFileSync(LAUNCHER, 'utf-8');

const HOST_TARGET = ({ 'darwin-arm64': 'macos-arm64', 'linux-x64': 'linux-x64', 'linux-arm64': 'linux-arm64' } as Record<string, string>)[
  `${process.platform}-${process.arch}`
];

function stagePackageTree(opts: { blood?: string } = {}): string {
  const root = makeTempDir('agents-postinstall-pkg-');
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ type: 'module', version: '1.2.3' }));
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(root, 'dist', 'bin'), { recursive: true });
  fs.copyFileSync(
    path.join(REPO_ROOT, 'scripts', 'postinstall.js'),
    path.join(root, 'scripts', 'postinstall.js'),
  );
  fs.writeFileSync(path.join(root, 'dist', 'index.js'), '// stub entrypoint\n');
  fs.copyFileSync(LAUNCHER, path.join(root, 'scripts', 'agents-launcher.sh'));
  fs.copyFileSync(LAUNCHER, path.join(root, 'dist', 'bin', 'agents'));
  if (opts.blood !== undefined && HOST_TARGET) {
    fs.writeFileSync(path.join(root, 'dist', 'bin', `agents-${HOST_TARGET}`), opts.blood, { mode: 0o755 });
  }
  return root;
}

function runPostinstall(
  root: string,
  home: string,
  extraEnv: Record<string, string | undefined> = {},
) {
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    npm_config_global: 'true',
    AGENTS_INIT_SHELL: '0',
    SHELL: '/bin/sh',
    ...extraEnv,
  };
  for (const key of Object.keys(env)) {
    if (env[key] === undefined) delete env[key];
  }
  return spawnSync(process.execPath, [path.join(root, 'scripts', 'postinstall.js')], {
    env: env as NodeJS.ProcessEnv,
    encoding: 'utf-8',
  });
}

function readShim(home: string, name: string): string {
  return fs.readFileSync(path.join(home, '.agents', '.cache', 'shims', name), 'utf-8');
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('postinstall alias shims', () => {
  it('writes aliases that exec the absolute agents-cli entrypoint', () => {
    const home = makeTempHome();
    const root = stagePackageTree();
    const result = runPostinstall(root, home);

    expect(result.status, result.stderr).toBe(0);

    const script = readShim(home, 'teams');
    const match = script.match(/^AGENTS_BIN='([^']+)'$/m);

    expect(match).not.toBeNull();
    expect(path.isAbsolute(match![1])).toBe(true);
    expect(match![1]).toBe(path.join(root, 'dist', 'index.js'));
    expect(script).toContain('if [ -z "$AGENTS_BIN" ] || [ ! -x "$AGENTS_BIN" ]; then');
    expect(script).toContain('agents: agents-cli entrypoint missing or not executable: $AGENTS_BIN');
    expect(script).toContain('exec "$AGENTS_BIN" teams "$@"');
    expect(script).not.toContain('exec agents teams "$@"');
    expect(fs.existsSync(path.join(home, '.agents', '.cache', 'shims', 'browser'))).toBe(false);
  });

  it('shims-only mode writes aliases silently without the install flow', () => {
    const home = makeTempHome();
    const root = stagePackageTree();
    const result = runPostinstall(root, home, {
      npm_config_global: undefined,
      AGENTS_INIT_SHELL: undefined,
      AGENTS_POSTINSTALL_SHIMS_ONLY: '1',
    });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe('');

    for (const name of ['teams']) {
      const script = readShim(home, name);
      expect(script).toContain(`exec "$AGENTS_BIN" ${name} "$@"`);
      expect(script).toContain(path.join(root, 'dist', 'index.js'));
    }
    expect(fs.existsSync(path.join(home, '.agents', '.cache', 'shims', 'secrets'))).toBe(false);
    expect(fs.existsSync(path.join(home, '.agents', '.cache', 'shims', 'sessions'))).toBe(false);
    expect(fs.existsSync(path.join(home, '.agents', '.cache', 'shims', 'pty'))).toBe(false);
    expect(fs.existsSync(path.join(home, '.agents', '.cache', 'shims', 'browser'))).toBe(false);
  });

  it('removes a retired standalone-CLI alias a previous install wrote, and only that (PHNX-3989/4101)', () => {
    const home = makeTempHome();
    const root = stagePackageTree();
    const shims = path.join(home, '.agents', '.cache', 'shims');
    fs.mkdirSync(shims, { recursive: true });
    const legacy = `#!/bin/sh\nAGENTS_BIN='/old/install/dist/index.js'\nexec "$AGENTS_BIN" secrets "$@"\n`;
    fs.writeFileSync(path.join(shims, 'secrets'), legacy, { mode: 0o755 });
    fs.writeFileSync(path.join(shims, 'secrets.cmd'), `@echo off\r\nnode "/old/install/dist/index.js" secrets %*\r\n`);
    fs.writeFileSync(
      path.join(shims, 'sessions'),
      `#!/bin/sh\nAGENTS_BIN='/old/install/dist/index.js'\nexec "$AGENTS_BIN" sessions "$@"\n`,
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(shims, 'pty'),
      `#!/bin/sh\nAGENTS_BIN='/old/install/dist/index.js'\nexec "$AGENTS_BIN" pty "$@"\n`,
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(shims, 'browser'),
      `#!/bin/sh\nAGENTS_BIN='/old/install/dist/index.js'\nexec "$AGENTS_BIN" browser "$@"\n`,
      { mode: 0o755 },
    );
    const foreign = path.join(shims, 'secrets-foreign');
    fs.writeFileSync(foreign, '#!/bin/sh\necho unrelated\n', { mode: 0o755 });

    const result = runPostinstall(root, home, {
      npm_config_global: undefined,
      AGENTS_INIT_SHELL: undefined,
      AGENTS_POSTINSTALL_SHIMS_ONLY: '1',
    });

    expect(result.status, result.stderr).toBe(0);
    expect(fs.existsSync(path.join(shims, 'secrets'))).toBe(false);
    expect(fs.existsSync(path.join(shims, 'secrets.cmd'))).toBe(false);
    expect(fs.existsSync(path.join(shims, 'sessions'))).toBe(false);
    expect(fs.existsSync(path.join(shims, 'pty'))).toBe(false);
    expect(fs.existsSync(path.join(shims, 'browser'))).toBe(false);
    expect(fs.existsSync(foreign)).toBe(true);
    expect(readShim(home, 'teams')).toContain('exec "$AGENTS_BIN" teams "$@"');
  });

  it("leaves a user's own `# Alias shim:` under a retired name alone", () => {
    const home = makeTempHome();
    const root = stagePackageTree();
    const shims = path.join(home, '.agents', '.cache', 'shims');
    fs.mkdirSync(shims, { recursive: true });
    const userAlias = path.join(shims, 'secrets');
    fs.writeFileSync(userAlias, `#!/bin/sh\n# Alias shim: secrets -> agents secrets\nexec agents secrets "$@"\n`, { mode: 0o755 });

    const result = runPostinstall(root, home, {
      npm_config_global: undefined,
      AGENTS_INIT_SHELL: undefined,
      AGENTS_POSTINSTALL_SHIMS_ONLY: '1',
    });

    expect(result.status, result.stderr).toBe(0);
    expect(fs.readFileSync(userAlias, 'utf-8')).toContain('# Alias shim: secrets');
  });
});

function shimTarget(home: string): string {
  const match = readShim(home, 'teams').match(/^AGENTS_BIN='([^']+)'$/m);
  expect(match).not.toBeNull();
  return match![1];
}

describe('postinstall Blood binary', () => {
  it.runIf(Boolean(HOST_TARGET))('promotes a binary that reports the package version to dist/bin/agents', () => {
    const home = makeTempHome();
    const root = stagePackageTree({ blood: '#!/bin/sh\necho 1.2.3\n' });
    const result = runPostinstall(root, home);

    expect(result.status, result.stderr).toBe(0);
    const native = path.join(root, 'dist', 'bin', 'agents');
    expect(fs.readFileSync(native, 'utf-8')).toBe('#!/bin/sh\necho 1.2.3\n');
    expect(fs.statSync(native).mode & 0o111).not.toBe(0);
    expect(shimTarget(home)).toBe(path.join(root, 'dist', 'index.js'));
  });

  it.runIf(Boolean(HOST_TARGET))('keeps the TypeScript launcher when the binary fails or reports another version', () => {
    for (const blood of ['#!/bin/sh\nexit 7\n', '#!/bin/sh\necho 9.9.9\n', 'not a program']) {
      const home = makeTempHome();
      const root = stagePackageTree({ blood });
      const result = runPostinstall(root, home);

      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toContain('failed to run');
      expect(fs.readFileSync(path.join(root, 'dist', 'bin', 'agents'), 'utf-8')).toBe(launcherText());
    }
  });

  it('puts the launcher back under ~/.agents/.cache/typescript-only', () => {
    const home = makeTempHome();
    const root = stagePackageTree({ blood: '#!/bin/sh\necho 1.2.3\n' });
    fs.writeFileSync(path.join(root, 'dist', 'bin', 'agents'), 'old', { mode: 0o755 });
    fs.mkdirSync(path.join(home, '.agents', '.cache'), { recursive: true });
    fs.writeFileSync(path.join(home, '.agents', '.cache', 'typescript-only'), '');
    const result = runPostinstall(root, home);

    expect(result.status, result.stderr).toBe(0);
    expect(fs.readFileSync(path.join(root, 'dist', 'bin', 'agents'), 'utf-8')).toBe(launcherText());
  });

  it.runIf(process.platform !== 'win32')('the shipped launcher runs dist/index.js through any chain of links', () => {
    const root = stagePackageTree();
    fs.writeFileSync(path.join(root, 'dist', 'index.js'), 'console.log(["ts", ...process.argv.slice(2)].join("|"))\n');
    const bin = makeTempDir('agents-postinstall-links-');
    fs.symlinkSync(path.join(root, 'dist', 'bin', 'agents'), path.join(bin, 'one'));
    fs.symlinkSync('one', path.join(bin, 'two'));
    const run = spawnSync(path.join(bin, 'two'), ['run', 'two words'], { encoding: 'utf-8' });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toBe('ts|run|two words\n');
  });

  it.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)(
    'exits 0 with TypeScript intact when dist/bin or HOME cannot be written',
    () => {
      const root = stagePackageTree({ blood: '#!/bin/sh\necho 1.2.3\n' });
      fs.chmodSync(path.join(root, 'dist', 'bin'), 0o555);
      const readOnlyBin = runPostinstall(root, makeTempHome());
      fs.chmodSync(path.join(root, 'dist', 'bin'), 0o755);
      expect(readOnlyBin.status, readOnlyBin.stderr).toBe(0);
      expect(readOnlyBin.stderr).toContain('could not install');
      expect(fs.readFileSync(path.join(root, 'dist', 'bin', 'agents'), 'utf-8')).toBe(launcherText());
      expect(fs.readdirSync(path.join(root, 'dist', 'bin')).filter((f) => f.startsWith('agents.'))).toEqual([]);

      const home = makeTempHome();
      fs.chmodSync(home, 0o555);
      const readOnlyHome = runPostinstall(stagePackageTree(), home);
      fs.chmodSync(home, 0o755);
      expect(readOnlyHome.status, readOnlyHome.stderr).toBe(0);
      expect(readOnlyHome.stderr).toContain("'agents' still runs the TypeScript CLI");
    },
  );

  it.runIf(Boolean(HOST_TARGET))(
    'points the package manager links at dist/bin/agents and everything else at the package manager link',
    () => {
      const home = makeTempHome();
      const prefix = makeTempDir('agents-postinstall-prefix-');
      const root = path.join(prefix, 'lib', 'node_modules', '@phnx-labs', 'agents-cli');
      fs.mkdirSync(path.dirname(root), { recursive: true });
      fs.renameSync(stagePackageTree({ blood: '#!/bin/sh\necho 1.2.3\n' }), root);
      const localBin = path.join(home, '.local', 'bin');
      const prefixBin = path.join(prefix, 'bin');
      for (const dir of [localBin, prefixBin]) fs.mkdirSync(dir, { recursive: true });
      fs.symlinkSync(path.join(root, 'dist', 'bin', 'agents'), path.join(localBin, 'agents'));
      fs.symlinkSync('../lib/node_modules/@phnx-labs/agents-cli/dist/index.js', path.join(prefixBin, 'agents'));
      fs.symlinkSync('../lib/node_modules/@phnx-labs/agents-cli/dist/index.js', path.join(prefixBin, 'ag'));
      const devTarget = path.join(prefix, 'somewhere-else', 'agents-dev');
      fs.symlinkSync(devTarget, path.join(localBin, 'ag'));

      const agentsBin = path.join(root, 'dist', 'bin', 'agents');
      const env = { CI: undefined, AGENTS_NO_HEAL: '1' };
      const result = runPostinstall(root, home, env);
      expect(result.status, result.stderr).toBe(0);
      expect(fs.readlinkSync(path.join(prefixBin, 'agents'))).toBe(agentsBin);
      expect(fs.readlinkSync(path.join(prefixBin, 'ag'))).toBe(agentsBin);
      expect(fs.readlinkSync(path.join(localBin, 'agents'))).toBe(path.join(prefixBin, 'agents'));
      expect(fs.readlinkSync(path.join(localBin, 'ag'))).toBe(devTarget);
      expect(shimTarget(home)).toBe(path.join(prefixBin, 'agents'));

      fs.writeFileSync(path.join(root, 'dist', 'bin', `agents-${HOST_TARGET}`), '#!/bin/sh\nexit 1\n');
      const upgrade = runPostinstall(root, home, { ...env, AGENTS_POSTINSTALL_SHIMS_ONLY: '1' });
      expect(upgrade.status, upgrade.stderr).toBe(0);
      expect(fs.readFileSync(agentsBin, 'utf-8')).toBe(launcherText());
      expect(fs.readlinkSync(path.join(prefixBin, 'agents'))).toBe(agentsBin);
      expect(fs.readlinkSync(path.join(localBin, 'agents'))).toBe(path.join(prefixBin, 'agents'));
    },
  );

  it.runIf(Boolean(HOST_TARGET)).each([
    ['is ~/.local', false],
    ['is reached through a symlinked ~/.local', true],
  ])('never links agents or ag to itself when the npm prefix %s', (_name, symlinked) => {
    const home = makeTempHome();
    const prefix = path.join(home, '.local');
    if (symlinked) {
      const realPrefix = makeTempDir('agents-postinstall-real-prefix-');
      fs.symlinkSync(realPrefix, prefix);
    }
    const root = path.join(prefix, 'lib', 'node_modules', '@phnx-labs', 'agents-cli');
    fs.mkdirSync(path.dirname(root), { recursive: true });
    fs.renameSync(stagePackageTree({ blood: '#!/bin/sh\necho 1.2.3\n' }), root);
    const bin = path.join(prefix, 'bin');
    const agentsBin = fs.realpathSync(path.join(root, 'dist', 'bin', 'agents'));
    const npmLinks = () => {
      fs.mkdirSync(bin, { recursive: true });
      for (const name of ['agents', 'ag']) {
        fs.rmSync(path.join(bin, name), { force: true });
        fs.symlinkSync('../lib/node_modules/@phnx-labs/agents-cli/dist/index.js', path.join(bin, name));
      }
    };
    const env = { CI: undefined, AGENTS_NO_HEAL: '1' };

    for (const step of ['first install', 'reinstall']) {
      npmLinks();
      const result = runPostinstall(root, home, env);
      expect(result.status, `${step}: ${result.stderr}`).toBe(0);
      for (const name of ['agents', 'ag']) {
        expect(fs.realpathSync(path.join(bin, name)), `${step}: ${name}`).toBe(agentsBin);
      }
      const shim = shimTarget(home);
      expect(fs.realpathSync(shim), `${step}: teams shim`).toBe(agentsBin);
      fs.accessSync(shim, fs.constants.X_OK);
    }
  });
});

function stageDaemonHealStubs(
  root: string,
  opts: { wasRunning?: boolean; enabled?: boolean } = {},
): void {
  const lib = path.join(root, 'dist', 'lib');
  fs.mkdirSync(path.join(lib, 'platform'), { recursive: true });
  fs.writeFileSync(
    path.join(lib, 'platform', 'posixpath.js'),
    [
      'export function localBinDir() { return "/tmp"; }',
      'export function ensureLocalBinSymlink() { return { created: false }; }',
      'export function loginShellResolves() { return true; }',
      'export function dirOnLoginPath() { return true; }',
      '',
    ].join('\n'),
  );
  const running = opts.wasRunning ? 'true' : 'false';
  const enabled = opts.enabled === false ? 'false' : 'true';
  fs.writeFileSync(
    path.join(lib, 'device-config.js'),
    [
      `export function isDaemonEnabled() { return ${enabled}; }`,
      '',
    ].join('\n'),
  );
  fs.mkdirSync(path.join(lib, 'daemon'), { recursive: true });
  fs.writeFileSync(
    path.join(lib, 'daemon', 'daemon.js'),
    [
      "import * as fs from 'fs';",
      'let stopped = false;',
      `export function isDaemonRunning() { return stopped ? false : ${running}; }`,
      'export function stopDaemon() {',
      '  stopped = true;',
      '  const m = process.env.AGENTS_POSTINSTALL_DAEMON_MARKER;',
      "  if (m) fs.appendFileSync(m, 'stop\\n');",
      '  return true;',
      '}',
      'export function startDaemon(bin) {',
      '  const m = process.env.AGENTS_POSTINSTALL_DAEMON_MARKER;',
      "  if (m) fs.appendFileSync(m, 'start:' + bin + '\\n');",
      "  return { pid: 42, method: 'detached' };",
      '}',
      '',
    ].join('\n'),
  );
}

describe('postinstall always-on daemon heal', () => {
  it.runIf(process.platform === 'darwin' || process.platform === 'linux')(
    'starts the daemon on a cold install (not already running)',
    () => {
      const home = makeTempHome();
      const root = stagePackageTree();
      stageDaemonHealStubs(root, { wasRunning: false });
      const marker = path.join(home, 'daemon-marker.txt');
      const result = runPostinstall(root, home, {
        CI: undefined,
        AGENTS_NO_HEAL: undefined,
        AGENTS_POSTINSTALL_DAEMON_MARKER: marker,
      });

      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain('Started the always-on agents daemon');
      const log = fs.readFileSync(marker, 'utf-8');
      expect(log).toContain('start:');
      expect(log).not.toContain('stop');
      expect(log).toContain(path.join(root, 'dist', 'index.js'));
    },
  );

  it.runIf(process.platform === 'darwin' || process.platform === 'linux')(
    'stops then restarts when the daemon was already running',
    () => {
      const home = makeTempHome();
      const root = stagePackageTree();
      stageDaemonHealStubs(root, { wasRunning: true });
      const marker = path.join(home, 'daemon-marker.txt');
      const result = runPostinstall(root, home, {
        CI: undefined,
        AGENTS_NO_HEAL: undefined,
        AGENTS_POSTINSTALL_DAEMON_MARKER: marker,
      });

      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain('Restarted the agents daemon onto this version');
      const log = fs.readFileSync(marker, 'utf-8').trim().split('\n');
      expect(log[0]).toBe('stop');
      expect(log[1]).toMatch(/^start:/);
    },
  );

  it.runIf(process.platform === 'darwin' || process.platform === 'linux')(
    'skips daemon heal when AGENTS_NO_HEAL=1',
    () => {
      const home = makeTempHome();
      const root = stagePackageTree();
      stageDaemonHealStubs(root, { wasRunning: false });
      const marker = path.join(home, 'daemon-marker.txt');
      const result = runPostinstall(root, home, {
        CI: undefined,
        AGENTS_NO_HEAL: '1',
        AGENTS_POSTINSTALL_DAEMON_MARKER: marker,
      });

      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).not.toContain('always-on agents daemon');
      expect(fs.existsSync(marker)).toBe(false);
    },
  );

  it.runIf(process.platform === 'darwin' || process.platform === 'linux')(
    'does not cold-start when daemon.enabled=false',
    () => {
      const home = makeTempHome();
      const root = stagePackageTree();
      stageDaemonHealStubs(root, { wasRunning: false, enabled: false });
      const marker = path.join(home, 'daemon-marker.txt');
      const result = runPostinstall(root, home, {
        CI: undefined,
        AGENTS_NO_HEAL: undefined,
        AGENTS_POSTINSTALL_DAEMON_MARKER: marker,
      });

      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).not.toContain('Started the always-on agents daemon');
      expect(fs.existsSync(marker)).toBe(false);
    },
  );

  it.runIf(process.platform === 'darwin' || process.platform === 'linux')(
    'stops and leaves down when already running under daemon.enabled=false',
    () => {
      const home = makeTempHome();
      const root = stagePackageTree();
      stageDaemonHealStubs(root, { wasRunning: true, enabled: false });
      const marker = path.join(home, 'daemon-marker.txt');
      const result = runPostinstall(root, home, {
        CI: undefined,
        AGENTS_NO_HEAL: undefined,
        AGENTS_POSTINSTALL_DAEMON_MARKER: marker,
      });

      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain('daemon.enabled=false — not restarted');
      const log = fs.readFileSync(marker, 'utf-8').trim().split('\n');
      expect(log).toEqual(['stop']);
    },
  );
});
