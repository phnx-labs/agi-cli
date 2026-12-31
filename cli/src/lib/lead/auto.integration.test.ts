import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LeadHost, draftTurnText } from './host.js';
import { runConfirm, runReview } from './act.js';
import { handBackOverdue, readAutoActions, recordAutoAction, writeLeadMode, type AutoAction } from './auto.js';
import { confirmsDir, ensureLeadDir, type LeadPaths } from './paths.js';
import type { ConfirmRecord } from './confirm.js';
import { readLeadDraft, writeLeadDraft } from './drafts.js';
import { readHistory } from './store.js';
import { reviewArgv, reviewTask, reviewerArgv } from './shapes.js';
import { reviewNow, toolAnswer, toolReview, toolSend, toolStop } from './tools.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const PROJECT = 'demo';
const ROW_ID = 'abcd1234-0000-4000-8000-000000000001';
const RELEASER_ID = 'cccc0000-0000-4000-8000-000000000004';
const DB_KEY = `box-a/${ROW_ID}/4`;
const REVIEW_KEY = `box-a/${ROW_ID}/pr12:REVIEW_REQUIRED`;
const PUBLISH_KEY = `box-a/${RELEASER_ID}/5`;
const GREETING_KEY = `box-a/${ROW_ID}/6`;
const HELPER_ID = 'dddd0000-0000-4000-8000-000000000005';
const GATE_ID = 'aaaa0000-0000-4000-8000-000000000006';
const OTHER_ID = 'ffff0000-0000-4000-8000-000000000002';
const k = (session: string, generation: string) => `box-a/${session}/${generation}`;
const PR_URL = 'https://github.com/acme/demo/pull/12';
const DEF = { name: PROJECT, repo: 'acme/demo', linear: { name: 'Demo' } };
const DELAY_MS = 300;

let host: LeadHost;
let paths: LeadPaths;
const ran: string[][] = [];
let answerResult = '{"status":"delivered"}';
let inject: string;
const ctx = () => ({ project: PROJECT, def: DEF, paths });

function auto(token: string): AutoAction | undefined {
  return readAutoActions(paths).find((a) => a.token === token);
}

function lastHeld(): ConfirmRecord {
  return fs.readdirSync(confirmsDir()).filter((n) => n.endsWith('.json'))
    .map((n) => JSON.parse(fs.readFileSync(path.join(confirmsDir(), n), 'utf-8')) as ConfirmRecord)
    .sort((a, b) => b.createdAtMs - a.createdAtMs)[0]!;
}

