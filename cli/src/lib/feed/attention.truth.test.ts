import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'attention-truth-'));
process.env.HOME = TEST_HOME;

import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { getFeedDir } from '../state.js';
import { clearLiveSignalsCacheForTest, computeLiveSignals, type ActiveSession } from '../session/active.js';
import type { SessionWatchRow } from '../session/remote/watch.js';
import { blockIdForSession, listBlocks, readBlock } from './feed.js';
import { prepareLocalFeedBlocks } from '../../commands/feed.js';
import { reconcileAttention } from './attention.js';
import { AttentionNotifyService } from '../daemon/attention-notify-service.js';
import { FeedWatchState, projectSessionEnvelope, type FeedWatchEnvelope } from './watch.js';
import type { DesktopNotification } from '../menubar/notify-desktop.js';
import { parseNotifySchedule, type NotifySchedule } from './notify-schedule.js';

// Banner timing has its own tests; these pin what reaches the banner, so every level posts at once.
const AT_ONCE = parseNotifySchedule(['0m', 'stay']) as NotifySchedule;
const postAtOnce = () => ({ schedules: { urgent: AT_ONCE, high: AT_ONCE, normal: AT_ONCE, low: AT_ONCE } });

const TESTDATA = path.join(import.meta.dirname, 'testdata');
const scratch: string[] = [];
afterAll(() => {
  for (const dir of [TEST_HOME, ...scratch]) fs.rmSync(dir, { recursive: true, force: true });
});

function transcript(fixture: string, lastLineIso: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'attention-truth-tx-'));
  scratch.push(dir);
  const file = path.join(dir, fixture);
  fs.copyFileSync(path.join(TESTDATA, fixture), file);
  const mtime = new Date(Date.parse(lastLineIso) + 1_000);
  fs.utimesSync(file, mtime, mtime);
  return file;
}

function installBlock(fixture: string, sessionId: string): void {
  fs.mkdirSync(getFeedDir(), { recursive: true });
  fs.copyFileSync(path.join(TESTDATA, fixture), path.join(getFeedDir(), `${blockIdForSession(sessionId)}.json`));
}

function liveRow(sessionId: string, file: string, nowMs: number): ActiveSession {
  const { state } = computeLiveSignals('claude', file, path.dirname(file), true, nowMs);
  if (!state) throw new Error(`fixture ${file} parsed to no state`);
  return {
    context: 'terminal', kind: 'claude', host: 'iterm', sessionId, cwd: path.dirname(file), pidAlive: true,
    status: state.activity === 'working' ? 'running' : state.activity === 'waiting_input' ? 'input_required' : 'idle',
    activity: state.activity, awaitingReason: state.awaitingReason, question: state.question,
    lastEventMs: state.lastEventMs, lastActivityMs: fs.statSync(file).mtimeMs, userTurns: state.userTurns,
  } as ActiveSession;
}

function watchRow(row: ActiveSession): SessionWatchRow {
  return { ...row, rowKey: `k-${row.sessionId}`, sourceDevice: 'zion', previous: false, resumable: true, unwatched: false, viewingIn: null, recovery: null } as SessionWatchRow;
}

async function project(row: ActiveSession): Promise<FeedWatchEnvelope[]> {
  return projectSessionEnvelope(
    { version: 1, type: 'upsert', streamId: 's', sequence: 1, capturedAt: Date.now(), scope: 'zion', rowKey: `k-${row.sessionId}`, row: watchRow(row) },
    new FeedWatchState(),
  );
}

const DONE = 'fixture-trivial-done';
const PENDING = 'fixture-permission-pending';
const PROSE = 'fixture-prose-question';
const NOW = Date.parse('2026-09-10T10:02:04.000Z');
const DECLARED = 'fixture-declared-ask';
const DECLARED_NOW = Date.parse('2026-12-07T13:35:00.000Z');
const ASK = 'fixture-ask-esc';
const ASK_NOW = Date.parse('2026-12-20T09:01:00.000Z');

beforeEach(() => {
  clearLiveSignalsCacheForTest();
  fs.rmSync(getFeedDir(), { recursive: true, force: true });
});

