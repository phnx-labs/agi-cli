import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const source = readFileSync(join(import.meta.dir, 'release.yml'), 'utf8');
const workflow = Bun.YAML.parse(source) as any;

describe('release workflow security boundary', () => {
  test('has one publishing job and no pull-request entry point', () => {
    expect(workflow.on.push.branches).toEqual(['release/**']);
    expect(workflow.on.pull_request).toBeUndefined();
    expect(workflow.on.workflow_run).toBeUndefined();
    expect(Object.keys(workflow.jobs)).toEqual(['blood', 'release']);
    expect(workflow.jobs.release.needs).toBe('blood');
  });

  test('builds each Blood binary on its own platform with read-only access', () => {
    const blood = workflow.jobs.blood;
    expect(blood.permissions).toEqual({ contents: 'read' });
    expect(blood.environment).toBeUndefined();
    expect(blood.strategy.matrix.include.map((leg: any) => leg.target)).toEqual(['linux-x64', 'linux-arm64', 'macos-arm64']);
    const run = (blood.steps as Array<Record<string, any>>).map((step) => step.run ?? '').join('\n');
    expect(run).toContain('blood/scripts/build.sh');
    expect(run).toContain('blood/scripts/verify.sh');
    const release = workflow.jobs.release.steps.find((step: any) => step.name === 'Build, attest, install-smoke, and publish');
    expect(release.env.AGENTS_BLOOD_DIR).toBe('${{ runner.temp }}/blood');
  });

  test('grants only the permissions needed for GitHub assets and npm OIDC', () => {
    expect(workflow.permissions).toBeUndefined();
    expect(workflow.jobs.release.permissions).toEqual({ contents: 'write', 'id-token': 'write' });
    expect(workflow.jobs.release.environment).toBe('npm-publish');
    expect(workflow.jobs.release['runs-on']).toBe('ubuntu-latest');
  });

  test('serializes each version without cancelling an in-flight publish', () => {
    expect(workflow.concurrency.group).toBe('release-${{ github.ref_name }}');
    expect(workflow.concurrency['cancel-in-progress']).toBe(false);
  });

  test('delegates the release to the executable script without a token secret', () => {
    const steps = workflow.jobs.release.steps as Array<Record<string, any>>;
    const release = steps.find((step) => step.name === 'Build, attest, install-smoke, and publish');
    expect(release?.run).toContain('scripts/release-ci.sh');
    expect(JSON.stringify(workflow)).not.toContain('NPM_TOKEN');
    expect(JSON.stringify(workflow)).not.toContain('NODE_AUTH_TOKEN');
  });
});
