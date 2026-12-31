import * as fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { AUTO_KEEP, handBackStale, ownerOnlyReason, readAutoActions, readLeadMode, recordAutoAction, settleAutoAction, writeLeadMode } from './auto.js';
import { ensureLeadDir } from './paths.js';

describe('Lead mode', () => {
  it('reads ask until set, and keeps what was set', () => {
    const paths = ensureLeadDir('mode-demo');
    expect(readLeadMode(paths)).toBe('ask');
    writeLeadMode(paths, 'auto');
    expect(readLeadMode(paths)).toBe('auto');
    expect(JSON.parse(fs.readFileSync(paths.mode, 'utf-8'))).toEqual({ mode: 'auto' });
  });

  it('refuses a mode file it does not understand instead of guessing', () => {
    const paths = ensureLeadDir('mode-bad');
    fs.writeFileSync(paths.mode, JSON.stringify({ mode: 'yolo' }));
    expect(() => readLeadMode(paths)).toThrow(/not one of ask, auto/);
  });
});

describe('auto actions', () => {
  it('lists newest first, keeps the last 20, and settles only a pending one', () => {
    const paths = ensureLeadDir('auto-demo');
    for (let i = 0; i < AUTO_KEEP + 3; i++) recordAutoAction(paths, { token: `c_${String(i).padStart(16, '0')}`, action: 'answer', label: `Answer ${i}`, runAtMs: i }, 1_000 + i);
    const list = readAutoActions(paths);
    expect(list).toHaveLength(AUTO_KEEP);
    expect(list[0]).toEqual({ token: `c_${String(AUTO_KEEP + 2).padStart(16, '0')}`, action: 'answer', label: `Answer ${AUTO_KEEP + 2}`, runAtMs: AUTO_KEEP + 2, state: 'pending', at: new Date(1_000 + AUTO_KEEP + 2).toISOString() });
    const token = list[0].token;
    expect(settleAutoAction(paths, token, 'cancelled', undefined, 5_000)).toBe(true);
    expect(settleAutoAction(paths, token, 'done', undefined, 6_000)).toBe(false);
    expect(readAutoActions(paths)[0]).toMatchObject({ state: 'cancelled', at: new Date(5_000).toISOString() });
    expect(settleAutoAction(paths, list[1].token, 'failed', 'feed answer exited 1')).toBe(true);
    expect(readAutoActions(paths)[1]).toMatchObject({ state: 'failed', error: 'feed answer exited 1' });
  });
});

describe('auto actions a dead host left behind', () => {
  it('hands every pending action a previous host left (due or not) back to the owner, and a later hand confirm still settles it', () => {
    const paths = ensureLeadDir('auto-overdue');
    recordAutoAction(paths, { token: 'c_00000000000000aa', action: 'send', label: 'Send', runAtMs: 1_000 }, 500);
    recordAutoAction(paths, { token: 'c_00000000000000bb', action: 'send', label: 'Send', runAtMs: 9_000 }, 500);
    expect(handBackStale(paths, 'host gone', 2_000)).toHaveLength(2);
    expect(readAutoActions(paths).find((a) => a.token === 'c_00000000000000aa')).toMatchObject({ state: 'failed', error: 'host gone', handedBack: true });
    expect(readAutoActions(paths).find((a) => a.token === 'c_00000000000000bb')).toMatchObject({ state: 'failed', handedBack: true });
    expect(settleAutoAction(paths, 'c_00000000000000aa', 'done', undefined, 3_000)).toBe(true);
    const settled = readAutoActions(paths).find((a) => a.token === 'c_00000000000000aa');
    expect(settled).toMatchObject({ state: 'done' });
    expect(settled?.handedBack).toBeUndefined();
    expect(settled?.error).toBeUndefined();
  });
});

describe('owner-only terms', () => {
  it.each([
    ['money', 'Approve the $40 spend on the new GPU box?'],
    ['money', 'Should I pay the Vercel invoice?'],
    ['publishing', 'Publish 1.2.0 to npm?'],
    ['publishing', 'Deploy the API to production now?'],
    ['publishing', 'ok, ship it to production'],
    ['deleting', 'Delete the stale branches?'],
    ['deleting', 'drop the users table'],
    ['deleting', 'Should I wipe the database?'],
    ['deleting', 'run rm -rf build'],
    ['deleting', 'git push --force origin main'],
    ['deleting', 'git push -f'],
    ['deleting', 'git push origin feature -f'],
    ['deleting', 'push --force-with-lease'],
    ['deleting', 'run git push -f origin feature'],
    ['money', 'Buy the upgraded plan?'],
    ['publishing', 'merge it'],
    ['publishing', 'yes, ship it'],
    ['publishing', 'yes, push to main'],
    ['publishing', 'go live'],
    ['publishing', 'deploy it'],
    ['deleting', 'git reset --hard origin/main'],
    ['deleting', 'truncate the users table'],
    ['deleting', 'yes, purge the cache bucket'],
    ['money', 'yes, cancel the subscription'],
    ['money', 'yes, upgrade to the Max plan'],
    ['money', 'approve the €40 cost'],
    ['money', 'it is £12 a month'],
    ['money', 'about 300 USD'],
    ['money', 'the billing page'],
    ['someone outside', 'send the email to the customer'],
    ['publishing', 'run the migration on prod'],
    ['credentials', 'rotate the secret'],
    ['credentials', 'Which API key should I use?'],
    ['credentials', 'I need you to sign in to Stripe'],
    ['credentials', 'Enter the 2FA code'],
    ['credentials', 'paste the password here'],
  ])('holds %s: %s', (why, text) => {
    expect(ownerOnlyReason(text)).toBe(why);
  });

  it('checks the ask as well as the answer', () => {
    expect(ownerOnlyReason('yes', 'Should I release this?')).toBe('publishing');
  });

  it.each([
    'Which database should the migration run against? Staging',
    'Yes, run the tests again',
    'Rebase on main and push the fix to your branch',
    'Use the second option',
    'Add a test for the empty case',
  ])('lets an ordinary answer through: %s', (text) => {
    expect(ownerOnlyReason(text)).toBeUndefined();
  });
});
