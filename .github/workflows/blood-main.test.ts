import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const workflow = Bun.YAML.parse(readFileSync(join(import.meta.dir, 'blood-main.yml'), 'utf8')) as any;
const steps = (job: string) => workflow.jobs[job].steps as Array<Record<string, any>>;

describe('Blood binaries workflow', () => {
  test('runs on main when blood/, the TypeScript its check compares against, or its publisher changes, and never on a pull request', () => {
    expect(workflow.on.push.branches).toEqual(['main']);
    expect(workflow.on.push.paths).toContain('blood/**');
    expect(workflow.on.push.paths).toContain('cli/src/**');
    expect(workflow.on.push.paths).toContain('cli/bun.lock');
    expect(workflow.on.push.paths).toContain('cli/scripts/release-blood.sh');
    expect(workflow.on.push.paths).toContain('.github/workflows/blood-main.yml');
    expect(workflow.on.pull_request).toBeUndefined();
    expect(workflow.concurrency['cancel-in-progress']).toBe(false);
  });

  test('builds all three targets each on its own platform, read-only', () => {
    expect(workflow.permissions).toBeUndefined();
    expect(workflow.jobs.plan.permissions).toEqual({ contents: 'read' });
    expect(workflow.jobs.build.permissions).toEqual({ contents: 'read' });
    expect(workflow.jobs.build.if).toBe("needs.plan.outputs.build == 'true'");
    const targets = workflow.jobs.build.strategy.matrix.include.map((m: { target: string }) => m.target);
    expect(targets.sort()).toEqual(['linux-arm64', 'linux-x64', 'macos-arm64']);
    const run = steps('build').map((s) => s.run ?? '').join('\n');
    expect(run).toContain('blood/scripts/build.sh');
    expect(run).toContain('blood/scripts/verify.sh');
  });

  test('every target passes the full Blood check before anything is published', () => {
    const names = steps('build').map((s) => s.name ?? '');
    const check = names.indexOf('Run the Blood checks on this platform');
    expect(check).toBeGreaterThan(-1);
    expect(check).toBeLessThan(names.indexOf('Build and check the binary on its own platform'));
    expect(steps('build')[check].run).toContain('blood/scripts/check.sh');
    expect(workflow.jobs.build.strategy['fail-fast']).toBe(true);
    expect(workflow.jobs.publish.needs).toContain('build');
    expect(workflow.jobs.publish.if).toBe("github.ref == 'refs/heads/main'");
  });

  test('only the main-branch publish job can write, and it publishes through release-blood.sh', () => {
    expect(workflow.jobs.publish.permissions).toEqual({ contents: 'write' });
    expect(workflow.jobs.publish.if).toBe("github.ref == 'refs/heads/main'");
    expect(workflow.jobs.publish.needs).toEqual(['plan', 'build']);
    const run = steps('publish').map((s) => s.run ?? '').join('\n');
    expect(run).toContain('cli/scripts/release-blood.sh publish');
    expect(run.indexOf('release-blood.sh prune')).toBeGreaterThan(run.indexOf('release-blood.sh publish'));
    expect(steps('publish')[0].with['fetch-depth']).toBe(0);
  });

  test('pins every action by commit SHA and keeps credentials out of the checkout', () => {
    for (const job of Object.keys(workflow.jobs)) {
      for (const step of steps(job)) {
        if (!step.uses) continue;
        expect(step.uses).toMatch(/@[0-9a-f]{40}$/);
        if (step.uses.startsWith('actions/checkout@')) expect(step.with['persist-credentials']).toBe(false);
      }
    }
  });
});
