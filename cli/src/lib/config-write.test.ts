import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import * as yaml from 'yaml';

const CONFIG_WRITE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'config-write.ts');

let home: string | undefined;

afterEach(() => {
  if (home) fs.rmSync(home, { recursive: true, force: true });
  home = undefined;
});

function write(steps: Array<[string, string?]>): unknown[] {
  const script = `
    const { writeSetting } = await import(${JSON.stringify(CONFIG_WRITE)});
    const out = JSON.parse(process.argv[1]).map(([key, value]) => writeSetting(key, value ?? undefined, process.env.HOME));
    console.log(JSON.stringify(out));
  `;
  const r = spawnSync('bun', ['-e', script, JSON.stringify(steps)], {
    cwd: home,
    env: { HOME: home, PATH: process.env.PATH },
    encoding: 'utf-8',
  });
  expect(r.status, r.stderr).toBe(0);
  return JSON.parse(r.stdout.trim().split('\n').pop()!);
}

describe('writeDefault', () => {
  it('unsets one model tier and keeps the other tiers of the same selector', () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'config-write-'));
    fs.mkdirSync(path.join(home, '.agents'), { recursive: true });
    fs.writeFileSync(path.join(home, '.agents', 'agents.yaml'), '{}\n');

    const results = write([
      ['run.claude@2.0.0.tier.cheap', 'small-model'],
      ['run.claude@2.0.0.tier.best', 'large-model'],
      ['run.claude@2.0.0.tier.cheap'],
    ]);

    expect(results[2]).toEqual({ status: 'unset' });
    const meta = yaml.parse(fs.readFileSync(path.join(home, '.agents', 'agents.yaml'), 'utf-8'));
    expect(meta.model.tiers['claude:2.0.0']).toEqual({ best: 'large-model' });
  });

  it('unsets one run default and keeps the others until the last one goes', () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'config-write-'));
    fs.mkdirSync(path.join(home, '.agents'), { recursive: true });
    fs.writeFileSync(path.join(home, '.agents', 'agents.yaml'), '{}\n');
    const runConfig = () => yaml.parse(fs.readFileSync(path.join(home!, '.agents', 'agents.yaml'), 'utf-8')).run;

    const results = write([
      ['run.claude.model', 'opus'],
      ['run.claude.mode', 'plan'],
      ['run.claude.effort', 'high'],
      ['run.claude.model'],
      ['run.claude.model'],
    ]);
    expect(results.slice(3)).toEqual([{ status: 'unset' }, { status: 'absent' }]);
    expect(runConfig()).toEqual({ defaults: { 'claude:*': { mode: 'plan', effort: 'high' } } });

    expect(write([['run.claude.mode'], ['run.claude.effort']])).toEqual([{ status: 'unset' }, { status: 'unset' }]);
    expect(runConfig()).toEqual({});
  });
});
