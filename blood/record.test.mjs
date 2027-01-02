import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const binary = process.argv[2];
const home = fs.mkdtempSync('/tmp/record-');
const env = { HOME: home, PATH: process.env.PATH, AGENTS_SYNC_MACHINE_ID: 'alder' };
for (const key of Object.keys(process.env)) delete process.env[key];
Object.assign(process.env, env);
fs.mkdirSync(path.join(home, '.agents/.system/.git'), { recursive: true });
const version = JSON.parse(fs.readFileSync(path.join(path.dirname(binary), '../../package.json'), 'utf8')).version;
const { writeStartupStamp } = await import('../cli/src/lib/startup/stamp.ts');
const { stampProvenance, resetEventProvenanceForTest } = await import('../cli/src/lib/event-provenance.ts');
const { resetActorCache } = await import('../cli/src/lib/actor.ts');
writeStartupStamp(version, Date.now(), true);
const events = path.join(home, '.agents/.history/events');
fs.mkdirSync(events, { recursive: true });
fs.writeFileSync(path.join(events, '.last-prune'), '');

const out = execFileSync(binary, ['projects', 'list'], { env, encoding: 'utf8' });
assert.ok(!out.startsWith('projects|list'), `projects list went to TypeScript: ${out}`);
execFileSync(binary, ['mcp', 'ls', '--json'], { env, encoding: 'utf8' });
const unserved = (() => { try { execFileSync(binary, ['ps', 'focus', 'nobody'], { env, encoding: 'utf8', stdio: 'pipe' }); return 0; } catch (e) { return e.status; } })();
assert.notEqual(unserved, 0, 'ps focus should have gone to TypeScript');

const days = fs.readdirSync(events).filter((d) => !d.startsWith('.'));
assert.equal(days.length, 1, `one day of events, found ${days}`);
const lines = fs.readFileSync(path.join(events, days[0], 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
assert.deepEqual(lines.map((l) => [l.type ?? l.event, l.command ?? l.data?.command]), [
  ['command.start', 'projects list'], ['command.end', 'projects list'], ['command.start', 'mcp list'], ['command.end', 'mcp list'],
]);
const spool = fs.readFileSync(path.join(home, '.agents/.cache/perf/spool.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
assert.deepEqual(spool.map((s) => [s.kind, s.label]), [['command.end', 'projects list'], ['command.end', 'mcp list']]);

// The stamp was resolved for a local caller. An SSH caller from any address still runs here, and its lines carry the
// transport, client address and actor TypeScript resolves for that caller (tailscale whois, then the actors map).
const fakebin = path.join(home, 'fakebin');
fs.mkdirSync(fakebin);
fs.writeFileSync(path.join(fakebin, 'tailscale'), '#!/bin/sh\n[ "$1" = whois ] && [ "$3" = 1.2.3.4 ] || exit 1\necho \'{"UserProfile":{"LoginName":"Peer@Example.test","DisplayName":"Peer"}}\'\n', { mode: 0o755 });
fs.writeFileSync(path.join(home, '.agents/agents.yaml'), 'actors:\n  peer:\n    login: peer@example.test\n    kind: agent\n');
for (const ip of ['1.2.3.4', '5.6.7.8']) {
  const ssh = { ...env, PATH: `${fakebin}:${env.PATH}`, SSH_CONNECTION: `${ip} 50000 10.0.0.9 22`, SSH_CLIENT: `${ip} 50000 22` };
  const served = execFileSync(binary, ['projects', 'list'], { env: ssh, encoding: 'utf8' });
  assert.ok(!served.startsWith('projects|list'), `an SSH caller from ${ip} went to TypeScript`);
  Object.assign(process.env, ssh);
  resetEventProvenanceForTest();
  resetActorCache();
  const want = stampProvenance(process.env);
  const got = fs.readFileSync(path.join(events, days[0], 'events.jsonl'), 'utf8').trim().split('\n').slice(-2).map((l) => JSON.parse(l));
  for (const line of got) {
    assert.deepEqual(Object.fromEntries(Object.keys(want).map((k) => [k, line[k]])), want);
    assert.deepEqual(Object.keys(line).slice(0, Object.keys(want).length), Object.keys(want));
  }
  assert.equal(want.transport, 'ssh');
  assert.equal(want.sshClientIp, ip);
  assert.deepEqual([want.actor, want.kind], ip === '1.2.3.4' ? ['Peer@Example.test', 'agent'] : [`UNRESOLVED@alder`, 'human']);
}
fs.rmSync(home, { recursive: true, force: true });
console.log('ok: stamped commands record TypeScript\'s labels, an SSH caller the stamp was not written for records its own actor, and an unserved one records nothing');
