import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import {
  buildRemoteMkdirInvocation,
  buildScpInvocation,
  looksLikeSshCopyInvocation,
  measureLocalBytes,
  normalizeScpLocalPath,
  parseCopyEndpoint,
  parseCopyTimeoutSec,
  parseSshCopyArgs,
  planSshCopy,
  remoteParentDir,
} from './ssh-copy.js';
import type { DeviceProfile } from './devices/registry.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const INDEX = path.join(REPO_ROOT, 'src', 'index.ts');

let testHome = '';

afterEach(() => {
  if (testHome) fs.rmSync(testHome, { recursive: true, force: true });
  testHome = '';
});

function guardedHome(): string {
  testHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-ssh-cp-'));
  const systemDir = path.join(testHome, '.agents', '.system');
  fs.mkdirSync(path.join(systemDir, '.git'), { recursive: true });
  fs.writeFileSync(
    path.join(systemDir, '.update-check'),
    JSON.stringify({ lastCheck: 4102444800000, latestVersion: '0.0.0' }),
  );
  return testHome;
}

function runCli(args: string[], extraEnv: Record<string, string> = {}) {
  const r = spawnSync('bun', [INDEX, ...args], {
    encoding: 'utf-8',
    env: {
      ...process.env,
      HOME: testHome,
      USERPROFILE: testHome,
      AGENTS_NO_UPDATE_CHECK: '1',
      AGENTS_NO_USAGE_TRACK: '1',
      ...extraEnv,
    },
  });
  return { stdout: r.stdout ?? '', stderr: r.stderr ?? '', status: r.status };
}

function sampleDevice(overrides: Partial<DeviceProfile> = {}): DeviceProfile {
  return {
    name: 'yosemite-s0',
    platform: 'linux',
    shell: 'posix',
    user: 'muqsit',
    address: { dnsName: 'yosemite-s0.tail.ts.net', via: 'manual' },
    auth: { method: 'key', identityFile: '/home/u/.ssh/id_ed25519' },
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:00:00.000Z',
    ...overrides,
  };
}

describe('ssh-copy parsing & planning', () => {
  it('parses flags before, between, and after endpoints', () => {
    expect(parseSshCopyArgs(['--mkdir', '-r', '--timeout', '45', '--json', './a b.txt', 'zion:~/out/a b.txt'])).toEqual({
      src: './a b.txt',
      dst: 'zion:~/out/a b.txt',
      mkdir: true,
      recursive: true,
      timeoutSec: 45,
      json: true,
      help: false,
    });
    expect(parseSshCopyArgs(['zion:~/in.txt', '/tmp/in.txt', '--timeout=90'])).toMatchObject({
      src: 'zion:~/in.txt',
      dst: '/tmp/in.txt',
      timeoutSec: 90,
      mkdir: false,
      recursive: false,
    });
  });

  it('rejects bad timeouts, unknown flags, and wrong positional counts', () => {
    expect(() => parseCopyTimeoutSec('0')).toThrow();
    expect(() => parseCopyTimeoutSec('3601')).toThrow();
    expect(() => parseCopyTimeoutSec('12s')).toThrow();
    expect(() => parseSshCopyArgs(['--bogus', './a', 'zion:~/b'])).toThrow(/Unknown option/);
    expect(() => parseSshCopyArgs(['./only-one'])).toThrow(/Usage: agents ssh cp/);
  });

  it('distinguishes remote endpoints from local paths and Windows drives', () => {
    expect(parseCopyEndpoint('zion:~/Screenshots/CleanShot 2026.png')).toEqual({
      kind: 'remote',
      device: 'zion',
      path: '~/Screenshots/CleanShot 2026.png',
    });
    expect(parseCopyEndpoint('C:\\Users\\muqsit\\file.txt')).toEqual({
      kind: 'local',
      path: 'C:\\Users\\muqsit\\file.txt',
    });
    expect(parseCopyEndpoint('D:/work/report.html')).toEqual({
      kind: 'local',
      path: 'D:/work/report.html',
    });
    expect(() => parseCopyEndpoint('zion:')).toThrow(/missing a path/);
  });

  it('plans uploads and downloads and refuses two-remote or local-only copies', () => {
    expect(planSshCopy('./out.html', 'yosemite-s0:~/artifacts/out.html')).toEqual({
      direction: 'upload',
      deviceSpec: 'yosemite-s0',
      localPath: './out.html',
      remotePath: '~/artifacts/out.html',
    });
    expect(planSshCopy('zion:~/clip.png', '/tmp/clip.png')).toEqual({
      direction: 'download',
      deviceSpec: 'zion',
      localPath: '/tmp/clip.png',
      remotePath: '~/clip.png',
    });
    expect(() => planSshCopy('zion:~/a', 'yosemite-s0:~/b')).toThrow(/two remote devices/);
    expect(() => planSshCopy('./a', './b')).toThrow(/must be remote/);
    expect(looksLikeSshCopyInvocation(['./a', 'zion:~/b'])).toBe(true);
    expect(looksLikeSshCopyInvocation(['uptime'])).toBe(false);
  });
});

