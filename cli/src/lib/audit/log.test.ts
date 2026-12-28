import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { recordDispatchedRun } from './log.js';
import { query, _resetForTest as resetEvents } from '../feed/events.js';

describe('recordDispatchedRun → unified events stream', () => {
  it('emits run.dispatched into the event log', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-run-dispatch-'));
    const eventsPath = path.join(dir, 'events.jsonl');
    resetEvents(eventsPath);
    recordDispatchedRun({
      agent: 'claude',
      version: '2.1.220',
      mode: 'plan',
      cwd: dir,
      exitCode: 1,
    });
    const rows = query({ eventTypes: ['run.dispatched'], limit: 10 });
    expect(rows.length).toBeGreaterThanOrEqual(1);
    const last = rows[0];
    expect(last.event).toBe('run.dispatched');
    expect(last.agent).toBe('claude');
    expect(last.mode).toBe('plan');
    expect(last.outcome).toBe('fail');
    expect(last.exitCode).toBe(1);
    resetEvents();
  });
});
