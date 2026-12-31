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
if (process.argv.includes('--review')) {
  row.pr = { url: 'https://github.com/acme/demo/pull/12', number: 12 };
  attention.push(
    ask(row.sessionId, 'pr12:REVIEW_REQUIRED', { kind: 'review', source: 'system', question: { text: 'Review PR #12: Lead CLI', header: 'Review' }, choices: [] }),
    ask(releaser.sessionId, '5', { question: { text: 'Should I publish 1.2.0 to npm now?' }, choices: [] }),
    ask(row.sessionId, '6', { question: { text: 'Should the greeting be shorter?' }, choices: [] }),
    ask(other.sessionId, '7', { kind: 'permission', project: 'elsewhere', question: { text: 'Claude needs approval to run Bash: git status' }, choices: [{ id: 'approve', label: 'Approve' }] }),
  );
}
const agents = process.argv.includes('--review') ? [row, other, self, releaser] : [row, other, self];
process.stdout.write(`${JSON.stringify({ v: 1, type: 'reset', scope: 'box-a', streamId: 's', sequence: 1, agents, attention, tools: [], setup: [] })}\n`);
setInterval(() => {}, 1 << 30);
