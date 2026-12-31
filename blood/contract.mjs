#!/usr/bin/env node
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

if (process.argv[2] === '--feed') {
  const { compareFeed } = await import('./feed.test.mjs');
  await compareFeed(process.argv[3], process.argv[4], process.argv[5]);
  process.exit(0);
}

if (process.argv[2] === '--ps') {
  const { comparePs } = await import('./ps.test.mjs');
  await comparePs(process.argv[3], process.argv[4], process.argv[5]);
  process.exit(0);
}

const CASES = [
  ['--version'], ['-V'],
  ['projects', 'list'], ['projects', 'list', '--json'],
  ['devices', 'list', '--json', '--no-stats'], ['devices', 'list', '--no-stats'],
  ['devices', 'list', '--json'], ['devices', 'list'], ['devices', 'list', '--full'], ['fleet', 'ls', '-f'], ['devices'],
  ['projects', 'list', '--bogus'], ['projects', 'list', 'extra', 'more'],
  ['devices', 'list', '--bogus'], ['devices', 'list', 'extra', '--json'],
  ['config', 'list'], ['config', 'list', '--json'], ['config', 'get', 'interactive.host'],
  ['config', 'get', 'lead.model', '--json'], ['config', 'get', 'updates.auto'], ['config', 'get', 'unknown'],
  ['repos', 'list'], ['repos', 'list', '--json'], ['repos', 'list', '--bogus'],
  ['plugins', 'list'], ['plugins', 'list', '--json'], ['plugins', 'ls'], ['plugins', 'list', '--bogus'],
  ['mcp', 'list'], ['mcp', 'list', '--json'], ['mcp', 'list', 'claude', '--json'], ['mcp', 'ls', '-a', 'codex'],
  ['inspect', 'claude', '--brief'], ['inspect', 'claude', '--brief', '--json'], ['inspect', 'codex@latest', '--brief', '--json'], ['inspect', 'claude', '--rules', '--json'], ['inspect', 'claude', '--memory', '--json'],
  ['view', '--json'],
];
const NO_DEVICES = fs.mkdtempSync(path.join(os.tmpdir(), 'contract-no-devices-'));
const ENVS = [{}, { FORCE_COLOR: '1', COLUMNS: '80' }, { AGENTS_DEVICES_DIR: NO_DEVICES }];
const TRIES = 6;

const [ts, blood, statsFile] = process.argv.slice(2);
const fixture = ts === '--fleet-fixture';
if (!ts || !blood || (fixture && !statsFile)) {
  console.error('usage: contract.mjs <typescript command> <blood binary> [fleet.list result] | --fleet-fixture <command> <fleet.list result>');
  process.exit(2);
}

const run = (command, args, env) => new Promise((resolve) => {
  const [file, ...head] = command.split(' ');
  execFile(file, [...head, ...args], { env: { ...process.env, ...env }, maxBuffer: 1 << 28 }, (error, stdout, stderr) => {
    resolve(JSON.stringify([stdout, stderr, error ? error.code ?? error.signal : 0]));
  });
});

let standIn, result;
if (statsFile) {
  result = JSON.parse(fs.readFileSync(statsFile, 'utf8'));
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
if (fixture) {
  const expected = JSON.parse(fs.readFileSync(new URL('./testdata/fleet-output.json', import.meta.url)));
  const { alder, birch, cedar } = result.stats;
  const registry = path.join(NO_DEVICES, 'registry.json');
  const profiles = new URL('./testdata/home/.agents/.history/devices/registry.json', import.meta.url);
  const profile = JSON.parse(fs.readFileSync(profiles, 'utf8')).cedar;
  fs.writeFileSync(registry, JSON.stringify({ cedar: profile }));
  result.servedFromCache = false;
  for (const [name, stats, width, color, args] of [
    ['wide', { alder, birch, cedar }, '160', '0', ['devices', 'list', '--full']],
    ['narrow', { alder, birch }, '60', '1', ['devices']],
    ['single', { cedar, birch: { ...birch, reachable: false } }, '100', '0', ['devices', 'list']],
    ['offline', { cedar: { ...cedar, reachable: false } }, '80', '1', ['devices', 'list']],
  ]) {
    result.stats = stats;
    const actual = await run(blood, args, { AGENTS_DEVICES_DIR: NO_DEVICES, COLUMNS: width, FORCE_COLOR: color });
    if (actual !== JSON.stringify([expected[name], '', 0])) {
      console.error(`fleet fixture ${name} differs from TypeScript: ${actual}`);
      failed++;
    }
  }
} else for (const env of ENVS) for (const args of CASES) {
  const label = `${Object.entries(env).map(([k, v]) => `${k}=${v} `).join('')}agents ${args.join(' ')}`;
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
fs.rmSync(NO_DEVICES, { recursive: true });
console.log(failed ? `${failed} case(s) do not match` : 'every case matches');
process.exit(failed ? 1 : 0);