async function settledOr(token: string, ready: (a: AutoAction) => boolean): Promise<AutoAction> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const a = auto(token);
    if (a && ready(a)) return a;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`auto action ${token} never got there: ${JSON.stringify(auto(token))}`);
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
    inject = path.join(paths.dir, 'feed-inject.ndjson');
    process.env.FAKE_FEED_INJECT = inject;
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
      launch: (args) => { ran.push(args); return { command: process.execPath, args: ['-e', `process.stdout.write(${JSON.stringify(answerResult)})`] }; },
      autoDelayMs: DELAY_MS,
    });
    await host.start();
  });

  afterAll(async () => {
    await host.shutdown();
  });

  it('defaults to ask: a review is held for Confirm, and confirm starts a reviewer limited to reading the PR and commenting', async () => {
    expect(host.status().mode).toBe('ask');
    const out = await toolReview(ctx(), REVIEW_KEY);
    expect(out).toContain('Queued for the owner\'s Confirm: Review acme/demo#12');
    const held = lastHeld();
    expect(held).toMatchObject({ action: 'review', key: REVIEW_KEY, sessionId: ROW_ID, argv: reviewArgv(PR_URL, PROJECT) });
    expect(held.argv).toEqual(['lead', 'review-run', PR_URL, '--project', PROJECT]);
    expect(auto(held.token)).toBeUndefined();
    const spawned: string[][] = [];
    const events: Array<{ type: string; text?: string }> = [];
    expect(await runConfirm(held.token, (e) => events.push(e), (args) => { spawned.push(args); return { command: process.execPath, args: ['-e', ''] }; })).toBe(true);
    expect(spawned).toEqual([[...held.argv, '--token', held.token, '--key', REVIEW_KEY]]);
    expect(events.find((e) => e.type === 'done')?.text).toMatch(/^Started a reviewer on acme\/demo#12; the Lead posts its review on the PR when it finishes\. Log: /);
    expect(auto(held.token)).toMatchObject({ action: 'review', state: 'pending', log: expect.any(String) });
  });

  it('refuses a reviewer for an ask that is not a review request, and for another project\'s ask', async () => {
    await expect(toolReview(ctx(), DB_KEY)).rejects.toThrow(/is a question, not a review request/);
    await expect(toolReview(ctx(), k(OTHER_ID, '13'))).rejects.toThrow(/is a question/);
  });

  it('runs an answer itself after the delay, recording pending then done, and a late undo says it already ran', async () => {
    writeLeadMode(paths, 'auto');
    const before = ran.length;
    const out = await toolAnswer(ctx(), k(ROW_ID, '18'), { choice: '1' });
    expect(out).toContain('goes ahead automatically in 5 s unless the owner undoes it');
    const held = lastHeld();
    const pending = host.status().auto[0];
    expect(pending).toMatchObject({ token: held.token, action: 'answer', key: k(ROW_ID, '18'), sessionId: ROW_ID, detail: 'fix/greeting', state: 'pending' });
    expect(ran.length).toBe(before);
    expect((await settled(held.token)).state).toBe('done');
    expect(ran.slice(before)).toEqual([['feed', 'answer', k(ROW_ID, '18'), '--choice', '1', '--json']]);
    expect(await toolAnswer(ctx(), DB_KEY, { choice: '1' })).toContain('leaves it to the owner: it touches publishing');
    expect(readHistory(paths).at(-1)?.ask).toBe(`auto ${held.token}: ${held.label}`);
    await expect(runConfirm(held.token, () => {}, undefined, { cancel: true })).rejects.toMatchObject({ reason: 'already-ran', message: expect.stringMatching(/^Too late to undo: Answer “Fix the flaky login test”: it already ran at /) });
  });

  it('records failed, with the status, when feed answer reports it did not deliver', async () => {
    writeLeadMode(paths, 'auto');
    answerResult = '{"status":"unknown","delivery":"unconfirmed","reason":"no receipt"}';
    try {
      await toolAnswer(ctx(), k(ROW_ID, '12'), { text: 'keep it' });
      const held = lastHeld();
      expect(await settled(held.token)).toMatchObject({ state: 'failed', error: expect.stringMatching(/feed answer says unknown: no receipt/) });
      expect(readLeadDraft(k(ROW_ID, '12'))).toMatchObject({ hold: 'failed' });
    } finally {
      answerResult = '{"status":"delivered"}';
    }
  });

  it('undoes a pending answer, keeps the draft, and never auto-runs that ask again', async () => {
    writeLeadMode(paths, 'auto');
    const before = ran.length;
    await toolAnswer(ctx(), GREETING_KEY, { text: 'no, keep it' });
    const held = lastHeld();
    expect(auto(held.token)?.state).toBe('pending');
    const events: Array<{ type: string; text?: string }> = [];
    expect(await runConfirm(held.token, (e) => events.push(e), undefined, { cancel: true })).toBe(true);
    expect(events.find((e) => e.type === 'done')?.text).toBe('Undone: Answer “Fix the flaky login test”. Nothing was sent; the draft stays on the card.');
    expect(auto(held.token)?.state).toBe('cancelled');
    await expect(runConfirm(held.token, () => {}, undefined, { cancel: true })).rejects.toMatchObject({ reason: 'already-undone' });
    expect(readLeadDraft(GREETING_KEY)).toMatchObject({ text: 'no, keep it', hold: 'undone' });
    await new Promise((r) => setTimeout(r, DELAY_MS * 3));
    expect(ran.length).toBe(before);
    expect(await toolAnswer(ctx(), GREETING_KEY, { text: 'no, keep it' })).toContain('leaves it to the owner: auto mode already ran, or the owner undid, one for this ask');
    expect(auto(lastHeld().token)).toBeUndefined();
  });

  it('never auto-runs an ask a dead host left due, or one that failed', async () => {
    writeLeadMode(paths, 'auto');
    recordAutoAction(paths, { token: 'c_00000000000000cc', action: 'answer', label: 'Answer', key: k(ROW_ID, '10'), runAtMs: 1 });
    writeLeadDraft({ key: k(ROW_ID, '10'), text: 'yes', label: 'yes', project: PROJECT, at: new Date().toISOString() });
    expect(handBackOverdue(paths, 'host gone').map((a) => a.token)).toContain('c_00000000000000cc');
    expect(readLeadDraft(k(ROW_ID, '10'))).toMatchObject({ hold: 'failed' });
    expect(await toolAnswer(ctx(), k(ROW_ID, '10'), { text: 'yes' })).toContain('auto mode already ran, or the owner undid');
    expect(await toolAnswer(ctx(), k(ROW_ID, '12'), { text: 'keep it' })).toContain('auto mode already ran, or the owner undid');
  });

  it('holds an answer to an approval prompt, or to a session waiting on one', async () => {
    writeLeadMode(paths, 'auto');
    expect(await toolAnswer(ctx(), k(GATE_ID, '7'), { choice: 'approve' })).toContain('leaves it to the owner: the ask is a permission, not a plain question');
    expect(auto(lastHeld().token)).toBeUndefined();
    expect(await toolAnswer(ctx(), k(GATE_ID, '30'), { text: 'yes' })).toContain('leaves it to the owner: the session waits on an approval or plan prompt');
    expect(readLeadDraft(k(GATE_ID, '30'))).toMatchObject({ hold: 'owner' });
  });

  it('hands a pending answer back when an approval prompt opens for that session before it is due', async () => {
    writeLeadMode(paths, 'auto');
    const before = ran.length;
    expect(await toolAnswer(ctx(), k(HELPER_ID, '20'), { text: 'yes' })).toContain('goes ahead automatically');
    const held = lastHeld();
    fs.appendFileSync(inject, `${JSON.stringify({ v: 1, type: 'attention.upsert', scope: 'box-a', streamId: 's', sequence: 2, rowKey: k(HELPER_ID, '21'), attention: {
      key: k(HELPER_ID, '21'), sessionId: HELPER_ID, mailboxId: 'm', host: 'box-a', kind: 'permission', source: 'hook', state: 'open',
      openedAt: new Date().toISOString(), replyCapability: 'terminal', fingerprint: 'f', urgency: 'high',
      question: { text: 'Claude needs approval to run Bash: rm -rf /tmp/x' }, choices: [{ id: 'approve', label: 'Approve' }],
    } })}\n`);
    expect(await settled(held.token)).toMatchObject({ state: 'cancelled', handedBack: true, error: 'Left for the owner when it was due: the session waits on an approval or plan prompt.' });
    expect(ran.length).toBe(before);
    expect(readLeadDraft(k(HELPER_ID, '20'))).toMatchObject({ hold: 'owner' });
  });

  it('holds an answer to another project\'s ask, even in auto mode', async () => {
    writeLeadMode(paths, 'auto');
    expect(await toolAnswer(ctx(), k(OTHER_ID, '13'), { text: 'yes' })).toContain('leaves it to the owner: the ask belongs to another project, not demo');
    expect(auto(lastHeld().token)).toBeUndefined();
  });

  it('holds an answer whose ask, context or option description is the owner\'s, and never auto-sends a message', async () => {
    writeLeadMode(paths, 'auto');
    expect(await toolAnswer(ctx(), PUBLISH_KEY, { text: 'yes' })).toContain('leaves it to the owner: it touches publishing');
    expect(readLeadDraft(PUBLISH_KEY)).toMatchObject({ text: 'yes', hold: 'owner' });
    expect(await toolAnswer(ctx(), k(ROW_ID, '14'), { choice: 'a' })).toContain('leaves it to the owner: it touches deleting');
    expect(await toolSend(ctx(), 'abcd1234', 'rebase on main and rerun the tests')).toContain('Queued for the owner\'s Confirm: Send to');
    expect(auto(lastHeld().token)).toBeUndefined();
  });

  it('leaves a pending answer to the owner once the mode is ask again, and a hand confirm still settles it', async () => {
    writeLeadMode(paths, 'auto');
    const before = ran.length;
    expect(await toolAnswer(ctx(), k(ROW_ID, '8'), { text: 'yes' })).toContain('goes ahead automatically');
    const pending = lastHeld();
    writeLeadMode(paths, 'ask');
    expect(await settled(pending.token)).toMatchObject({ state: 'cancelled', handedBack: true, error: expect.stringMatching(/Auto mode was turned off/) });
    expect(ran.length).toBe(before);
    expect(await runConfirm(pending.token, () => {}, (args) => { ran.push(args); return { command: process.execPath, args: ['-e', 'process.stdout.write(\'{"status":"delivered"}\')'] }; })).toBe(true);
    expect(ran.slice(before)).toEqual([pending.argv]);
    expect(auto(pending.token)).toMatchObject({ state: 'done' });
    expect(auto(pending.token)?.error).toBeUndefined();
  });

  it('never runs a stop itself', async () => {
    writeLeadMode(paths, 'auto');
    expect(await toolStop(ctx(), 'abcd1234')).toContain('Queued for the owner\'s Confirm: Stop');
    expect(auto(lastHeld().token)).toBeUndefined();
  });

  it('starts a reviewer itself in auto mode, once', async () => {
    writeLeadMode(paths, 'auto');
    const before = ran.length;
    const key13 = k(RELEASER_ID, 'pr13:REVIEW_REQUIRED');
    expect(await toolReview(ctx(), key13)).toContain('Auto mode: Review acme/demo#13 goes ahead automatically');
    const held = lastHeld();
    expect(auto(held.token)).toMatchObject({ action: 'review', key: key13, state: 'pending' });
    expect(await settledOr(held.token, (a) => a.log !== undefined)).toMatchObject({ state: 'pending' });
    expect(ran.slice(before)).toEqual([[...reviewArgv('https://github.com/acme/demo/pull/13', PROJECT), '--token', held.token, '--key', key13]]);
    expect(await toolReview(ctx(), key13)).toContain('auto mode already ran, or the owner undid');
    expect(await toolReview(ctx(), REVIEW_KEY)).toContain('auto mode already ran, or the owner undid');
  });

  it('runs the reviewer in an empty temp dir, posts its review itself, and settles done only with the comment URL', async () => {
    const say = (text: string, code = 0) => () => ({ command: process.execPath, args: ['-e', `require('fs').appendFileSync(require('path').join(process.env.HOME, 'rev-cwd.txt'), process.cwd() + ' ' + require('fs').readdirSync('.').length + '\\n'); console.log(${JSON.stringify(text)}); process.exit(${code})`] });
    const gh = path.join(here, 'testdata', 'gh-bin', 'gh');
    const ghLog = path.join(process.env.HOME!, 'fake-gh.ndjson');
    const ghFail = path.join(process.env.HOME!, 'fake-gh-fail');
    const mint = (token: string) => recordAutoAction(paths, { token, action: 'review', label: 'Review acme/demo#12', key: REVIEW_KEY, runAtMs: Date.now() });
    mint('r_00000000000000a1');
    const review = 'Running: … between a line <<<REVIEW and a line REVIEW>>> …\n<<<REVIEW\nLooks fine. One nit: rename `x`.\nREVIEW>>>';
    expect(await runReview({ project: PROJECT, prUrl: PR_URL, token: 'r_00000000000000a1', launch: say(review), gh })).toBe(true);
    expect(auto('r_00000000000000a1')).toMatchObject({ state: 'done', commentUrl: 'https://github.com/acme/demo/pull/12#issuecomment-1' });
    const [cwd, files] = fs.readFileSync(path.join(process.env.HOME!, 'rev-cwd.txt'), 'utf-8').trim().split('\n').at(-1)!.split(' ');
    expect(path.basename(cwd)).toMatch(/^agents-review-/);
    expect(files).toBe('0');
    expect(fs.existsSync(cwd)).toBe(false);
    const call = JSON.parse(fs.readFileSync(ghLog, 'utf-8').trim().split('\n').at(-1)!) as { args: string[]; body: string };
    expect(call.args.slice(0, 4)).toEqual(['pr', 'comment', PR_URL, '--body-file']);
    expect(call.body).toBe('Looks fine. One nit: rename `x`.\n');

    mint('r_00000000000000a2');
    expect(await runReview({ project: PROJECT, prUrl: PR_URL, token: 'r_00000000000000a2', launch: say('I could not post the comment.'), gh })).toBe(false);
    expect(auto('r_00000000000000a2')).toMatchObject({ state: 'failed', error: 'the reviewer printed no review between <<<REVIEW and REVIEW>>>' });
    mint('r_00000000000000a3');
    expect(await runReview({ project: PROJECT, prUrl: PR_URL, token: 'r_00000000000000a3', launch: say('crash', 3), gh })).toBe(false);
    expect(auto('r_00000000000000a3')).toMatchObject({ state: 'failed', error: 'the reviewer exited 3: crash' });
    mint('r_00000000000000a4');
    fs.writeFileSync(ghFail, '');
    try {
      expect(await runReview({ project: PROJECT, prUrl: PR_URL, token: 'r_00000000000000a4', launch: say(review), gh })).toBe(false);
    } finally {
      fs.rmSync(ghFail);
    }
    expect(auto('r_00000000000000a4')).toMatchObject({ state: 'failed', error: expect.stringMatching(/gh pr comment did not post: HTTP 403/) });
  });

  it('runs the reviewer itself with only that PR\'s gh pr view, diff and checks, no files and no settings', () => {
    expect(reviewerArgv(PR_URL)).toEqual([
      'run', 'claude', reviewTask(PR_URL), '--headless', '--mode', 'edit',
      '--', '--tools', 'Bash', '--setting-sources', '', '--permission-mode', 'dontAsk',
      '--allowedTools', `Bash(gh pr view ${PR_URL}:*)`, `Bash(gh pr diff ${PR_URL}:*)`, `Bash(gh pr checks ${PR_URL}:*)`,
      '--disallowedTools', `Bash(gh pr view ${PR_URL} --web:*)`, `Bash(gh pr view ${PR_URL} -w:*)`, `Bash(gh pr checks ${PR_URL} --web:*)`, `Bash(gh pr checks ${PR_URL} -w:*)`, 'Bash(git:*)',
    ]);
    expect(reviewTask(PR_URL)).toMatch(/Do not post anything: end your reply with the review as GitHub Markdown between a line <<<REVIEW and a line REVIEW>>>/);
  });

  it('refuses a review of a PR outside the project\'s repositories', async () => {
    await expect(reviewNow(PROJECT, { ...DEF, repo: 'acme/other' }, REVIEW_KEY, () => ({ command: process.execPath, args: ['-e', ''] }))).rejects.toThrow(/is in acme\/demo, which is not a repository of demo/);
  });

  it('records a failed reviewer start as failed, not done', async () => {
    writeLeadMode(paths, 'ask');
    const r = await reviewNow(PROJECT, DEF, REVIEW_KEY, () => ({ command: process.execPath, args: ['-e', 'console.log("gh: not logged in"); process.exit(4)'] }));
    expect(r).toMatchObject({ started: false, reason: 'failed', error: expect.stringMatching(/exited 4 at once: gh: not logged in/) });
    expect(readAutoActions(paths)[0]).toMatchObject({ action: 'review', key: REVIEW_KEY, state: 'failed' });
  });

  it('never sends the Lead\'s words after the owner\'s edit was refused', async () => {
    writeLeadMode(paths, 'auto');
    const before = ran.length;
    expect(await toolAnswer(ctx(), k(ROW_ID, '16'), { text: 'squash them' })).toContain('goes ahead automatically');
    const held = lastHeld();
    await expect(runConfirm(held.token, () => {}, undefined, { text: 'line one\nline two' })).rejects.toThrow(/one line/);
    expect(await settled(held.token)).toMatchObject({ state: 'cancelled', handedBack: true, error: expect.stringMatching(/Your edit was refused/) });
    await new Promise((r) => setTimeout(r, DELAY_MS * 3));
    expect(ran.length).toBe(before);
    expect(fs.existsSync(path.join(confirmsDir(), `${held.token}.json`))).toBe(true);
    expect(readLeadDraft(k(ROW_ID, '16'))).toMatchObject({ hold: 'owner' });
  });

  it('starts no second reviewer for an ask while the first still runs, and the owner path says so', async () => {
    writeLeadMode(paths, 'ask');
    const slow = () => ({ command: process.execPath, args: ['-e', 'setTimeout(() => {}, 30000)'] });
    const mint = async () => { await toolReview(ctx(), REVIEW_KEY); return lastHeld(); };
    const events: Array<{ type: string; text?: string; message?: string }> = [];
    expect(await runConfirm((await mint()).token, (e) => events.push(e), slow)).toBe(true);
    expect(await runConfirm((await mint()).token, (e) => events.push(e), slow)).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: 'error', reason: 'failed', message: expect.stringMatching(/A reviewer for acme\/demo#12 is still running; nothing new was started/) });
    expect(await reviewNow(PROJECT, DEF, REVIEW_KEY, slow)).toMatchObject({ started: false, reason: 'already-running', log: expect.any(String) });
    const reviews = JSON.parse(fs.readFileSync(paths.reviews, 'utf-8')) as Record<string, { pid: number }>;
    process.kill(reviews[REVIEW_KEY].pid);
  });

  it('hands a pending answer back as failed when the host stops first, and marks its draft', async () => {
    writeLeadMode(paths, 'auto');
    expect(await toolAnswer(ctx(), k(ROW_ID, '22'), { text: 'keep it' })).toContain('goes ahead automatically');
    const held = lastHeld();
    await host.shutdown();
    expect(auto(held.token)).toMatchObject({ state: 'failed', handedBack: true, error: 'The Lead host stopped before it ran; confirm it by hand.' });
    expect(readLeadDraft(k(ROW_ID, '22'))).toMatchObject({ hold: 'failed' });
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
