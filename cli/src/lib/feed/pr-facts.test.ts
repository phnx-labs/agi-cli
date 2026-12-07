import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'feed-pr-facts-'));
process.env.HOME = TEST_HOME;

import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { ActiveSession } from '../session/active.js';
import { getActivityDir, getFeedDir } from '../state.js';
import {
  cachedPrFacts, prFactBackoffMs, prRefsForRow, refreshPrFacts, resetPrFactCache,
  PR_FACT_BACKOFF_MAX_MS, PR_FACT_SETTLED_TTL_MS, PR_FACTS_PER_PASS,
} from './pr-facts.js';
import { PR_STATUS_TTL_MS } from './pr-status.js';
import { watchLocalFeed, type FeedWatchEnvelope } from './watch.js';

afterAll(() => { fs.rmSync(TEST_HOME, { recursive: true, force: true }); });
beforeEach(() => resetPrFactCache());

const testdata = (name: string) => fs.readFileSync(path.join(__dirname, 'testdata', name), 'utf8');
const HEADERS = testdata('pr-facts-headers.txt').trimEnd();
const withHeaders = (body: string) => `${HEADERS}\n\n${body}`;
const RECORDED = withHeaders(testdata('pr-facts-graphql.json'));
const RATE_LIMITED = testdata('pr-facts-rate-limited.txt');
const RATE_LIMIT_RESET_MS = 1796650000 * 1000;

const url = (repo: string, n: number) => `https://github.com/phnx-labs/${repo}/pull/${n}`;
const touched = (repo: string, n: number) => ({ url: url(repo, n), number: n, repo: `phnx-labs/${repo}`, action: 'merged' as const });

const recordedRow = {
  pr: { url: url('agents-cli', 4120), number: 4120 },
  touchedPrs: [
    touched('agents-cli', 4098), touched('agents-cli', 999999), touched('agi-ext', 248),
    touched('no-such-private-repo', 1), touched('agents-cli', 4120),
  ],
};

function recordedGh(calls: string[][]) {
  return async (args: string[]) => {
    calls.push(args);
    if (args[0] !== 'api' || args[1] !== 'graphql') throw new Error('unexpected gh call');
    throw Object.assign(new Error('gh exited 1'), { stdout: RECORDED });
  };
}

const queryOf = (args: string[]) => args.find((a) => a.startsWith('query='))!;