describe('a completed trivial task followed by an idle_prompt is not a request', () => {
  it('the transcript reads as a finished turn and the on-disk idle_prompt block yields no attention item', () => {
    installBlock('block-idle-prompt.json', DONE);
    const row = liveRow(DONE, transcript('claude-trivial-done.jsonl', '2026-09-10T10:00:04.505Z'), NOW);
    expect(row.activity).toBe('idle');
    expect(row.awaitingReason).toBeUndefined();
    expect(row.lastEventMs).toBe(Date.parse('2026-09-10T10:00:02.000Z'));
    const block = readBlock(blockIdForSession(DONE), getFeedDir());
    expect(block).toMatchObject({ kind: 'notification', notificationType: 'idle_prompt' });
    expect(reconcileAttention({ block, session: row, nowMs: NOW })).toBeUndefined();
  });

  it('the daemon notifier posts no banner for it, and the stream projection removes rather than upserts attention', async () => {
    installBlock('block-idle-prompt.json', DONE);
    const row = liveRow(DONE, transcript('claude-trivial-done.jsonl', '2026-09-10T10:00:04.505Z'), NOW);
    const posts: DesktopNotification[] = [];
    const ledgerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'attention-truth-ledger-'));
    scratch.push(ledgerDir);
    const service = new AttentionNotifyService({ getSessions: async () => [row], notify: (n) => posts.push(n), feedRoot: getFeedDir(), ledgerDir, now: () => NOW, settings: postAtOnce, gc: () => {} });
    await service.tick({ log: () => {} }, new AbortController().signal);
    expect(posts).toEqual([]);
    expect(fs.existsSync(ledgerDir) ? fs.readdirSync(ledgerDir) : []).toEqual([]);

    const envelopes = await project(row);
    expect(envelopes.map((e) => e.type)).toEqual(['agent.upsert', 'attention.remove']);
  });
});

describe('a real permission prompt is a permission with the harness choices, until the transcript moves past it', () => {
  it('reconciles to `permission` keyed on the block generation, and the notifier posts one approvable banner', async () => {
    installBlock('block-permission-prompt.json', PENDING);
    const row = liveRow(PENDING, transcript('claude-permission-pending.jsonl', '2026-09-10T10:00:03.000Z'), NOW);
    expect(row.activity).toBe('working');
    expect(row.awaitingReason).toBeUndefined();
    expect(row.lastEventMs).toBe(Date.parse('2026-09-10T10:00:03.000Z'));

    const block = readBlock(blockIdForSession(PENDING), getFeedDir());
    const item = reconcileAttention({ block, session: row, nowMs: NOW })!;
    expect(item).toMatchObject({
      kind: 'permission', source: 'hook', state: 'open', sessionId: PENDING,
      key: `zion/${PENDING}/2026-09-10T10:00:05.250000+00:00`,
    });
    expect(item.question?.text).toBe('Claude needs approval to run Bash: bun test');
    expect(item.choices).toEqual([
      { id: 'approve', label: 'Approve', deliveryKey: '1' },
      { id: 'approve-session', label: 'Approve for session', deliveryKey: '2' },
      { id: 'deny', label: 'Deny', deliveryKey: 'esc' },
    ]);

    const posts: DesktopNotification[] = [];
    const ledgerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'attention-truth-ledger-'));
    scratch.push(ledgerDir);
    const service = new AttentionNotifyService({ getSessions: async () => [row], notify: (n) => posts.push(n), feedRoot: getFeedDir(), ledgerDir, now: () => NOW, settings: postAtOnce, gc: () => {} });
    await service.tick({ log: () => {} }, new AbortController().signal);
    await service.tick({ log: () => {} }, new AbortController().signal);
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ category: 'permission', key: item.key, sessionId: PENDING, body: 'Claude needs approval to run Bash: bun test' });
    expect(posts[0].choices?.map((c) => c.id)).toEqual(['approve', 'approve-session', 'deny']);

    const envelopes = await project(row);
    expect(envelopes.map((e) => e.type)).toEqual(['agent.upsert', 'attention.upsert']);
    const upsert = envelopes[1] as Extract<FeedWatchEnvelope, { type: 'attention.upsert' }>;
    expect(upsert.attention).toMatchObject({ kind: 'permission', key: item.key });
  });

  it('the tool result the operator\'s approval produces resolves the record, whatever the block file still says', async () => {
    installBlock('block-permission-prompt.json', PENDING);
    const file = transcript('claude-permission-pending.jsonl', '2026-09-10T10:00:03.000Z');
    fs.appendFileSync(file, fs.readFileSync(path.join(TESTDATA, 'claude-permission-approved-tail.jsonl')));
    const mtime = new Date(Date.parse('2026-09-10T10:00:42.000Z'));
    fs.utimesSync(file, mtime, mtime);
    const row = liveRow(PENDING, file, NOW);
    expect(row.lastEventMs).toBe(Date.parse('2026-09-10T10:00:41.000Z'));

    const block = readBlock(blockIdForSession(PENDING), getFeedDir());
    expect(block).toBeDefined();
    expect(reconcileAttention({ block, session: row, nowMs: NOW })).toBeUndefined();
    const envelopes = await project(row);
    expect(envelopes.map((e) => e.type)).toEqual(['agent.upsert', 'attention.remove']);
  });

  it('a dismissed banner does not resolve it: the ledger only stops re-posting, the record stays until evidence arrives', async () => {
    installBlock('block-permission-prompt.json', PENDING);
    const row = liveRow(PENDING, transcript('claude-permission-pending.jsonl', '2026-09-10T10:00:03.000Z'), NOW);
    const posts: DesktopNotification[] = [];
    const ledgerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'attention-truth-ledger-'));
    scratch.push(ledgerDir);
    const service = new AttentionNotifyService({ getSessions: async () => [row], notify: (n) => posts.push(n), feedRoot: getFeedDir(), ledgerDir, now: () => NOW, settings: postAtOnce, gc: () => {} });
    await service.tick({ log: () => {} }, new AbortController().signal);
    expect(posts).toHaveLength(1);
    const later = NOW + 10 * 60_000;
    const item = reconcileAttention({ block: readBlock(blockIdForSession(PENDING), getFeedDir()), session: row, nowMs: later });
    expect(item).toMatchObject({ kind: 'permission', key: posts[0].key });
  });
});