describe('ssh-copy command builders', () => {
  it('computes remote parent directories including trailing-slash dirs and builds safe POSIX/PowerShell mkdir invocations', () => {
    expect(remoteParentDir('~/artifacts/my dir/out.html', 'posix')).toBe('~/artifacts/my dir');
    expect(remoteParentDir('~/newdir/', 'posix')).toBe('~/newdir');
    expect(remoteParentDir('~/a/b/', 'posix')).toBe('~/a/b');
    expect(remoteParentDir('/tmp/out.html', 'posix')).toBe('/tmp');
    expect(remoteParentDir('~/out.html', 'posix')).toBeNull();
    expect(remoteParentDir('C:\\Users\\me\\sub dir\\a.txt', 'powershell')).toBe('C:\\Users\\me\\sub dir');
    expect(remoteParentDir('C:\\Users\\me\\newdir\\', 'powershell')).toBe('C:\\Users\\me\\newdir');
    expect(remoteParentDir('C:\\file.txt', 'powershell')).toBeNull();
    expect(remoteParentDir('C:\\', 'powershell')).toBeNull();

    const posixHome = buildRemoteMkdirInvocation(sampleDevice(), '~/my dir/sub/out.html', '/tmp/askpass.sh');
    expect(posixHome).not.toBeNull();
    expect(posixHome!.args.at(-1)).toContain('mkdir -p -- "$HOME/$1"');
    expect(posixHome!.args.at(-1)).toContain("'my dir/sub'");

    const posixAbs = buildRemoteMkdirInvocation(sampleDevice(), '/var/tmp/a b/out.html', '/tmp/askpass.sh');
    expect(posixAbs!.args.at(-1)).toContain("mkdir -p -- '/var/tmp/a b'");

    const winDev = sampleDevice({ name: 'winbox', platform: 'windows', shell: 'powershell' });
    const winInv = buildRemoteMkdirInvocation(winDev, '~/sub dir/out.html', '/tmp/askpass.sh');
    expect(winInv).not.toBeNull();
    expect(winInv!.args.at(-1)).toContain('-EncodedCommand');
  });

  it('prefixes relative local paths containing a colon before any slash so scp never treats them as hosts', () => {
    expect(normalizeScpLocalPath('Screenshot 2026-12-30 at 12:34:56.png')).toBe('./Screenshot 2026-12-30 at 12:34:56.png');
    expect(normalizeScpLocalPath('/tmp/Screenshot 12:34.png')).toBe('/tmp/Screenshot 12:34.png');
    expect(normalizeScpLocalPath('./dir/a:b.png')).toBe('./dir/a:b.png');
    expect(normalizeScpLocalPath('C:\\Users\\me\\a.txt')).toBe('C:\\Users\\me\\a.txt');

    const colonInv = buildScpInvocation(
      sampleDevice(),
      'Screenshot 2026-12-30 at 12:34:56.png',
      '/tmp/shot.png',
      'upload',
      '/tmp/askpass.sh',
      {},
      { multiplex: false },
    );
    expect(colonInv.args.slice(-3)).toEqual([
      '--',
      './Screenshot 2026-12-30 at 12:34:56.png',
      'muqsit@yosemite-s0.tail.ts.net:/tmp/shot.png',
    ]);
  });

  it('builds scp invocations with key auth or askpass env without leaking secrets into argv', () => {
    const keyInv = buildScpInvocation(
      sampleDevice(),
      '/tmp/local file.txt',
      '~/remote dir/file.txt',
      'upload',
      '/tmp/askpass.sh',
      { pinned: false },
      { recursive: true, multiplex: false },
    );
    expect(keyInv.args).toContain('-r');
    expect(keyInv.args).toContain('BatchMode=yes');
    expect(keyInv.args).toContain('/home/u/.ssh/id_ed25519');
    expect(keyInv.args.slice(-3)).toEqual(['--', '/tmp/local file.txt', 'muqsit@yosemite-s0.tail.ts.net:~/remote dir/file.txt']);
    expect(keyInv.env).toEqual({});

    const pwDev = sampleDevice({ auth: { method: 'password', bundle: 'fleet-pw', bundleKey: 'ssh_pass' } });
    const pwInv = buildScpInvocation(pwDev, '/tmp/out.txt', '/tmp/in.txt', 'download', '/tmp/askpass.sh', {}, { multiplex: false });
    expect(pwInv.env).toEqual({
      SSH_ASKPASS: '/tmp/askpass.sh',
      SSH_ASKPASS_REQUIRE: 'force',
      AGENTS_SSH_BUNDLE: 'fleet-pw',
      AGENTS_SSH_KEY: 'ssh_pass',
    });
    expect(pwInv.args.join(' ')).not.toContain('fleet-pw');
    expect(pwInv.args.slice(-3)).toEqual(['--', 'muqsit@yosemite-s0.tail.ts.net:/tmp/in.txt', '/tmp/out.txt']);
  });

  it('measures local file and directory byte sizes accurately', () => {
    const home = guardedHome();
    const dir = path.join(home, 'bundle');
    fs.mkdirSync(path.join(dir, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'a.txt'), 'hello');
    fs.writeFileSync(path.join(dir, 'nested', 'b.txt'), 'world!');
    expect(measureLocalBytes(path.join(dir, 'a.txt'))).toBe(5);
    expect(measureLocalBytes(dir)).toBe(11);
  });
});

