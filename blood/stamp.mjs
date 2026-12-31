import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const QUIET = { AGENTS_DISABLE_EVENT_LOG: '1', AGENTS_DISABLE_PERF: '1' };

export function stamp(home, binary) {
  const manifest = join(dirname(binary), '../../package.json');
  const version = existsSync(manifest) ? JSON.parse(readFileSync(manifest, 'utf8')).version : '';
  mkdirSync(join(home, '.agents/.cache'), { recursive: true });
  writeFileSync(join(home, '.agents/.cache/startup-stamp.json'), JSON.stringify({ version, at: Date.now(), healed: true }));
}
