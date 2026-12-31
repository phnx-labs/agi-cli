import * as fs from 'fs';
import * as path from 'path';
import { atomicWriteFileSync } from '../fs-atomic.js';
import { getCacheDir } from '../state.js';
import { stampProvenance } from '../event-provenance.js';
import { getTimezoneName } from '../feed/events.js';

export interface StartupStamp {
  version: string;
  at: number;
  osUser: string;
  tz: string | null;
  tzName: string;
  healed: boolean;
  actor: { ssh: string | null; id: string; kind: string } | null;
}

export function startupStampPath(): string {
  return path.join(getCacheDir(), 'startup-stamp.json');
}

export function startupStamp(version: string, at: number, healed: boolean, env: NodeJS.ProcessEnv = process.env): StartupStamp {
  const origin = stampProvenance(env);
  return {
    version,
    at,
    osUser: origin.osUser,
    tz: env.TZ ?? null,
    tzName: getTimezoneName(),
    healed,
    actor: env.AGENTS_ACTOR
      ? null
      : { ssh: env.SSH_CONNECTION ? origin.sshClientIp ?? '' : null, id: origin.actor, kind: origin.kind },
  };
}

export function writeStartupStamp(version: string, at: number, healed: boolean): void {
  try {
    fs.mkdirSync(getCacheDir(), { recursive: true });
    atomicWriteFileSync(startupStampPath(), JSON.stringify(startupStamp(version, at, healed)), { mode: 0o600 });
  } catch {
  }
}