describe('agents ssh cp CLI surface', () => {
  it('prints help, enforces validations, refuses self-copy, and hints on a device literally named cp', () => {
    const home = guardedHome();
    const env = { AGENTS_SYNC_MACHINE_ID: 'this-worker' };

    const help = runCli(['ssh', '--help'], env);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('agents ssh cp');

    const cpHelp = runCli(['ssh', 'cp', '--help'], env);
    expect(cpHelp.status).toBe(0);
    expect(cpHelp.stdout).toContain('Usage: agents ssh cp <src> <dst> [options]');
    expect(cpHelp.stdout).toContain('--mkdir');

    const usage = runCli(['ssh', 'cp'], env);
    expect(usage.status).toBe(1);
    expect(usage.stderr).toContain('Usage: agents ssh cp <src> <dst>');

    const waitErr = runCli(['projects', 'prs', 'list', '--wait'], env);
    expect(waitErr.status).toBe(1);
    expect(waitErr.stderr).toContain('--wait polls one PR');

    const ffErr = runCli(['projects', 'prs', 'list', '--fail-fast'], env);
    expect(ffErr.status).toBe(1);
    expect(ffErr.stderr).toContain('--fail-fast and --timeout require --wait');

    const twoRemote = runCli(['ssh', 'cp', 'boxA:/a', 'boxB:/b'], env);
    expect(twoRemote.status).toBe(1);
    expect(twoRemote.stderr).toContain('two remote devices');

    const regSelf = runCli(['devices', 'register', 'this-worker', 'me@this-worker.internal', '--platform', 'linux'], env);
    expect(regSelf.status, regSelf.stderr).toBe(0);
    const localFile = path.join(home, 'sample.txt');
    fs.writeFileSync(localFile, 'hi');
    const selfCopy = runCli(['ssh', 'cp', localFile, 'this-worker:/tmp/sample.txt'], env);
    expect(selfCopy.status).toBe(1);
    expect(selfCopy.stderr).toContain('Refusing to copy to this machine');

    const regRemote = runCli(['devices', 'register', 'peer-box', 'me@peer-box.internal', '--platform', 'linux'], env);
    expect(regRemote.status, regRemote.stderr).toBe(0);
    const missing = runCli(['ssh', 'cp', path.join(home, 'nope.txt'), 'peer-box:/tmp/nope.txt'], env);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain('Local source does not exist');

    const leadingDash = runCli(['ssh', 'cp', '--', '-leading.txt', 'peer-box:/tmp/out.txt'], env);
    expect(leadingDash.status).toBe(1);
    expect(leadingDash.stderr).toContain('Local source does not exist: -leading.txt');

    const subDir = path.join(home, 'folder');
    fs.mkdirSync(subDir);
    const noRec = runCli(['ssh', 'cp', subDir, 'peer-box:/tmp/folder'], env);
    expect(noRec.status).toBe(1);
    expect(noRec.stderr).toContain('-r/--recursive');

    const regCp = runCli(['devices', 'register', 'cp', 'me@cp-host.internal', '--platform', 'linux'], env);
    expect(regCp.status, regCp.stderr).toBe(0);
    const collision = runCli(['ssh', 'cp', 'uptime'], env);
    expect(collision.status).toBe(1);
    expect(collision.stderr).toContain("Device 'cp' collides with 'agents ssh cp'");
  });
});
