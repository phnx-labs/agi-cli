#!/usr/bin/env node
// Runs the TypeScript CLI and the Blood binary on this HOME and compares stdout, stderr and exit code.
// Usage: node blood/contract.mjs <typescript command> <blood binary>   e.g. "node cli/dist/index.js"
import { spawnSync } from 'node:child_process';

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

const [ts, blood] = process.argv.slice(2);
if (!ts || !blood) { console.error('usage: contract.mjs <typescript command> <blood binary>'); process.exit(2); }

const run = (command, args, env) => {
  const [file, ...head] = command.split(' ');
  const r = spawnSync(file, [...head, ...args], { encoding: 'utf8', env: { ...process.env, ...env }, maxBuffer: 1 << 28 });
  return JSON.stringify([r.stdout, r.stderr, r.status ?? r.signal]);
};

let failed = 0;
for (const env of ENVS) for (const args of CASES) {
  const label = `${Object.entries(env).map(([k, v]) => `${k}=${v} `).join('')}agents ${args.join(' ')}`;
  // The state is live, so a comparison counts only when TypeScript prints the same bytes before and after Blood.
  let verdict = 'UNSTABLE';
  let tries = 0;
  while (verdict === 'UNSTABLE' && tries++ < TRIES) {
    const before = run(ts, args, env);
    const ours = run(blood, args, env);
    if (run(ts, args, env) !== before) continue;
    const [a, b] = [JSON.parse(before), JSON.parse(ours)];
    const parts = ['stdout', 'stderr', 'exit'].filter((_, i) => a[i] !== b[i]);
    verdict = parts.length ? `DIFFERS (${parts.join(', ')})` : `same (${Buffer.byteLength(a[0])} bytes)`;
  }
  if (!verdict.startsWith('same')) failed++;
  console.log(`${verdict.padEnd(32)} ${label}${tries > 1 ? `  [try ${tries}]` : ''}`);
}
console.log(failed ? `${failed} case(s) do not match` : 'every case matches');
process.exit(failed ? 1 : 0);
