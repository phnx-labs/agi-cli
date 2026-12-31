import { describe, expect, it } from 'vitest';
import type { ActiveSession } from '../session/active.js';
import type { SessionMeta } from '@phnx-labs/sessions-cli/reader';
import { SessionWatchState, canonicalizePeerSessionEnvelope, toSessionWatchRow } from '../session/remote/watch.js';
import { markLeadDraft, readLeadDraft, writeLeadDraft } from '../lead/drafts.js';
import { FeedSessionProjection, FeedWatchState, normalizePeerEnvelope, projectSessionEnvelope, type FeedWatchEnvelope } from './watch.js';

function session(id: string, extra: Partial<ActiveSession> = {}): ActiveSession {
  return { context: 'headless', kind: 'kimi', host: 'worker-a', sessionId: id, status: 'running', ...extra } as ActiveSession;
}

describe('cross-version peer envelopes', () => {
  it('reads an older peer\'s tool-less reset as a peer with no tool rows', () => {
    const older = { v: 1, type: 'reset', streamId: 'peer', sequence: 1, scope: 'worker', capturedAt: 1, agents: [], attention: [] } as unknown as FeedWatchEnvelope;
    const normalized = normalizePeerEnvelope(older);
    expect(normalized.type === 'reset' && normalized.tools).toEqual([]);
    expect(normalized.type === 'reset' && normalized.setup).toEqual([]);
    expect(() => new FeedSessionProjection().apply(normalized)).not.toThrow();
  });

  it('leaves an envelope that already carries tools untouched', () => {
    const state = new FeedWatchState('peer');
    const tool = { kind: 'browser', rowKey: 't1', scope: 'worker', device: 'worker', live: true, task: 'post', profile: 'work', linkStatus: 'unlinked', startedAtMs: 1, updatedAtMs: 2, captures: [], captureCounts: {} } as const;
    const event = state.emit({ type: 'reset', scope: 'worker', capturedAt: 1, agents: [], attention: [], tools: [tool], setup: [] });
    expect(normalizePeerEnvelope(event)).toBe(event);
  });
});

describe('feed watch operator projection', () => {
  it('streams Previous rows without inventing live attention for them', async () => {
    const history = {
      id: 'history', shortId: 'history', agent: 'codex',
      timestamp: '2026-08-30T20:00:00.000Z', filePath: '/sessions/history.jsonl',
    } satisfies SessionMeta;
    const sessions = new SessionWatchState('peer-stream');
    const [projected] = await projectSessionEnvelope(
      sessions.reset('worker-a', [], [history]),
      new FeedWatchState('coordinator-stream'),
    );
    expect(projected).toMatchObject({
      type: 'reset',
      agents: [{ sessionId: 'history', previous: true }],
      attention: [],
    });
  });

  it('retains peer rows while unavailable and replaces the scope on reconnect', async () => {
    const sessions = new SessionWatchState('peer-stream');
    const feed = new FeedWatchState('coordinator-stream');
    const first = await projectSessionEnvelope(sessions.reset('worker-a', [session('s1')]), feed);
    const unavailable = await projectSessionEnvelope(sessions.scope('worker-a', 'unavailable', 'ssh exited 255'), feed);
    const reconnect = await projectSessionEnvelope(sessions.reset('worker-a', [session('s1'), session('s2')]), feed);
    expect(first[0]).toMatchObject({ type: 'reset', scope: 'worker-a', agents: [{ sessionId: 's1' }] });
    expect(unavailable).toEqual([expect.objectContaining({ type: 'scope', status: 'unavailable' })]);
    expect(unavailable.some((event) => event.type === 'attention.remove')).toBe(false);
    expect(reconnect[0]).toMatchObject({ type: 'reset', agents: [{ sessionId: 's1' }, { sessionId: 's2' }] });
    expect([first[0].sequence, unavailable[0].sequence, reconnect[0].sequence]).toEqual([1, 2, 3]);
  });

  it('emits one coordinator order for agent and attention changes', async () => {
    const sessions = new SessionWatchState('peer-stream');
    sessions.reset('worker-a', []);
    const [upsert] = sessions.update('worker-a', [session('ask', {
      activity: 'waiting_input', awaitingReason: 'plan_review',
      question: { text: 'Approve the plan?', reason: 'plan_review' }, lastActivityMs: 42,
    })]);
    const projected = await projectSessionEnvelope(upsert, new FeedWatchState('coordinator'));
    expect(projected.map((event) => event.type)).toEqual(['agent.upsert', 'attention.upsert']);
    expect(projected.map((event) => event.sequence)).toEqual([1, 2]);
    expect(projected[1]).toMatchObject({ attention: { kind: 'plan_review', source: 'lifecycle' } });
  });

  it('projects a session removal as an agent removal before attention cleanup', async () => {
    const projected = await projectSessionEnvelope({
      version: 1, type: 'remove', streamId: 'peer', sequence: 2,
      capturedAt: 2, scope: 'worker-a', rowKey: 'live-row',
    }, new FeedWatchState('coordinator'));
    expect(projected.map((event) => event.type)).toEqual(['agent.remove', 'attention.remove']);
    expect(projected.map((event) => event.rowKey)).toEqual(['live-row', 'live-row']);
  });
});


