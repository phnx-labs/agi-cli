import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as http from 'node:http';
import * as os from 'os';
import * as path from 'path';

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-cli-summ-pass-'));
process.env.HOME = TEST_HOME;
process.env.USERPROFILE = TEST_HOME;

const { getSessionsDir } = await import('../state.js');
fs.mkdirSync(getSessionsDir(), { recursive: true });

const { runSummarizerPass } = await import('./pass.js');
const { readSessionSummaryAny } = await import('../session/db.js');

const RUNNABLE = { enabled: true, baseUrl: 'http://localhost:11434', model: 'qwen2.5:3b' };

function session(over: Record<string, any> = {}): any {
  return {
    sessionId: over.sessionId ?? 's1',
    sessionFile: over.sessionFile ?? '/tmp/s1.jsonl',
    firstUserMessage: 'Ship the feature end to end',
    topic: 'ship it',
    ...over,
  };
}

function stubSummarize(result: any) {
  const calls: any[] = [];
  const impl = (async (prompt: string, progress: any) => {
    calls.push({ prompt, progress });
    return result;
  }) as any;
  return { impl, calls };
}

describe('runSummarizerPass', () => {
  it('does nothing when the summarizer is disabled/unconfigured', async () => {
    const stub = stubSummarize({ goal: 'g', checkpoints: [], checklist: [] });
    const r = await runSummarizerPass({
      config: { enabled: false },
      sessions: [session({ sessionId: 'disabled-1' })],
      summarizeImpl: stub.impl,
      statFile: () => ({ mtimeMs: 1, size: 1 }),
    });
    expect(r.disabled).toBe(true);
    expect(stub.calls.length).toBe(0);
    expect(readSessionSummaryAny('disabled-1')).toBeUndefined();
  });

  it('computes and writes a ready summary, stamping checkpoint times', async () => {
    const stub = stubSummarize({ goal: 'Ship it', checkpoints: ['did A', 'did B'], checklist: [{ text: 'step', done: false }] });
    const now = Date.parse('2026-09-05T12:00:00.000Z');
    const r = await runSummarizerPass({
      now,
      config: RUNNABLE,
      sessions: [session({ sessionId: 'ready-1' })],
      summarizeImpl: stub.impl,
      statFile: () => ({ mtimeMs: 500, size: 900 }),
    });
    expect(r.computed).toBe(1);
    const stored = readSessionSummaryAny('ready-1');
    expect(stored?.summaryState).toBe('ready');
    expect(stored?.goal).toBe('Ship it');
    expect(stored?.checkpoints).toEqual([
      { text: 'did A', at: '2026-09-05T12:00:00.000Z' },
      { text: 'did B', at: '2026-09-05T12:00:00.000Z' },
    ]);
    expect(stored?.summaryChecklist).toEqual([{ text: 'step', done: false }]);
    expect(stub.calls[0].prompt).toBe('Ship the feature end to end');
  });

  it('reuses the cached row on unchanged bytes — no second model call', async () => {
    const stub = stubSummarize({ goal: 'Ship it', checkpoints: ['x'], checklist: [] });
    const statFile = () => ({ mtimeMs: 42, size: 42 });
    const s = [session({ sessionId: 'reuse-1' })];
    const first = await runSummarizerPass({ config: RUNNABLE, sessions: s, summarizeImpl: stub.impl, statFile });
    expect(first.computed).toBe(1);
    const second = await runSummarizerPass({ config: RUNNABLE, sessions: s, summarizeImpl: stub.impl, statFile });
    expect(second.reused).toBe(1);
    expect(second.computed).toBe(0);
    expect(stub.calls.length).toBe(1);
  });

  it('keeps the goal stable across a transcript delta (goal computed once)', async () => {
    const s = [session({ sessionId: 'goal-1' })];
    const t1 = Date.parse('2026-09-05T10:00:00.000Z');
    const t2 = Date.parse('2026-09-05T11:00:00.000Z');
    const first = stubSummarize({ goal: 'Original goal', checkpoints: ['a'], checklist: [] });
    await runSummarizerPass({ now: t1, config: RUNNABLE, sessions: s, summarizeImpl: first.impl, statFile: () => ({ mtimeMs: 1, size: 1 }) });

    const second = stubSummarize({ goal: 'Drifted goal', checkpoints: ['a', 'b'], checklist: [] });
    await runSummarizerPass({ now: t2, config: RUNNABLE, sessions: s, summarizeImpl: second.impl, statFile: () => ({ mtimeMs: 2, size: 5 }) });

    const stored = readSessionSummaryAny('goal-1');
    expect(stored?.goal).toBe('Original goal');
    expect(stored?.checkpoints?.map((c) => c.text)).toEqual(['a', 'b']);
    const a = stored?.checkpoints?.find((c) => c.text === 'a');
    const b = stored?.checkpoints?.find((c) => c.text === 'b');
    expect(a && b && a.at !== b.at).toBe(true);
  });

  it('records a skipped state (cached) when the model fails', async () => {
    const stub = stubSummarize(undefined);
    const r = await runSummarizerPass({
      config: RUNNABLE,
      sessions: [session({ sessionId: 'skip-1' })],
      summarizeImpl: stub.impl,
      statFile: () => ({ mtimeMs: 1, size: 1 }),
    });
    expect(r.skipped).toBe(1);
    expect(readSessionSummaryAny('skip-1')?.summaryState).toBe('skipped');
  });

  it('skips a session with no extractable intent without calling the model', async () => {
    const stub = stubSummarize({ goal: 'g', checkpoints: [], checklist: [] });
    const r = await runSummarizerPass({
      config: RUNNABLE,
      sessions: [session({ sessionId: 'noprompt-1', firstUserMessage: undefined, topic: undefined })],
      summarizeImpl: stub.impl,
      statFile: () => ({ mtimeMs: 1, size: 1 }),
    });
    expect(r.skipped).toBe(1);
    expect(stub.calls.length).toBe(0);
    expect(readSessionSummaryAny('noprompt-1')?.summaryState).toBe('skipped');
  });

  it('honours the per-tick budget', async () => {
    const stub = stubSummarize({ goal: 'g', checkpoints: [], checklist: [] });
    const sessions = Array.from({ length: 5 }, (_, i) =>
      session({ sessionId: `budget-${i}`, sessionFile: `/tmp/budget-${i}.jsonl` }));
    const r = await runSummarizerPass({
      config: RUNNABLE,
      sessions,
      summarizeImpl: stub.impl,
      statFile: (p) => ({ mtimeMs: p.length, size: p.length }),
      maxPerTick: 2,
    });
    expect(r.computed).toBe(2);
    expect(stub.calls.length).toBe(2);
  });
});