describe('a time-based inference expires from the transcript stamps, not the file mtime', () => {
  it('a Claude prose question is the Stop hook\'s turn verdict, and it does not decay while nobody answers', () => {
    const file = transcript('claude-prose-question.jsonl', '2026-09-10T10:00:08.000Z');
    const askedMs = Date.parse('2026-09-10T10:00:06.000Z');

    const judgedDone = { ...liveRow(PROSE, file, askedMs + 10 * 60_000), turnVerdict: { kind: 'done' as const, quote: '', choices: [], atMs: askedMs + 9_000 } };
    expect(reconcileAttention({ session: judgedDone, nowMs: askedMs + 10 * 60_000 })).toBeUndefined();

    const verdict = { kind: 'asks' as const, quote: 'Which browser data directory should I use?', choices: [], atMs: askedMs + 9_000 };
    for (const nowMs of [askedMs + 10 * 60_000, askedMs + 2 * 60 * 60_000]) {
      const item = reconcileAttention({ session: { ...liveRow(PROSE, file, nowMs), turnVerdict: verdict }, nowMs })!;
      expect(item).toMatchObject({ kind: 'question', source: 'lifecycle', state: 'open' });
      expect(item.question?.text).toContain('Which browser data directory should I use');
      expect(item.choices).toBeUndefined();
    }
  });
});