describe('a peer row filed under a former project name reads as the current one', () => {
  it('rewrites confirmedProject on peer reset and upsert envelopes from the local alias table', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { resetProjectDefsCache, writeProjectDef } = await import('../projects.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feed-alias-'));
    const prior = process.env.AGENTS_PROJECTS_DIR;
    process.env.AGENTS_PROJECTS_DIR = dir;
    try {
      writeProjectDef({ name: 'rush', root: '~/src/rush', aliases: ['prix'] });
      resetProjectDefsCache();
      const peerRow = { ...toSessionWatchRow('worker-a', session('misc', { cwd: '/home/peer/src/agents' })), confirmedProject: 'prix' };
      const reset = normalizePeerEnvelope({ v: 1, streamId: 's', sequence: 1, type: 'reset', capturedAt: 1, scope: 'worker-a', agents: [peerRow], attention: [] } as unknown as FeedWatchEnvelope);
      expect(reset.type === 'reset' && reset.agents[0].confirmedProject).toBe('rush');
      const upsert = normalizePeerEnvelope({ v: 1, streamId: 's', sequence: 2, type: 'agent.upsert', scope: 'worker-a', rowKey: peerRow.rowKey, agent: peerRow } as unknown as FeedWatchEnvelope);
      expect(upsert.type === 'agent.upsert' && upsert.agent.confirmedProject).toBe('rush');
      const unrelated = normalizePeerEnvelope({ v: 1, streamId: 's', sequence: 3, type: 'agent.upsert', scope: 'worker-a', rowKey: 'k', agent: { ...peerRow, confirmedProject: 'atlas' } } as unknown as FeedWatchEnvelope);
      expect(unrelated.type === 'agent.upsert' && unrelated.agent.confirmedProject).toBe('atlas');
      const sessions = new SessionWatchState('peer');
      const sessionReset = canonicalizePeerSessionEnvelope({ ...sessions.reset('worker-a', [session('misc')]), rows: [peerRow] });
      expect(sessionReset.type === 'reset' && sessionReset.rows[0].confirmedProject).toBe('rush');
    } finally {
      if (prior === undefined) delete process.env.AGENTS_PROJECTS_DIR; else process.env.AGENTS_PROJECTS_DIR = prior;
      resetProjectDefsCache();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('confirmedProject rides the serialized feed stream (PHNX-3999 F08/F09)', () => {
  it('carries explicit null for an unbound directory through reset and upsert', async () => {
    const live = session('unbound', { cwd: '/tmp/some-loose-dir' });
    const sessions = new SessionWatchState('peer-stream');
    const feed = new FeedWatchState('coordinator-stream');

    const [reset] = await projectSessionEnvelope(sessions.reset('worker-a', [live], []), feed);
    const resetRow = JSON.parse(JSON.stringify(reset)).agents[0];
    expect(resetRow.sessionId).toBe('unbound');
    expect(resetRow.confirmedProject).toBeNull();
    expect('confirmedProject' in resetRow).toBe(true);

    const [upsert] = await projectSessionEnvelope(
      sessions.update('worker-a', [session('unbound', { cwd: '/tmp/some-loose-dir', status: 'idle' })])[0],
      feed,
    );
    const upsertRow = JSON.parse(JSON.stringify(upsert)).agent
      ?? JSON.parse(JSON.stringify(upsert)).agents?.[0];
    expect(upsertRow.confirmedProject).toBeNull();
  });
});

describe('fleet feed shares canonical session ownership', () => {
  it('clears live attention when a raw removal leaves canonical history', async () => {
    const projection = new FeedSessionProjection();
    const sessions = new SessionWatchState();
    const feed = new FeedWatchState();
    const initial = (await projectSessionEnvelope(sessions.reset('worker', [session('same', { machine: 'worker', activity: 'waiting_input', awaitingReason: 'plan_review', question: { text: 'Review?', reason: 'plan_review' } })]), feed)).flatMap(event => projection.apply(event));
    const reset = initial.find(event => event.type === 'reset');
    const attentionKey = reset?.type === 'reset' ? reset.attention[0]?.key : undefined;
    expect(attentionKey).toBeTruthy();
    const results = [];
    for (const delta of sessions.update('worker', [])) for (const event of await projectSessionEnvelope(delta, feed)) results.push(...projection.apply(event));
    expect(results).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'agent.upsert', agent: expect.objectContaining({ previous: true }) }), expect.objectContaining({ type: 'attention.remove', scope: 'worker' })]));
    expect(results.filter(e => e.type === 'attention.remove').at(-1)?.rowKey).toBe(attentionKey);
  });

  it('ignores history attention cleanup while an authoritative live row remains', () => {
    const projection = new FeedSessionProjection();
    const state = new FeedWatchState();
    const live = toSessionWatchRow('worker', session('same'));
    const history = { ...live, rowKey: 'history', previous: true };
    projection.apply(state.emit({ type: 'reset', scope: 'worker', capturedAt: 1, agents: [live, history], attention: [], tools: [], setup: [] }));
    expect(projection.apply(state.emit({ type: 'agent.upsert', scope: 'worker', rowKey: history.rowKey, agent: { ...history, preview: 'new historical text' } }))).toEqual([]);
    expect(projection.apply(state.emit({ type: 'attention.remove', scope: 'worker', rowKey: history.rowKey }))).toEqual([]);
    expect(projection.apply(state.emit({ type: 'attention.remove', scope: 'worker', rowKey: live.rowKey }))).toEqual([]);
  });

  it('moves attention with the owner and converges resets, upserts and removals', async () => {
    const projection = new FeedSessionProjection();
    const launcher = new SessionWatchState('launcher');
    const owner = new SessionWatchState('owner');
    const sourceFeed = new FeedWatchState();
    const project = async (event: Parameters<typeof projectSessionEnvelope>[0]) => (await projectSessionEnvelope(event, sourceFeed)).flatMap(e => projection.apply(e));
    await project(launcher.reset('desktop', [session('same', { machine: 'worker', terminalId: 'tab' })]));
    const first = await project(owner.reset('worker', [session('same', { machine: 'worker', preview: 'worker preview', activity: 'waiting_input', awaitingReason: 'plan_review', question: { text: 'Review?', reason: 'plan_review' } })]));
    const reset = first.find(e => e.type === 'reset');
    expect(reset).toMatchObject({ scope: 'worker', agents: [{ preview: 'worker preview', sourceDevice: 'worker', observerTerminals: expect.arrayContaining([expect.objectContaining({ device: 'desktop', terminalId: 'tab' })]) }], attention: [{ sessionId: 'same' }] });
    const changes = owner.update('worker', [session('same', { machine: 'worker', preview: 'next', activity: 'waiting_input', awaitingReason: 'plan_review', question: { text: 'Next?', reason: 'plan_review' } })]);
    const events = (await Promise.all(changes.map(project))).flat();
    const upsert = events.find(e => e.type === 'agent.upsert');
    const attention = events.find(e => e.type === 'attention.upsert');
    expect(upsert).toBeDefined();
    expect(attention).toMatchObject({ scope: 'worker' });
    if (attention?.type === 'attention.upsert') expect(attention.rowKey).toBe(attention.attention.key);
    expect(attention!.sequence).toBeGreaterThan(upsert!.sequence);
    expect(await project(owner.reset('worker', []))).toMatchObject([{ type: 'reset', scope: 'worker', agents: [], attention: [] }]);
    expect(await project(launcher.reset('desktop', [session('same', { machine: 'worker' })]))).toMatchObject([{ type: 'reset', scope: 'desktop', agents: [], attention: [] }]);
  });
});

