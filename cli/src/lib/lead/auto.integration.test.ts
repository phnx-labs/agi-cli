import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LeadHost, draftTurnText } from './host.js';
import { runConfirm } from './act.js';
import { readAutoActions, writeLeadMode, type AutoAction } from './auto.js';
import { confirmsDir, ensureLeadDir, type LeadPaths } from './paths.js';
import type { ConfirmRecord } from './confirm.js';
import { readLeadDraft } from './drafts.js';
import { readHistory } from './store.js';
import { reviewArgv } from './shapes.js';
import { toolAnswer, toolReview, toolSend, toolStop } from './tools.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const PROJECT = 'demo';
const ROW_ID = 'abcd1234-0000-4000-8000-000000000001';
const RELEASER_ID = 'cccc0000-0000-4000-8000-000000000004';
const DB_KEY = `box-a/${ROW_ID}/4`;
const REVIEW_KEY = `box-a/${ROW_ID}/pr12:REVIEW_REQUIRED`;
const PUBLISH_KEY = `box-a/${RELEASER_ID}/5`;
const PR_URL = 'https://github.com/acme/demo/pull/12';
const DEF = { name: PROJECT, repo: 'acme/demo', linear: { name: 'Demo' } };
const DELAY_MS = 300;

let host: LeadHost;
let paths: LeadPaths;
const ran: string[][] = [];
const ctx = () => ({ project: PROJECT, def: DEF, paths });

function auto(token: string): AutoAction | undefined {
  return readAutoActions(paths).find((a) => a.token === token);
}

function lastHeld(): ConfirmRecord {
  return fs.readdirSync(confirmsDir()).filter((n) => n.endsWith('.json'))
    .map((n) => JSON.parse(fs.readFileSync(path.join(confirmsDir(), n), 'utf-8')) as ConfirmRecord)
    .sort((a, b) => b.createdAtMs - a.createdAtMs)[0]!;
}

async function settled(token: string): Promise<AutoAction> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const a = auto(token);
    if (a && a.state !== 'pending') return a;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`auto action ${token} never settled: ${JSON.stringify(auto(token))}`);
}

