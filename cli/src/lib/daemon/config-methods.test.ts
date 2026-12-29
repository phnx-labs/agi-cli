import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';

const METHODS = path.join(path.dirname(fileURLToPath(import.meta.url)), 'config-methods.ts');

let home: string | undefined;

afterEach(() => {
  if (home) fs.rmSync(home, { recursive: true, force: true });
  home = undefined;
});

function seed(): string {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'config-methods-'));
  fs.mkdirSync(path.join(home, '.agents'), { recursive: true });
  fs.writeFileSync(path.join(home, '.agents', 'agents.yaml'), 'budget:\n  per_day: 5\n');
  return home;
}

function snapshot(dir: string): Record<string, string> {
  const root = path.join(dir, '.agents');
  const out: Record<string, string> = {};
  for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
    const file = path.join(entry.parentPath, entry.name);
    const rel = path.relative(root, file);
    if (entry.isFile() && !rel.startsWith(`.cache${path.sep}`)) out[rel] = fs.readFileSync(file, 'utf-8');
  }
  return out;
}

function call(params: Record<string, unknown>): unknown {
  const script = `
    const { configMethods } = await import(${JSON.stringify(METHODS)});
    const params = JSON.parse(process.argv[1]);
    const reply = await configMethods()['config.write'](params, () => true);
    console.log(JSON.stringify(reply));
  `;
  const r = spawnSync('bun', ['-e', script, JSON.stringify(params)], {
    cwd: home,
    env: { HOME: home, PATH: process.env.PATH },
    encoding: 'utf-8',
  });
  expect(r.status, r.stderr).toBe(0);
  return JSON.parse(r.stdout.trim().split('\n').pop()!);
}

describe('config.write refuses a budget or run write it cannot check', () => {
  it('writes a typed budget cap with an absolute cwd', () => {
    const h = seed();
    const reply = call({ home: h, action: 'set', key: 'budget.per_day', value: '7', typed: true, cwd: h }) as { result: { status: string } };
    expect(reply.result.status).toBe('set');
    expect(fs.readFileSync(path.join(h, '.agents', 'agents.yaml'), 'utf-8')).toContain('per_day: 7');
  });

  it.each([
    ['an untyped caller', (h: string) => ({ cwd: h })],
    ['a relative cwd', () => ({ typed: true, cwd: 'proj' })],
    ['a cwd containing NUL', (h: string) => ({ typed: true, cwd: `${h}\0x` })],
    ['a run key for an agent that does not exist', (h: string) => ({ typed: true, cwd: h, key: 'run.nonesuch.model' })],
  ])('refuses %s and changes no file', (_name, extra) => {
    const h = seed();
    const before = snapshot(h);
    expect(call({ home: h, action: 'set', key: 'budget.per_day', value: '7', ...extra(h) })).toEqual({ refused: true });
    expect(snapshot(h)).toEqual(before);
  });
});