describe('runSummarizerPass with session models', () => {
  const fixture = path.join(import.meta.dirname, '..', 'session', 'testdata', 'claude-pending-work.jsonl');

  async function modelServer(judgeText: string) {
    const seen: Array<{ model: string; content: string; agent?: string }> = [];
    const server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        const body = JSON.parse(raw);
        seen.push({ model: body.model, content: body.messages[0].content, agent: body.metadata?.agent });
        const text = body.model === 'session-judge' ? judgeText : 'Asked to watch prod; the poll is still running.';
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ type: 'message', content: [{ type: 'text', text }] }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as import('node:net').AddressInfo;
    return { url: `http://127.0.0.1:${port}`, seen, close: () => new Promise((r) => server.close(r)) };
  }

  it('labels a stopped session with a recap and an outcome, read from its digest', async () => {
    const srv = await modelServer('{"outcome": "in_progress", "confidence": 0.82, "probabilities": {}}');
    try {
      const r = await runSummarizerPass({
        now: Date.parse('2026-12-17T12:00:00.000Z'),
        config: { enabled: false, sessionModelsUrl: srv.url },
        sessions: [session({ sessionId: 'label-1', sessionFile: fixture, kind: 'claude', phase: 'idle' })],
        statFile: () => ({ mtimeMs: 10, size: 20 }),
      });
      expect(r).toMatchObject({ disabled: false, labeled: 1 });
      expect(readSessionSummaryAny('label-1')).toEqual({
        summaryState: 'skipped',
        goalAttempted: false,
        recap: { text: 'Asked to watch prod; the poll is still running.', at: '2026-12-17T12:00:00.000Z' },
        outcome: { state: 'in_progress', confidence: 0.82, at: '2026-12-17T12:00:00.000Z' },
      });
      expect(srv.seen.map((s) => s.model)).toEqual(['session-recap', 'session-judge']);
      expect(srv.seen[1]!.agent).toBe('claude');
      expect(srv.seen[0]!.content.startsWith('REQUEST:\nCheck prod and keep watching CI.')).toBe(true);
    } finally {
      await srv.close();
    }
  });

  it('leaves a running session for later and asks nothing', async () => {
    const srv = await modelServer('{"outcome": "done", "confidence": 0.9}');
    try {
      await runSummarizerPass({
        config: { enabled: false, sessionModelsUrl: srv.url },
        sessions: [session({ sessionId: 'label-running', sessionFile: fixture, kind: 'claude', phase: 'running' })],
        statFile: () => ({ mtimeMs: 10, size: 20 }),
      });
      expect(srv.seen).toEqual([]);
      expect(readSessionSummaryAny('label-running')).toBeUndefined();
    } finally {
      await srv.close();
    }
  });

  it('backs off a session whose judge gave no verdict, then asks again', async () => {
    const srv = await modelServer('not json');
    const base = Date.parse('2026-12-17T12:00:00.000Z');
    const run = (now: number) => runSummarizerPass({
      now,
      config: { enabled: false, sessionModelsUrl: srv.url },
      sessions: [session({ sessionId: 'label-retry', sessionFile: fixture, kind: 'claude', phase: 'idle' })],
      statFile: () => ({ mtimeMs: 10, size: 20 }),
    });
    try {
      expect(await run(base)).toMatchObject({ labeled: 0, skipped: 1 });
      expect(readSessionSummaryAny('label-retry')).toMatchObject({ labelsFailedAt: '2026-12-17T12:00:00.000Z' });
      await run(base + 60_000);
      expect(srv.seen.length).toBe(2);
      await run(base + 11 * 60_000);
      expect(srv.seen.length).toBe(4);
    } finally {
      await srv.close();
    }
  });

  it('never lets failing sessions hold the per-tick budget from the ones behind them', async () => {
    const srv = await modelServer('not json');
    const sessions = Array.from({ length: 3 }, (_, i) => session({ sessionId: `starve-${i}`, sessionFile: fixture, kind: 'claude', phase: 'idle' }));
    const run = () => runSummarizerPass({
      now: Date.parse('2026-12-17T12:00:00.000Z'),
      config: { enabled: false, sessionModelsUrl: srv.url },
      sessions,
      maxPerTick: 2,
      statFile: () => ({ mtimeMs: 10, size: 20 }),
    });
    try {
      await run();
      await run();
      expect(readSessionSummaryAny('starve-2')).toMatchObject({ labelsFailedAt: '2026-12-17T12:00:00.000Z' });
    } finally {
      await srv.close();
    }
  });

  it('marks a transcript it cannot read instead of failing the tick', async () => {
    const srv = await modelServer('{"outcome": "done", "confidence": 0.9}');
    try {
      const r = await runSummarizerPass({
        config: { enabled: false, sessionModelsUrl: srv.url },
        sessions: [
          session({ sessionId: 'gone-1', sessionFile: '/nonexistent/gone.jsonl', kind: 'claude', phase: 'idle' }),
          session({ sessionId: 'after-gone', sessionFile: fixture, kind: 'claude', phase: 'idle' }),
        ],
        statFile: () => ({ mtimeMs: 10, size: 20 }),
      });
      expect(r.labeled).toBe(1);
      expect(readSessionSummaryAny('gone-1')).toMatchObject({ labelsSkipped: true });
      expect(readSessionSummaryAny('after-gone')?.outcome?.state).toBe('done');
    } finally {
      await srv.close();
    }
  });

  it('labels a session whose goal was already summarized, keeping the goal', async () => {
    const srv = await modelServer('{"outcome": "blocked", "confidence": 0.7}');
    const stub = stubSummarize({ goal: 'Watch prod', checkpoints: [], checklist: [] });
    const s = session({ sessionId: 'goal-then-label', sessionFile: fixture, kind: 'claude', phase: 'idle' });
    try {
      await runSummarizerPass({ config: RUNNABLE, sessions: [s], summarizeImpl: stub.impl, statFile: () => ({ mtimeMs: 10, size: 20 }) });
      await runSummarizerPass({ config: { ...RUNNABLE, sessionModelsUrl: srv.url }, sessions: [s], summarizeImpl: stub.impl, statFile: () => ({ mtimeMs: 10, size: 20 }) });
      expect(stub.calls.length).toBe(1);
      expect(readSessionSummaryAny('goal-then-label')).toMatchObject({ goal: 'Watch prod', summaryState: 'ready', outcome: { state: 'blocked' } });
    } finally {
      await srv.close();
    }
  });

  it('does not label a session whose phase is not known yet', async () => {
    const srv = await modelServer('{"outcome": "done", "confidence": 0.9}');
    try {
      await runSummarizerPass({
        config: { enabled: false, sessionModelsUrl: srv.url },
        sessions: [session({ sessionId: 'no-phase', sessionFile: fixture, kind: 'claude' })],
        statFile: () => ({ mtimeMs: 10, size: 20 }),
      });
      expect(srv.seen).toEqual([]);
    } finally {
      await srv.close();
    }
  });
});
