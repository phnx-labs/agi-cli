#!/usr/bin/env node
// Runs the TypeScript CLI and the Blood binary on this HOME and compares stdout, stderr and exit code.
// Usage: node blood/contract.mjs <typescript command> <blood binary> [fleet.list result]
// The binary finds TypeScript two directories up, so give it as <package>/dist/bin/agents; one whose
// dist/index.js only exits 3 shows which cases it does not run itself.
//   e.g. node blood/contract.mjs "node $PWD/cli/dist/index.js" /tmp/agents-blood
// The third argument is for a copy of testdata/home: a JSON file that a stand-in daemon on its socket answers with.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const CASES = [
  ['--version'], ['-V'],
  ['projects', 'list'], ['projects', 'list', '--json'],
  ['devices', 'list', '--json', '--no-stats'], ['devices', 'list', '--no-stats'],
  ['devices', 'list', '--json'], ['devices', 'list'], ['devices', 'list', '--full'], ['fleet', 'ls', '-f'], ['devices'],
  ['projects', 'list', '--bogus'], ['projects', 'list', 'extra', 'more'],
  ['devices', 'list', '--bogus'], ['devices', 'list', 'extra', '--json'],
  ['view', '--json'],
];
const ENVS = [{}, { FORCE_COLOR: '1', COLUMNS: '80' }];
const TRIES = 6;

const [ts, blood, statsFile] = process.argv.slice(2);
if (!ts || !blood) { console.error('usage: contract.mjs <typescript command> <blood binary> [fleet.list result]'); process.exit(2); }

const run = (command, args, env) => new Promise((resolve) => {
  const [file, ...head] = command.split(' ');
  execFile(file, [...head, ...args], { env: { ...process.env, ...env }, maxBuffer: 1 << 28 }, (error, stdout, stderr) => {
    resolve(JSON.stringify([stdout, stderr, error ? error.code ?? error.signal : 0]));
  });
});

let standIn;
if (statsFile) {
  const result = JSON.parse(fs.readFileSync(statsFile, 'utf8'));
  const socket = path.join(process.env.HOME, '.agents/.cache/helpers/feed/feed-stream.sock');
  if (fs.existsSync(socket)) { console.error(`${socket} exists: this HOME has a daemon`); process.exit(2); }
  fs.mkdirSync(path.dirname(socket), { recursive: true });
  standIn = net.createServer((c) => {
    c.on('error', () => {});
    c.on('data', (line) => c.end(`${JSON.stringify({ jsonrpc: '2.0', id: JSON.parse(line).id, result })}\n`));
  });
  await new Promise((ready) => standIn.listen(socket, ready));
}

let failed = 0;
for (const env of ENVS) for (const args of CASES) {
  const label = `${Object.entries(env).map(([k, v]) => `${k}=${v} `).join('')}agents ${args.join(' ')}`;
  // The state is live, so a comparison counts only when TypeScript prints the same bytes before and after Blood.
  let verdict = 'UNSTABLE';
  let tries = 0;
  while (verdict === 'UNSTABLE' && tries++ < TRIES) {
    const before = await run(ts, args, env);
    const ours = await run(blood, args, env);
    if (await run(ts, args, env) !== before) continue;
    const [a, b] = [JSON.parse(before), JSON.parse(ours)];
    const parts = ['stdout', 'stderr', 'exit'].filter((_, i) => a[i] !== b[i]);
    verdict = parts.length ? `DIFFERS (${parts.join(', ')})` : `same (${Buffer.byteLength(a[0])} bytes)`;
  }
  if (!verdict.startsWith('same')) failed++;
  console.log(`${verdict.padEnd(32)} ${label}${tries > 1 ? `  [try ${tries}]` : ''}`);
}
standIn?.close();
console.log(failed ? `${failed} case(s) do not match` : 'every case matches');
process.exit(failed ? 1 : 0);
