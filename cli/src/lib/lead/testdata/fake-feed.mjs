import * as fs from 'node:fs';
const row = {
  sessionId: 'abcd1234-0000-4000-8000-000000000001',
  title: 'Fix the flaky login test',
  status: 'running',
  machine: 'box-a',
  confirmedProject: 'demo',
  cwd: '/nonexistent/demo',
  ticketId: 'PHNX-4365',
  previous: false,
};
const self = { ...row, sessionId: 'eeee0000-0000-4000-8000-000000000003', title: 'lead-demo' };
const other = { ...row, sessionId: 'ffff0000-0000-4000-8000-000000000002', title: 'Other project work', confirmedProject: 'elsewhere', ticketId: 'PHNX-9001' };
const releaser = { ...row, sessionId: 'cccc0000-0000-4000-8000-000000000004', title: 'Cut the 1.2.0 release', ticketId: undefined };
const ask = (session, generation, extra = {}) => ({
  key: `box-a/${session}/${generation}`, sessionId: session, mailboxId: 'm', host: 'box-a', kind: 'question', source: 'hook', state: 'open',
  openedAt: new Date(Date.now() - 5 * 60_000).toISOString(), replyCapability: 'terminal', fingerprint: 'f', urgency: 'normal',
  question: { text: 'Which database should the migration run against?', header: 'Database' },
  choices: [{ id: '1', label: 'Staging' }, { id: '2', label: 'Production' }],
  ...extra,
});
const attention = [
  ask(row.sessionId, '4'),
  ask(other.sessionId, '9', { project: 'elsewhere', question: { text: 'Ship it?' }, choices: [], urgency: 'urgent', urgencyReason: 'Blocks a release' }),
  ask(row.sessionId, '3', { state: 'answered' }),
];
const helper = { ...row, sessionId: 'dddd0000-0000-4000-8000-000000000005', title: 'Tidy the helper module', ticketId: undefined };
const gate = { ...row, sessionId: 'aaaa0000-0000-4000-8000-000000000006', title: 'Clean the build dir', ticketId: undefined };
const plain = (session, generation, text) => ask(session, generation, { question: { text }, choices: [] });
if (process.argv.includes('--review')) {
  row.pr = { url: 'https://github.com/acme/demo/pull/12', number: 12 };
  releaser.pr = { url: 'https://github.com/acme/demo/pull/13', number: 13 };
  attention.push(
    ask(row.sessionId, 'pr12:REVIEW_REQUIRED', { kind: 'review', source: 'system', question: { text: 'Review PR #12: Lead CLI', header: 'Review' }, choices: [] }),
    ask(releaser.sessionId, 'pr13:REVIEW_REQUIRED', { kind: 'review', source: 'system', question: { text: 'Review PR #13: Release notes', header: 'Review' }, choices: [] }),
    ask(releaser.sessionId, '5', { question: { text: 'Should I publish 1.2.0 to npm now?' }, choices: [] }),
    plain(row.sessionId, '6', 'Should the greeting be shorter?'),
    plain(row.sessionId, '8', 'Rerun the tests?'),
    plain(row.sessionId, '10', 'Use the short name?'),
    plain(row.sessionId, '12', 'Keep the old flag?'),
    plain(row.sessionId, '16', 'Squash the commits?'),
    plain(row.sessionId, '22', 'Keep the changelog line?'),
    ask(row.sessionId, '18', { question: { text: 'Which branch name?' }, choices: [{ id: '1', label: 'fix/greeting' }, { id: '2', label: 'greeting-fix' }] }),
    ask(row.sessionId, '14', { question: { text: 'Which option?', context: 'Option B wipes the staging bucket.' }, choices: [{ id: 'a', label: 'Option A' }, { id: 'b', label: 'Option B', description: 'Faster, but drops the cache table' }] }),
    plain(helper.sessionId, '20', 'Rename the helper?'),
    ask(gate.sessionId, '7', { kind: 'permission', question: { text: 'Claude needs approval to run Bash: git status' }, choices: [{ id: 'approve', label: 'Approve' }] }),
    plain(gate.sessionId, '30', 'Carry on after that?'),
    plain(other.sessionId, '13', 'Use tabs?'),
  );
}
const agents = process.argv.includes('--review') ? [row, other, self, releaser, helper, gate] : [row, other, self];
process.stdout.write(`${JSON.stringify({ v: 1, type: 'reset', scope: 'box-a', streamId: 's', sequence: 1, agents, attention, tools: [], setup: [] })}\n`);
const inject = process.env.FAKE_FEED_INJECT;
if (inject) {
  let sent = 0;
  setInterval(() => {
    let lines = [];
    try { lines = fs.readFileSync(inject, 'utf-8').split('\n').filter(Boolean); } catch { return; }
    for (const line of lines.slice(sent)) process.stdout.write(`${line}\n`);
    sent = lines.length;
  }, 20);
}
setInterval(() => {}, 1 << 30);