describe('a declared ask stays open until the owner writes after it (PHNX-4439)', () => {
  it('an agent that posted --blocked and kept running tools is still blocked', async () => {
    installBlock('block-declared-ask.json', DECLARED);
    const row = liveRow(DECLARED, transcript('claude-declared-ask-agent-only.jsonl', '2026-12-07T13:30:00.000Z'), DECLARED_NOW);
    expect(row.lastEventMs).toBeGreaterThan(Date.parse('2026-12-07T13:20:04.800Z'));

    const block = readBlock(blockIdForSession(DECLARED), getFeedDir());
    expect(reconcileAttention({ block, session: row, nowMs: DECLARED_NOW })).toMatchObject({
      kind: 'declared', source: 'declared', state: 'open',
      question: { text: 'Then click Submit Application on the listing page; I cannot reach it from here.' },
    });
    const envelopes = await project(row);
    expect(envelopes.map((e) => e.type)).toEqual(['agent.upsert', 'attention.upsert']);
  });

  it('the owner typing into the terminal after the ask closes it, and the stream removes the card', async () => {
    installBlock('block-declared-ask.json', DECLARED);
    const file = transcript('claude-declared-ask-agent-only.jsonl', '2026-12-07T13:30:00.000Z');
    fs.appendFileSync(file, fs.readFileSync(path.join(TESTDATA, 'claude-declared-ask-owner-reply-tail.jsonl')));
    const mtime = new Date(Date.parse('2026-12-07T13:34:15.000Z'));
    fs.utimesSync(file, mtime, mtime);
    const row = liveRow(DECLARED, file, DECLARED_NOW);
    expect(row.userTurns?.at(-1)?.text).toBe("What, didn't we publish it???");

    const block = readBlock(blockIdForSession(DECLARED), getFeedDir());
    expect(block).toMatchObject({ kind: 'declared', state: 'open' });
    expect(reconcileAttention({ block, session: row, nowMs: DECLARED_NOW })).toBeUndefined();
    const envelopes = await project(row);
    expect(envelopes.map((e) => e.type)).toEqual(['agent.upsert', 'attention.remove']);
  });
});

describe('an AskUserQuestion picker closed with Esc leaves no card behind (PHNX-4829)', () => {
  // Claude Code fires no PostToolUse, Stop or UserPromptSubmit on that Esc, so the hook's block
  // file stays on disk until the owner next types; the rejected tool result is what closes it.
  it('the open picker is a question card with its options, and the notifier posts it', async () => {
    installBlock('block-askuserquestion.json', ASK);
    const row = liveRow(ASK, transcript('claude-askuserquestion-pending.jsonl', '2026-12-20T09:00:21.000Z'), ASK_NOW);
    expect(row).toMatchObject({ activity: 'waiting_input', awaitingReason: 'question' });
    const item = reconcileAttention({ block: readBlock(blockIdForSession(ASK), getFeedDir()), session: row, nowMs: ASK_NOW })!;
    expect(item).toMatchObject({ kind: 'question', source: 'hook', state: 'open', key: `zion/${ASK}/2026-12-20T09:00:21.400000+00:00` });
    expect(item.choices?.map((c) => c.label)).toEqual(['users', 'orders']);
    expect((await project(row)).map((e) => e.type)).toEqual(['agent.upsert', 'attention.upsert']);
  });

  it('after the Esc the card and its banner go, though the block file is still there', async () => {
    installBlock('block-askuserquestion.json', ASK);
    const file = transcript('claude-askuserquestion-pending.jsonl', '2026-12-20T09:00:21.000Z');
    const pending = liveRow(ASK, file, ASK_NOW);
    const posts: DesktopNotification[] = [];
    const withdrawn: string[] = [];
    const ledgerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'attention-truth-ledger-'));
    scratch.push(ledgerDir);
    let rows = [pending];
    let nowMs = ASK_NOW;
    const service = new AttentionNotifyService({
      getSessions: async () => rows, notify: (n) => posts.push(n), withdraw: (keys) => withdrawn.push(...keys),
      feedRoot: getFeedDir(), ledgerDir, now: () => nowMs, settings: postAtOnce, gc: () => {},
    });
    await service.tick({ log: () => {} }, new AbortController().signal);
    expect(posts.map((p) => p.key)).toEqual([`zion/${ASK}/2026-12-20T09:00:21.400000+00:00`]);

    fs.appendFileSync(file, fs.readFileSync(path.join(TESTDATA, 'claude-askuserquestion-esc-tail.jsonl')));
    const mtime = new Date(Date.parse('2026-12-20T09:03:41.000Z'));
    fs.utimesSync(file, mtime, mtime);
    for (const later of [Date.parse('2026-12-20T09:03:50.000Z'), Date.parse('2026-12-20T11:04:00.000Z')]) {
      clearLiveSignalsCacheForTest();
      const row = liveRow(ASK, file, later);
      expect(row).toMatchObject({ activity: 'idle', lastEventMs: Date.parse('2026-12-20T09:03:40.005Z') });
      expect(row.awaitingReason).toBeUndefined();
      expect(readBlock(blockIdForSession(ASK), getFeedDir())).toMatchObject({ kind: 'question' });
      expect(reconcileAttention({ block: readBlock(blockIdForSession(ASK), getFeedDir()), session: row, nowMs: later })).toBeUndefined();
      expect((await project(row)).map((e) => e.type)).toEqual(['agent.upsert', 'attention.remove']);
      rows = [row];
      nowMs = later;
      await service.tick({ log: () => {} }, new AbortController().signal);
    }
    expect(withdrawn).toEqual([posts[0].key]);
    expect(posts).toHaveLength(1);
  });

  it('agents feed lists the open picker and drops it after the Esc, though the block file stays', () => {
    installBlock('block-askuserquestion.json', ASK);
    const file = transcript('claude-askuserquestion-pending.jsonl', '2026-12-20T09:00:21.000Z');
    const listed = () => prepareLocalFeedBlocks(listBlocks(getFeedDir()), { includeLocal: true, sessions: [liveRow(ASK, file, ASK_NOW)] });
    expect(listed().visible.map((b) => b.sessionId)).toEqual([ASK]);

    fs.appendFileSync(file, fs.readFileSync(path.join(TESTDATA, 'claude-askuserquestion-esc-tail.jsonl')));
    clearLiveSignalsCacheForTest();
    const after = listed();
    expect(after.visible).toEqual([]);
    expect(after.dispatch).toEqual([]);
    expect(listBlocks(getFeedDir()).map((b) => b.sessionId)).toEqual([ASK]);
    expect(prepareLocalFeedBlocks(listBlocks(getFeedDir()), { includeLocal: true }).visible.map((b) => b.sessionId)).toEqual([ASK]);
  });
});