describe('Lead auto mode', () => {
  beforeAll(async () => {
    paths = ensureLeadDir(PROJECT);
    host = new LeadHost({
      project: PROJECT,
      def: DEF,
      paths,
      model: 'sonnet',
      version: '9.9.9-test',
      harness: (args) => ({ command: process.execPath, args: [path.join(here, 'testdata', 'fake-claude.mjs'), ...args] }),
      feed: { command: process.execPath, args: [path.join(here, 'testdata', 'fake-feed.mjs'), '--review'] },
      childEnv: { PATH: process.env.PATH, HOME: process.env.HOME },
      teamKey: 'PHNX',
      fetchTickets: async () => [],
      fetchPrs: async () => [],
      launch: (args) => { ran.push(args); return { command: process.execPath, args: ['-e', 'process.exit(0)'] }; },
      autoDelayMs: DELAY_MS,
    });
    await host.start();
  });

  afterAll(async () => {
    await host.shutdown();
  });

  it('defaults to ask: a review is held for Confirm, and confirm starts the reviewer on that PR', async () => {
    expect(host.status().mode).toBe('ask');
    const out = await toolReview(ctx(), REVIEW_KEY);
    expect(out).toContain('Queued for the owner\'s Confirm: Review acme/demo#12');
    const held = lastHeld();
    expect(held).toMatchObject({ action: 'review', key: REVIEW_KEY, sessionId: ROW_ID, argv: reviewArgv(PR_URL, PROJECT) });
    expect(held.argv.slice(0, 2)).toEqual(['run', 'claude']);
    expect(held.argv.slice(3)).toEqual(['--headless', '-P', PROJECT, '--mode', 'edit']);
    expect(held.argv[2]).toMatch(/independent reviewer.*comment on the pull request.*Do not merge/);
    expect(auto(held.token)).toBeUndefined();
    const spawned: string[][] = [];
    const events: Array<{ type: string; text?: string }> = [];
    expect(await runConfirm(held.token, (e) => events.push(e), (args) => { spawned.push(args); return { command: process.execPath, args: ['-e', ''] }; })).toBe(true);
    expect(spawned).toEqual([held.argv]);
    expect(events.find((e) => e.type === 'done')?.text).toMatch(/^Started a reviewer \(claude\) on acme\/demo#12\. Log: /);
  });

  it('refuses to start a reviewer for an ask that is not a review request', async () => {
    await expect(toolReview(ctx(), DB_KEY)).rejects.toThrow(/is a question, not a review request/);
  });

  it('runs an answer itself after the delay, recording pending then done, and a late undo says it already ran', async () => {
    writeLeadMode(paths, 'auto');
    const before = ran.length;
    const out = await toolAnswer(ctx(), DB_KEY, { choice: '1' });
    expect(out).toContain('goes ahead automatically in 5 s unless the owner undoes it');
    const held = lastHeld();
    const pending = host.status().auto[0];
    expect(pending).toMatchObject({ token: held.token, action: 'answer', key: DB_KEY, sessionId: ROW_ID, detail: 'Staging', state: 'pending' });
    expect(pending.runAtMs).toBeGreaterThan(Date.now() - DELAY_MS);
    expect(ran.length).toBe(before);
    const done = await settled(held.token);
    expect(done.state).toBe('done');
    expect(ran.slice(before)).toEqual([['feed', 'answer', DB_KEY, '--choice', '1', '--json']]);
    expect(readHistory(paths).at(-1)?.ask).toBe(`auto ${held.token}: ${held.label}`);
    await expect(runConfirm(held.token, () => {}, undefined, { cancel: true })).rejects.toThrow(/^Too late to undo: Answer “Fix the flaky login test”: it already ran at /);
  });

  it('undoes a pending answer: nothing runs, it reads cancelled, and the draft stays on the card', async () => {
    writeLeadMode(paths, 'auto');
    const before = ran.length;
    await toolAnswer(ctx(), DB_KEY, { text: 'use staging' });
    const held = lastHeld();
    expect(auto(held.token)?.state).toBe('pending');
    const events: Array<{ type: string; text?: string }> = [];
    expect(await runConfirm(held.token, (e) => events.push(e), undefined, { cancel: true })).toBe(true);
    expect(events.find((e) => e.type === 'done')?.text).toBe('Undone: Answer “Fix the flaky login test”. Nothing was sent; the draft stays on the card.');
    expect(auto(held.token)?.state).toBe('cancelled');
    await expect(runConfirm(held.token, () => {}, undefined, { cancel: true })).rejects.toThrow(/^Already undone: Answer “Fix the flaky login test”, at /);
    expect(readLeadDraft(DB_KEY)).toMatchObject({ text: 'use staging' });
    await new Promise((r) => setTimeout(r, DELAY_MS * 3));
    expect(ran.length).toBe(before);
    expect(auto(held.token)?.state).toBe('cancelled');
  });

  it('sends a message itself, but holds one about an owner-only subject or to a session waiting on one', async () => {
    writeLeadMode(paths, 'auto');
    const before = ran.length;
    expect(await toolSend(ctx(), 'abcd1234', 'rebase on main and rerun the tests')).toContain('goes ahead automatically');
    const sent = lastHeld();
    expect((await settled(sent.token)).state).toBe('done');
    expect(ran.slice(before)).toEqual([sent.argv]);

    expect(await toolSend(ctx(), 'abcd1234', 'delete the old branch')).toContain('touches deleting, which is the owner\'s call');
    expect(auto(lastHeld().token)).toBeUndefined();
    expect(await toolSend(ctx(), 'cccc0000', 'go ahead')).toContain('touches publishing');
    expect(await toolAnswer(ctx(), PUBLISH_KEY, { text: 'yes' })).toContain('touches publishing');
    const held = lastHeld();
    expect(auto(held.token)).toBeUndefined();
    expect(readLeadDraft(PUBLISH_KEY)).toMatchObject({ text: 'yes' });
    await new Promise((r) => setTimeout(r, DELAY_MS * 3));
    expect(ran.length).toBe(before + 1);
  });

  it('never runs a stop itself', async () => {
    writeLeadMode(paths, 'auto');
    expect(await toolStop(ctx(), 'abcd1234')).toContain('Queued for the owner\'s Confirm: Stop');
    expect(auto(lastHeld().token)).toBeUndefined();
  });

  it('starts a reviewer itself in auto mode', async () => {
    writeLeadMode(paths, 'auto');
    const before = ran.length;
    expect(await toolReview(ctx(), REVIEW_KEY)).toContain('Auto mode: Review acme/demo#12 goes ahead automatically');
    const held = lastHeld();
    expect(auto(held.token)).toMatchObject({ action: 'review', key: REVIEW_KEY, state: 'pending' });
    expect((await settled(held.token)).state).toBe('done');
    expect(ran.slice(before)).toEqual([reviewArgv(PR_URL, PROJECT)]);
    expect(host.status().auto.map((a) => a.state).slice(0, 1)).toEqual(['done']);
  });

  it('tells a drafting turn in auto mode that answers and reviews go out on their own, and keeps the ask-mode wording otherwise', () => {
    const autoText = draftTurnText(['- ask'], 'auto');
    expect(autoText).toMatch(/sent automatically 5 s later unless the owner undoes it/);
    expect(autoText).toMatch(/agents lead tool review --key <key>/);
    expect(autoText).toMatch(/credentials or sign-ins/);
    const askText = draftTurnText(['- ask'], 'ask');
    expect(askText).toMatch(/nothing is delivered until they do/);
    expect(askText).not.toMatch(/automatically/);
  });
});
