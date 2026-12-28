import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const TESTS_YML = readFileSync(join(import.meta.dir, 'tests.yml'), 'utf8');

describe('tests.yml required Linux gate', () => {
  test('keeps a single job named test as the required check', () => {
    expect(TESTS_YML).toMatch(/^  test:\s*$/m);
    expect(TESTS_YML).not.toMatch(/^  cli-test-shard:\s*$/m);
    expect(TESTS_YML).not.toMatch(/^  cli-preflight:\s*$/m);
    expect(TESTS_YML).not.toMatch(/^  cli-docs:\s*$/m);
    expect(TESTS_YML).not.toMatch(/^  scope:\s*$/m);
    expect(TESTS_YML).not.toMatch(/shard: \[1, 2, 3\]/);
  });

  test('Windows is not on the required path', () => {
    expect(TESTS_YML).not.toMatch(/needs: \[.*windows/);
    expect(TESTS_YML).toMatch(/if: github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'/);
    expect(TESTS_YML).toMatch(/continue-on-error: true/);
  });

  test('the Linux job plans with ci-scope and enforces the selected budget', () => {
    expect(TESTS_YML).toContain('bun scripts/ci-scope.ts');
    expect(TESTS_YML).toContain('--fail-unmapped');
    expect(TESTS_YML).toContain('--validate-manifest');
    expect(TESTS_YML).toContain('impact-proof-');
    expect(TESTS_YML).not.toContain('--deadline-sec');
  });

  test('the comment ratchet scans the checked-out merge tree before proof reuse', () => {
    expect(TESTS_YML).toContain('bun scripts/comment-lines.ts --check --base "$(git rev-parse HEAD^1)"');
    expect(TESTS_YML.indexOf('- name: Enforce the exact comment-line ratchet')).toBeLessThan(
      TESTS_YML.indexOf('- name: Restore exact-tree proof'),
    );
  });

  test('fork code stays on GitHub-hosted runners', () => {
    expect(TESTS_YML).toMatch(/runs-on: ubuntu-latest/);
    expect(TESTS_YML).not.toMatch(/runs-on: \[self-hosted/);
    expect(TESTS_YML).not.toMatch(/phnx-trusted/);
  });
});

describe('dependency cache on the required check (R1)', () => {
  const cacheBlock = TESTS_YML.slice(
    TESTS_YML.indexOf('- name: Restore dependencies'),
    TESTS_YML.indexOf('- name: Guard public artifacts'),
  );

  test('the required job restores dependencies from cache', () => {
    expect(TESTS_YML).toContain('- name: Restore dependencies');
    expect(cacheBlock).toContain('uses: actions/cache@');
  });

  test('keys on the toolchain, because a cached native addon is Node-ABI-specific', () => {
    expect(cacheBlock).toContain('steps.toolchain.outputs.fp');
    expect(TESTS_YML).toContain('fp=$(node -v)-$(bun -v)');
  });

  test('keys on EVERY lockfile whose node_modules it caches', () => {
    expect(cacheBlock).toContain("hashFiles('cli/bun.lock', 'packages/session-tracker/bun.lock')");
    expect(cacheBlock).toContain('runner.os');
  });

  test('has NO restore-keys, so a partial restore cannot layer onto another lockfile', () => {
    expect(cacheBlock).not.toContain('restore-keys');
  });

  test('covers every directory installCommandsForPlan installs into', () => {
    expect(cacheBlock).toContain('cli/node_modules');
    expect(cacheBlock).toContain('packages/session-tracker/node_modules');
    expect(cacheBlock).toContain('~/.bun/install/cache');
  });

  test('a push-to-main job warms the cache, or PRs can never hit it', () => {
    expect(TESTS_YML).toContain('warm-dep-cache:');
    const warm = TESTS_YML.slice(TESTS_YML.indexOf('warm-dep-cache:'), TESTS_YML.indexOf('  windows:'));
    expect(warm).toContain("github.event_name == 'push' && github.ref == 'refs/heads/main'");
  });

  test('the warm job uses the IDENTICAL key and paths, or it warms nothing usable', () => {
    const warm = TESTS_YML.slice(TESTS_YML.indexOf('warm-dep-cache:'), TESTS_YML.indexOf('  windows:'));
    const keyLine = "key: bun-deps-${{ runner.os }}-${{ steps.toolchain.outputs.fp }}-${{ hashFiles('cli/bun.lock', 'packages/session-tracker/bun.lock') }}";
    expect(cacheBlock).toContain(keyLine);
    expect(warm).toContain(keyLine);
    for (const dir of ['~/.bun/install/cache', 'cli/node_modules', 'packages/session-tracker/node_modules']) {
      expect(warm).toContain(dir);
    }
  });

  test('the warm job is NOT on the required check identity', () => {
    const warm = TESTS_YML.slice(TESTS_YML.indexOf('warm-dep-cache:'), TESTS_YML.indexOf('  windows:'));
    expect(warm).not.toContain('pull_request');
  });

  test('restores BEFORE the step that installs, or it saves nothing', () => {
    expect(TESTS_YML.indexOf('- name: Restore dependencies'))
      .toBeLessThan(TESTS_YML.indexOf('- name: Selected proof'));
  });
});

describe('Blood toolchain cache on the required check (R1)', () => {
  const workflow = Bun.YAML.parse(TESTS_YML) as any;
  const step = (job: string, name: string) =>
    workflow.jobs[job].steps.find((s: { name?: string }) => s.name === name);
  const key = "blood-toolchain-${{ runner.os }}-${{ runner.arch }}-${{ hashFiles('blood/scripts/toolchain.sh', 'blood/package.lock') }}";

  test('restores only when the plan selected the Blood check, keyed on the pin', () => {
    const restore = step('test', 'Restore the Blood toolchain');
    expect(restore.if).toBe("steps.plan.outputs.blood == 'true' && steps.reuse.outputs.reused != 'true'");
    expect(restore.with.key).toBe(key);
    expect(restore.with['restore-keys']).toBeUndefined();
  });

  test('main warms the same key without downloading it when it already exists', () => {
    const warm = step('warm-dep-cache', 'Restore the Blood toolchain');
    expect(warm.with.key).toBe(key);
    expect(warm.with.path).toBe(step('test', 'Restore the Blood toolchain').with.path);
    expect(warm.with['lookup-only']).toBe(true);
  });
});

describe('Blood on macOS after merge', () => {
  const mac = Bun.YAML.parse(readFileSync(join(import.meta.dir, 'blood-macos.yml'), 'utf8')) as any;

  test('runs on main pushes, never on a pull request, and is not part of the required check', () => {
    expect(mac.on.push.branches).toEqual(['main']);
    expect(mac.on.pull_request).toBeUndefined();
    expect(TESTS_YML).not.toContain('blood-macos');
  });

  test('plans on Linux with ci-scope and runs check.sh on an arm64 Mac only when Blood is selected', () => {
    expect(mac.jobs.plan['runs-on']).toBe('ubuntu-latest');
    expect(mac.jobs.plan.steps.map((s: { run?: string }) => s.run ?? '').join('\n')).toContain('bun scripts/ci-scope.ts');
    expect(mac.jobs.check['runs-on']).toBe('macos-15');
    expect(mac.jobs.check.if).toBe("needs.plan.outputs.blood == 'true'");
    expect(mac.jobs.check.steps.map((s: { run?: string }) => s.run ?? '')).toContain('blood/scripts/check.sh');
    for (const job of ['plan', 'check']) expect(mac.jobs[job].permissions).toEqual({ contents: 'read' });
  });
});