describe('19 labelled cards through the recorded stop-judge verdict and the attention path (PHNX-4829)', () => {
  const cards = JSON.parse(fs.readFileSync(path.join(TESTDATA, 'turn-cards.json'), 'utf8')) as Array<{ id: string; label: 'asks' | 'not'; final: string }>;
  const judged = JSON.parse(fs.readFileSync(path.join(TESTDATA, 'turn-cards.verdicts.json'), 'utf8')) as {
    verdicts: Array<{ id: string; kind: 'asks' | 'not_done' | 'waiting' | 'done' | 'unjudged'; quote: string; choices: string[] }>;
  };
  const atMs = Date.parse('2026-12-23T12:00:00.000Z');
  const cardFor = (id: string) => {
    const v = judged.verdicts.find((x) => x.id === id)!;
    const session = {
      context: 'terminal', kind: 'claude', host: 'zion', sessionId: `card-${id}`, pidAlive: true, status: 'idle', activity: 'idle',
      lastEventMs: atMs - 1_000, turnVerdict: { kind: v.kind, quote: v.quote, choices: v.choices, atMs },
    } as ActiveSession;
    return { v, item: reconcileAttention({ session, nowMs: atMs + 60_000 }) };
  };

  it('every card the owner must answer opens a card and none of the other four does', () => {
    expect(cards).toHaveLength(19);
    expect(judged.verdicts.map((v) => v.id)).toEqual(cards.map((c) => c.id));
    const table = { asks: { card: 0, none: 0 }, not: { card: 0, none: 0 } };
    for (const c of cards) table[c.label][cardFor(c.id).item ? 'card' : 'none'] += 1;
    expect(table).toEqual({ asks: { card: 15, none: 0 }, not: { card: 0, none: 4 } });
  });

  it('an asks verdict shows the agent\'s question; a push-back shows the step as Not done', () => {
    const asks = cardFor('c02-pick-design');
    const pushed = cardFor('c01-merge');
    expect([asks.v.kind, pushed.v.kind]).toEqual(['asks', 'not_done']);
    for (const { v, item } of [asks, pushed]) {
      expect(item).toMatchObject({ kind: 'question', source: 'lifecycle', state: 'open' });
      expect(item!.question?.text).toBe(v.quote);
    }
    expect(asks.item!.question?.header).toBeUndefined();
    expect(pushed.item!.question?.header).toBe('Not done');
  });
});
