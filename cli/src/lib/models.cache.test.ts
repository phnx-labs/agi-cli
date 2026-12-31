import { afterEach, describe, expect, it } from 'vitest';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';

const MODELS = path.join(path.dirname(fileURLToPath(import.meta.url)), 'models.ts');
const homes: string[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true });
});

function seed(versions: string[]): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-models-cache-'));
  homes.push(home);
  for (const v of versions) {
    const bin = path.join(home, '.agents', '.history', 'versions', 'openclaw', v, 'node_modules', '.bin', 'openclaw');
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(bin, `#!/bin/sh\nsleep 0.$(( $$ % 3 ))\necho '{"models":[{"key":"model-${v}"}]}'\n`, { mode: 0o755 });
  }
  return home;
}

function catalogIn(home: string, version: string): Promise<{ code: number | null; out: string }> {
  const script = `const { getModelCatalog } = await import(${JSON.stringify(MODELS)}); console.log(JSON.stringify(getModelCatalog('openclaw', process.argv[1])?.models));`;
  const child = spawn('bun', ['-e', script, version], { env: { HOME: home, PATH: process.env.PATH, AGENTS_REAL_HOME: home }, stdio: ['ignore', 'pipe', 'ignore'] });
  let out = '';
  child.stdout.on('data', (c) => { out += c; });
  return new Promise((resolve) => child.on('close', (code) => resolve({ code, out: out.trim() })));
}

describe('the models cache', () => {
  it('keeps the entry of every process that saves one at the same time', async () => {
    const versions = Array.from({ length: 8 }, (_, i) => `1.0.${i}`);
    const home = seed(versions);
    const runs = await Promise.all(versions.map((v) => catalogIn(home, v)));
    expect(runs.map((r) => r.code)).toEqual(versions.map(() => 0));
    const cache = JSON.parse(fs.readFileSync(path.join(home, '.agents', '.cache', '.models-cache.json'), 'utf-8'));
    expect(Object.keys(cache.entries).sort()).toEqual(versions.map((v) => `openclaw@${v}`).sort());
    expect(cache.entries['openclaw@1.0.3'].catalog.models).toEqual([{ id: 'model-1.0.3', isDefault: false }]);
  }, 60_000);

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('still answers when the cache cannot be written', async () => {
    const home = seed(['2.0.0']);
    const cacheDir = path.join(home, '.agents', '.cache');
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.chmodSync(cacheDir, 0o500);
    try {
      const started = Date.now();
      expect(await catalogIn(home, '2.0.0')).toEqual({ code: 0, out: '[{"id":"model-2.0.0","isDefault":false}]' });
      expect(Date.now() - started).toBeLessThan(1500);
      expect(fs.readdirSync(cacheDir)).toEqual([]);
    } finally {
      fs.chmodSync(cacheDir, 0o700);
    }
  }, 30_000);
});