describe('tool-setup rows ride the local stream', () => {
  it('carries the setup cache on reset and republishes it on change, with no probe', async () => {
    const { watchLocalFeed } = await import('./watch.js');
    const rows = (readiness: 'ready' | 'stopped') => ([
      { tool: 'browser' as const, installed: true, readiness, detail: `browser ${readiness}`, checkedAtMs: 1 },
      { tool: 'computer' as const, installed: false, readiness: 'needs-setup' as const, detail: 'not installed', checkedAtMs: 1 },
      { tool: 'secrets' as const, installed: null, readiness: 'unknown' as const, detail: 'uninspectable', checkedAtMs: null },
    ]);
    let current = rows('stopped');
    let notify: ((next: typeof current) => void) | undefined;
    let reads = 0;
    const controller = new AbortController();
    const events: FeedWatchEnvelope[] = [];
    const journal = `${(await import('node:os')).tmpdir()}/feed-setup-${process.pid}.jsonl`;

    const run = watchLocalFeed({
      scope: 'm1', signal: controller.signal, emit: (event) => events.push(event),
      activityPollMs: 20,
      sessions: { readCache: () => ({ sessions: [] }) as never, readPrevious: () => [], journalPath: journal, journalPollMs: 50 },
      tools: { roots: [], sources: { browserRows: () => [], computerRows: () => [], bindings: () => [], liveTasks: () => [] } },
      setup: {
        read: () => { reads += 1; return current; },
        subscribe: (listener) => { notify = listener; return () => { notify = undefined; }; },
      },
    });

    const deadline = Date.now() + 4_000;
    while (!events.some((event) => event.type === 'reset') && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const reset = events.find((event) => event.type === 'reset');
    expect(reset?.type === 'reset' && reset.setup.map((row) => [row.tool, row.readiness])).toEqual([
      ['browser', 'stopped'], ['computer', 'needs-setup'], ['secrets', 'unknown'],
    ]);
    expect(reads).toBe(1);

    current = rows('ready');
    notify!(current);
    while (!events.some((event) => event.type === 'setup.snapshot') && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const snapshot = events.find((event) => event.type === 'setup.snapshot');
    expect(snapshot?.type === 'setup.snapshot' && snapshot.setup[0]!.readiness).toBe('ready');

    const before = events.length;
    notify!(rows('ready'));
    expect(events).toHaveLength(before);

    controller.abort();
    await run;
    expect(notify).toBeUndefined();
  });
});

describe('feed watch PR status on the row', () => {
  it('carries headSha, title and per-check items to the stream and through a peer hop', async () => {
    const pr = { url: 'https://github.com/o/r/pull/41', number: 41 };
    const row = {
      ...session('pr-row', { cwd: '/repo/pr-row', pr }),
      rowKey: 'k-pr-row', sourceDevice: 'worker-a', confirmedProject: null,
      previous: false, resumable: true, unwatched: false, viewingIn: null, recovery: null,
    } as import('../session/remote/watch.js').SessionWatchRow;
    const gh = async () => JSON.stringify({
      number: 41, title: 'feat: row checks', headRefOid: 'feedface41', state: 'OPEN', isDraft: false,
      reviewDecision: 'REVIEW_REQUIRED', mergeable: 'MERGEABLE',
      statusCheckRollup: [{ __typename: 'CheckRun', name: 'Tests / test', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://ci/41' }],
    });
    const [upsert] = await projectSessionEnvelope(
      { version: 1, type: 'upsert', streamId: 's', sequence: 1, capturedAt: 1, scope: 'worker-a', rowKey: row.rowKey, row },
      new FeedWatchState('peer'), gh,
    );
    const expected = {
      title: 'feat: row checks', headSha: 'feedface41', checks: 'failing',
      checkItems: [{ name: 'Tests / test', state: 'failed', url: 'https://ci/41' }],
    };
    expect(upsert).toMatchObject({ type: 'agent.upsert', agent: { pr: expected } });

    const wire = JSON.parse(JSON.stringify(upsert)) as FeedWatchEnvelope;
    const forwarded = new FeedSessionProjection(new FeedWatchState('coordinator')).apply(normalizePeerEnvelope(wire));
    expect(forwarded.find((event) => event.type === 'agent.upsert')).toMatchObject({ agent: { pr: expected } });
  });
});

describe('the project Lead\'s draft on an ask', () => {
  it('rides the ask on the machine the Lead runs on, and a new draft re-emits only that ask', async () => {
    const projection = new FeedSessionProjection();
    const sessions = new SessionWatchState();
    const feed = new FeedWatchState();
    const first = (await projectSessionEnvelope(sessions.reset('worker', [session('drafted', { machine: 'worker', activity: 'waiting_input', awaitingReason: 'plan_review', question: { text: 'Review?', reason: 'plan_review' } })]), feed)).flatMap((event) => projection.apply(event));
    const reset = first.find((event) => event.type === 'reset');
    const item = reset?.type === 'reset' ? reset.attention[0] : undefined;
    expect(item?.draft).toBeUndefined();

    writeLeadDraft({ key: item!.key, choiceId: 'approve', label: 'Approve plan', project: 'demo', at: '2026-10-19T12:00:00.000Z' });
    const redrafted = projection.redraft();
    expect(redrafted).toEqual([expect.objectContaining({ type: 'attention.upsert', attention: expect.objectContaining({ key: item!.key, draft: { choiceId: 'approve', label: 'Approve plan', at: '2026-10-19T12:00:00.000Z' } }) })]);
    expect(projection.redraft()).toEqual([]);
    expect(readLeadDraft('worker/other/t1')).toBeUndefined();

    markLeadDraft(item!.key, 'undone');
    expect(projection.redraft()).toEqual([expect.objectContaining({ type: 'attention.upsert', attention: expect.objectContaining({ draft: { choiceId: 'approve', label: 'Approve plan', at: '2026-10-19T12:00:00.000Z', hold: 'undone' } }) })]);
  });
});