describe('PR facts', () => {
  it('reads a batch in one aliased query, and a missing or unreadable PR has no fact', async () => {
    const calls: string[][] = [];
    expect(await refreshPrFacts([recordedRow], { gh: recordedGh(calls), nowMs: 0 })).toBe(true);
    expect(calls).toHaveLength(1);
    const facts = cachedPrFacts(recordedRow);
    expect(facts.map((f) => [f.repo, f.number, f.state, f.created])).toEqual([
      ['phnx-labs/agents-cli', 4120, 'merged', true],
      ['phnx-labs/agents-cli', 4098, 'open', false],
      ['phnx-labs/agi-ext', 248, 'merged', false],
    ]);
    expect(facts[0]).toMatchObject({
      title: "feat(sessions): carry the stop judge's goal read on turnVerdict.goal",
      commits: 3, updatedAtMs: Date.parse('2026-12-06T12:53:00Z'), author: 'muqsitnawaz',
    });
    expect(facts[0]!.mergedAtMs).toBeGreaterThan(0);
    expect(facts[1]!.mergedAtMs).toBeUndefined();
  });

  it('marks a PR created only when the session opened it, never from touches', () => {
    const refs = prRefsForRow({ prs: [{ url: url('agents-cli', 1) }, { url: url('agents-cli', 2) }], touchedPrs: [touched('agents-cli', 2), touched('agents-cli', 3)] });
    expect(refs.map((r) => [r.number, r.created])).toEqual([[1, true], [2, true], [3, false]]);
  });

  it('splits more than ten PRs into one query per batch of ten', async () => {
    const calls: string[][] = [];
    const row = { touchedPrs: Array.from({ length: 23 }, (_, i) => touched(i % 2 ? 'agents-cli' : 'agi-ext', i + 1)) };
    await refreshPrFacts([row], { gh: async (args) => { calls.push(args); return withHeaders('{"data":{}}'); }, nowMs: 0 });
    expect(calls).toHaveLength(3);
    expect(calls.map((c) => queryOf(c).match(/pullRequest\(/g)!.length)).toEqual([10, 10, 3]);
    expect(queryOf(calls[0]!)).toContain('repository(owner: "phnx-labs", name: "agi-ext")');
    expect(queryOf(calls[0]!)).toContain('repository(owner: "phnx-labs", name: "agents-cli")');
  });

  it('caps a row at 50 PRs', () => {
    const row = { touchedPrs: Array.from({ length: 80 }, (_, i) => touched('agents-cli', i + 1)) };
    expect(prRefsForRow(row)).toHaveLength(50);
  });

  it('reuses a fresh fact, re-reads an open PR after its TTL, and keeps a merged one far longer', async () => {
    const calls: string[][] = [];
    await refreshPrFacts([recordedRow], { gh: recordedGh(calls), nowMs: 0 });
    await refreshPrFacts([recordedRow], { gh: recordedGh(calls), nowMs: PR_STATUS_TTL_MS - 1 });
    expect(calls).toHaveLength(1);
    await refreshPrFacts([recordedRow], { gh: recordedGh(calls), nowMs: PR_STATUS_TTL_MS + 1 });
    expect(calls).toHaveLength(2);
    const reread = queryOf(calls[1]!);
    expect(reread).toContain('pr4098:');
    expect(reread).not.toContain('pr4120:');
    expect(reread).not.toContain('pr248:');
    expect(reread).not.toContain('pr999999:');
    expect(reread).not.toContain('pr1:');
    await refreshPrFacts([recordedRow], { gh: recordedGh(calls), nowMs: PR_FACT_SETTLED_TTL_MS + 1 });
    expect(queryOf(calls[2]!)).toContain('pr4120:');
    expect(queryOf(calls[2]!)).toContain('pr999999:');
  });

  it('asks only for the fields a fact reads', async () => {
    const calls: string[][] = [];
    await refreshPrFacts([recordedRow], { gh: recordedGh(calls), nowMs: 0 });
    const query = queryOf(calls[0]!);
    for (const unused of ['body', 'autoMergeRequest', 'mergeStateStatus', 'createdAt', 'avatarUrl']) expect(query).not.toContain(unused);
    expect(calls[0]!.slice(0, 3)).toEqual(['api', 'graphql', '-i']);
  });

  it('backs off a failing read exponentially to 15 minutes and resets on success', async () => {
    const row = { touchedPrs: [touched('agents-cli', 4098)] };
    const calls: number[] = [];
    let fail = true;
    const gh = async () => {
      calls.push(calls.length);
      if (fail) throw new Error('connect ETIMEDOUT');
      throw Object.assign(new Error('gh exited 1'), { stdout: RECORDED });
    };
    let now = 0;
    const tickAt = async (at: number) => { now = at; await refreshPrFacts([row], { gh, nowMs: now }); };
    await tickAt(0);
    await tickAt(PR_STATUS_TTL_MS - 1);
    expect(calls).toHaveLength(1);
    await tickAt(PR_STATUS_TTL_MS);
    expect(calls).toHaveLength(2);
    await tickAt(PR_STATUS_TTL_MS + 2 * PR_STATUS_TTL_MS - 1);
    expect(calls).toHaveLength(2);
    await tickAt(3 * PR_STATUS_TTL_MS);
    expect(calls).toHaveLength(3);
    expect([1, 2, 3, 4, 5, 6, 30].map(prFactBackoffMs)).toEqual([45_000, 90_000, 180_000, 360_000, 720_000, PR_FACT_BACKOFF_MAX_MS, PR_FACT_BACKOFF_MAX_MS]);
    fail = false;
    await tickAt(3 * PR_STATUS_TTL_MS + 4 * PR_STATUS_TTL_MS);
    expect(calls).toHaveLength(4);
    expect(cachedPrFacts(row).map((f) => f.number)).toEqual([4098]);
    await tickAt(now + PR_STATUS_TTL_MS);
    expect(calls).toHaveLength(5);
  });

  it('waits for the rate-limit reset GitHub reports before any further read', async () => {
    const calls: string[][] = [];
    const limited = async (args: string[]) => { calls.push(args); throw Object.assign(new Error('gh exited 1'), { stdout: RATE_LIMITED }); };
    const start = RATE_LIMIT_RESET_MS - 30 * 60_000;
    await refreshPrFacts([recordedRow], { gh: limited, nowMs: start });
    expect(calls).toHaveLength(1);
    expect(cachedPrFacts(recordedRow)).toEqual([]);
    const other = { touchedPrs: [touched('agi-ext', 1)] };
    expect(await refreshPrFacts([recordedRow, other], { gh: limited, nowMs: start + PR_FACT_BACKOFF_MAX_MS })).toBe(false);
    expect(calls).toHaveLength(1);
    await refreshPrFacts([recordedRow, other], { gh: recordedGh(calls), nowMs: RATE_LIMIT_RESET_MS });
    expect(calls).toHaveLength(2);
    expect(cachedPrFacts(recordedRow).map((f) => f.number)).toEqual([4120, 4098, 248]);
  });

  it('sends at most 30 PRs per pass, live rows first then newest, and the rest on later passes', async () => {
    const calls: string[][] = [];
    const gh = async (args: string[]) => { calls.push(args); return withHeaders('{"data":{}}'); };
    const prs = (from: number, n: number) => Array.from({ length: n }, (_, i) => touched('agents-cli', from + i));
    const previousNewest = { previous: true, lastActivityMs: 300, touchedPrs: prs(100, 20) };
    const liveOld = { previous: false, lastActivityMs: 100, touchedPrs: prs(200, 20) };
    const liveNew = { previous: false, lastActivityMs: 200, touchedPrs: prs(300, 5) };
    await refreshPrFacts([previousNewest, liveOld, liveNew], { gh, nowMs: 0 });
    const asked = (from: number) => calls.slice(from).flatMap((c) => [...queryOf(c).matchAll(/pr(\d+):/g)].map((m) => Number(m[1])));
    const first = asked(0);
    expect(calls).toHaveLength(3);
    expect(first).toHaveLength(PR_FACTS_PER_PASS);
    expect(first.slice(0, 5)).toEqual([300, 301, 302, 303, 304]);
    expect(first.slice(5, 25)).toEqual(Array.from({ length: 20 }, (_, i) => 200 + i));
    expect(first.slice(25)).toEqual([100, 101, 102, 103, 104]);
    await refreshPrFacts([previousNewest, liveOld, liveNew], { gh, nowMs: 1 });
    expect(asked(3)).toEqual(Array.from({ length: 15 }, (_, i) => 105 + i));
  });

  it('keeps the last fact through one missing node, and drops it on the second', async () => {
    await refreshPrFacts([recordedRow], { gh: recordedGh([]), nowMs: 0 });
    const vanished = async () => withHeaders('{"data":{"r0":{"pr4098":null}}}');
    const only4098 = { touchedPrs: [touched('agents-cli', 4098)] };
    await refreshPrFacts([only4098], { gh: vanished, nowMs: PR_STATUS_TTL_MS + 1 });
    expect(cachedPrFacts(only4098).map((f) => f.number)).toEqual([4098]);
    await refreshPrFacts([only4098], { gh: vanished, nowMs: 2 * PR_STATUS_TTL_MS + 2 });
    expect(cachedPrFacts(only4098)).toEqual([]);
  });

  it('keeps the last fact when the whole query fails, and has none before the first read', async () => {
    const fails = async () => { throw new Error('GraphQL: API rate limit already exceeded'); };
    await refreshPrFacts([recordedRow], { gh: fails, nowMs: 0 });
    expect(cachedPrFacts(recordedRow)).toEqual([]);
    resetPrFactCache();
    await refreshPrFacts([recordedRow], { gh: recordedGh([]), nowMs: 0 });
    await refreshPrFacts([recordedRow], { gh: fails, nowMs: PR_STATUS_TTL_MS + 1 });
    expect(cachedPrFacts(recordedRow).map((f) => f.number)).toEqual([4120, 4098, 248]);
  });

  it('upserts the row with prFacts once the facts arrive on feed watch', async () => {
    fs.mkdirSync(getActivityDir(), { recursive: true });
    fs.mkdirSync(getFeedDir(), { recursive: true });
    const session: ActiveSession = {
      context: 'terminal', kind: 'claude', sessionId: 'pr-facts-live', status: 'running', cwd: TEST_HOME, lastActivityMs: 10,
      ...recordedRow,
    };
    const events: FeedWatchEnvelope[] = [];
    const controller = new AbortController();
    const watching = watchLocalFeed({
      scope: 'test-box', signal: controller.signal, emit: (event) => events.push(event),
      activityPollMs: 25, reconcileMs: 3_600_000,
      gh: async (args) => {
        if (args[1] !== 'graphql') throw new Error('no pr view in this test');
        await new Promise((r) => setTimeout(r, 150));
        throw Object.assign(new Error('gh exited 1'), { stdout: RECORDED });
      },
      tools: { sources: { browserRows: () => [], computerRows: () => [] } },
      sessions: {
        journalPath: path.join(TEST_HOME, 'journal.jsonl'), journalPollMs: 10, heartbeatMs: 60_000,
        readCache: () => ({ version: 1, scope: 'test-box', capturedAt: 1, sessions: [session] }),
        readPrevious: () => [],
      },
    });
    const deadline = Date.now() + 5_000;
    const upsert = () => events.find((e): e is Extract<FeedWatchEnvelope, { type: 'agent.upsert' }> => e.type === 'agent.upsert' && Boolean(e.agent.prFacts));
    while (!upsert() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    controller.abort();
    await watching;
    const reset = events.find((e) => e.type === 'reset') as Extract<FeedWatchEnvelope, { type: 'reset' }>;
    expect(reset.agents[0]!.prFacts).toBeUndefined();
    expect(upsert()!.agent.prFacts!.map((f) => [f.number, f.state, f.created])).toEqual([[4120, 'merged', true], [4098, 'open', false], [248, 'merged', false]]);
  });
});
