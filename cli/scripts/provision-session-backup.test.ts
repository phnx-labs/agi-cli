import { describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import * as path from 'path';

const SCRIPT = path.resolve(__dirname, 'provision-session-backup.ts');

function run(args: string[]) {
  return spawnSync('bun', [SCRIPT, ...args], { encoding: 'utf-8', input: '', timeout: 30_000 });
}

describe('provision-session-backup: the operator path that replaced agents setup session-backup', () => {
  it('prints its usage with the managed defaults', () => {
    const r = run(['--help']);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('secrets exec cloudflare -- bun cli/scripts/provision-session-backup.ts');
    expect(r.stdout).toContain('--domain <host>');
  });

  it('fails loud before any Cloudflare call when no account id is known', () => {
    const r = run(['--token', 'not-a-real-token']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('A Cloudflare account id is required');
  });
});
