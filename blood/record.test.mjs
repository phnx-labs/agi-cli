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
fs.rmSync(home, { recursive: true, force: true });
console.log('ok: stamped commands record TypeScript\'s labels, and an unserved one records nothing');
