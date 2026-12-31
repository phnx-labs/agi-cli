import { afterAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { getTerminalsDir } from '../state.js';
import { clearActiveScanCachesForTest, listTerminalsActive } from './active.js';

const registry = path.join(getTerminalsDir(), 'live-terminals.json');
const cwd = fs.mkdtempSync(path.join(process.env.HOME!, 'own-tab-'));
const session = 'b0f9cd33-38b6-4d51-84c9-dd4c96323eb9';
const tab = spawn('sleep', ['30'], { stdio: 'ignore' });
const runtime = process.env.AGENTS_RUNTIME;
delete process.env.AGENTS_RUNTIME;

afterAll(() => {
  tab.kill();
  fs.rmSync(registry, { force: true });
  delete process.env.AGENT_TERMINAL_ID;
  if (runtime !== undefined) process.env.AGENTS_RUNTIME = runtime;
});

async function tabsFor(sessionId: string, runningIn: string | undefined): Promise<string[]> {
  if (runningIn) process.env.AGENT_TERMINAL_ID = runningIn;
  else delete process.env.AGENT_TERMINAL_ID;
  clearActiveScanCachesForTest();
  return (await listTerminalsActive()).filter((s) => s.sessionId === sessionId).map((s) => s.terminalId ?? '');
}

describe('listTerminalsActive skips the tab the command runs in', () => {
  it('a card play button tab running `agents ps focus` does not see itself as the session it recovers', async () => {
    fs.mkdirSync(path.dirname(registry), { recursive: true });
    fs.writeFileSync(registry, JSON.stringify({ window: {
      at: new Date().toISOString(),
      entries: [{ pid: tab.pid, sessionId: session, terminalId: 'cl-1798683296306-2', kind: 'claude', cwd, startedAtMs: Date.now() - 1000, tabIndex: 7 }],
    } }));
    expect(await tabsFor(session, 'cl-1798683296306-2')).toEqual([]);
    expect(await tabsFor(session, 'cl-other-tab')).toEqual(['cl-1798683296306-2']);
    expect(await tabsFor(session, undefined)).toEqual(['cl-1798683296306-2']);
  });
});
