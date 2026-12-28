import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SCRIPT = path.resolve(__dirname, 'release-install-smoke.sh');
const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const describeUnix = process.platform === 'win32' ? describe.skip : describe;

const TARGETS = ['macos-arm64', 'linux-x64', 'linux-arm64'];
const HANDS_OFF = '#!/bin/sh\nif [ "$1" = --version ]; then echo 9.9.9-smoke; else exec node "$(dirname "$0")/../index.js" "$@"; fi\n';

function packFixture(blood: Record<string, string>, launcher = true): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rel-smoke-pkg-'));
  temps.push(dir);
  fs.mkdirSync(path.join(dir, 'dist', 'bin'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.copyFileSync(path.resolve(__dirname, 'postinstall.js'), path.join(dir, 'scripts', 'postinstall.js'));
  fs.copyFileSync(path.resolve(__dirname, 'agents-launcher.sh'), path.join(dir, 'scripts', 'agents-launcher.sh'));
  if (launcher) fs.copyFileSync(path.resolve(__dirname, 'agents-launcher.sh'), path.join(dir, 'dist', 'bin', 'agents'));
  fs.writeFileSync(
    path.join(dir, 'dist', 'index.js'),
    '#!/usr/bin/env node\nconsole.log(process.argv[2] === "--help" ? "Usage: agents" : "9.9.9-smoke");\n',
    { mode: 0o755 },
  );
  for (const [target, body] of Object.entries(blood)) {
    fs.writeFileSync(path.join(dir, 'dist', 'bin', `agents-${target}`), body, { mode: 0o755 });
  }
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: '@phnx-labs/agents-cli',
      version: '9.9.9-smoke',
      type: 'module',
      bin: { agents: 'dist/index.js' },
      files: ['dist', 'scripts'],
    }),
  );
  const pack = spawnSync('npm', ['pack', '--json'], { cwd: dir, encoding: 'utf-8' });
  expect(pack.status, pack.stderr).toBe(0);
  return path.join(dir, (JSON.parse(pack.stdout) as Array<{ filename: string }>)[0].filename);
}

function smoke(tgz: string) {
  const run = spawnSync('bash', [SCRIPT, tgz, '9.9.9-smoke'], { encoding: 'utf-8' });
  return { status: run.status, out: `${run.stdout}${run.stderr}` };
}

const supportedHost = ['darwin-arm64', 'linux-x64', 'linux-arm64'].includes(`${process.platform}-${process.arch}`);

describeUnix('release-install-smoke.sh', () => {
  it('installs a real npm tarball, promotes this platform\'s Blood binary, and checks it hands off to TypeScript', () => {
    const run = smoke(packFixture(Object.fromEntries(TARGETS.map((t) => [t, HANDS_OFF]))));
    expect(run.status, run.out).toBe(0);
    expect(run.out).toContain('9.9.9-smoke');
    if (supportedHost) expect(run.out).toContain('--help handed to TypeScript');
  });

  it('refuses a tarball without the dist/bin/agents launcher', () => {
    const run = smoke(packFixture(Object.fromEntries(TARGETS.map((t) => [t, HANDS_OFF])), false));
    expect(run.status).not.toBe(0);
    expect(run.out).toContain('carries no launcher at package/dist/bin/agents');
  });

  it('refuses a tarball that is missing a Blood binary', () => {
    const run = smoke(packFixture({ 'macos-arm64': HANDS_OFF, 'linux-x64': HANDS_OFF }));
    expect(run.status).not.toBe(0);
    expect(run.out).toContain('carries no Blood binary for linux-arm64');
  });

  it.runIf(supportedHost)('refuses a Blood binary that does not hand an unported command to TypeScript', () => {
    const keeps = '#!/bin/sh\necho 9.9.9-smoke\n';
    const run = smoke(packFixture(Object.fromEntries(TARGETS.map((t) => [t, keeps]))));
    expect(run.status).not.toBe(0);
    expect(run.out).toContain("--help differs from TypeScript's");
  });

  it.runIf(supportedHost)('refuses a Blood binary that reports another version', () => {
    const wrong = '#!/bin/sh\necho 1.0.0\n';
    const run = smoke(packFixture(Object.fromEntries(TARGETS.map((t) => [t, wrong]))));
    expect(run.status).not.toBe(0);
    expect(run.out).toMatch(/is not the (macos-arm64|linux-x64|linux-arm64) Blood binary/);
  });

  it('fails closed when the tarball is missing', () => {
    const run = spawnSync('bash', [SCRIPT, '/no/such/file.tgz'], { encoding: 'utf-8' });
    expect(run.status).not.toBe(0);
    expect(`${run.stdout}${run.stderr}`).toContain('tarball not found');
  });
});
