import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const ID = 'abcd7777-1111-4222-8333-444455556666';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'peer-sessions-'));
const peerHome = path.join(root, 'peer-home');
const transcript = path.join(peerHome, '.claude', 'projects', '-srv-work', `${ID}.jsonl`);
fs.mkdirSync(path.dirname(transcript), { recursive: true });
fs.copyFileSync(path.join(import.meta.dirname, 'testdata', 'peer-claude.jsonl'), transcript);

const saved = { home: process.env.HOME, realHome: process.env.AGENTS_REAL_HOME, path: process.env.PATH, devices: process.env.AGENTS_DEVICES_DIR };
process.env.HOME = peerHome;
process.env.AGENTS_REAL_HOME = peerHome;
const { upsertSession, closeDB } = await import('../db.js');
const { fetchPeerPreviewDigest, fetchPeerSessionRow } = await import('./remote-list.js');
const { invocation, resolveSessionsBin } = await import('../../sessions-client.js');

beforeAll(() => {
  upsertSession({
    id: ID, shortId: ID.slice(0, 8), agent: 'claude', timestamp: '2026-10-11T10:00:00.000Z',
    filePath: transcript, cwd: '/srv/work', ticketId: 'PHNX-1', topic: 'Add a retry',
  }, fs.readFileSync(transcript, 'utf-8'));
  closeDB();

  const { command, prefix } = invocation(resolveSessionsBin());
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'ssh'), [
    '#!/usr/bin/env bash',
    'for last; do :; done',
    'echo "$last" >> "$PEER_LOG"',
    'exec bash -c "${last/#bash -lc /bash -c }"',
  ].join('\n'), { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'sessions'), [
    '#!/usr/bin/env bash',
    `HOME=${JSON.stringify(peerHome)} AGENTS_REAL_HOME=${JSON.stringify(peerHome)} exec ${[command, ...prefix].map((part) => JSON.stringify(part)).join(' ')} "$@"`,
  ].join('\n'), { mode: 0o755 });
  const devices = path.join(root, 'devices');
  fs.mkdirSync(devices);
  fs.writeFileSync(path.join(devices, 'registry.json'), JSON.stringify({
    'fixture-peer': {
      name: 'fixture-peer', platform: 'linux', shell: 'posix',
      address: { via: 'manual', dnsName: 'fixture-peer.invalid' }, user: 'agent',
      auth: { method: 'key' }, createdAt: new Date(0).toISOString(),
    },
  }));
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
  process.env.AGENTS_DEVICES_DIR = devices;
  process.env.PEER_LOG = path.join(root, 'peer.log');
});

afterAll(() => {
  process.env.HOME = saved.home;
  process.env.AGENTS_REAL_HOME = saved.realHome;
  process.env.PATH = saved.path;
  if (saved.devices === undefined) delete process.env.AGENTS_DEVICES_DIR;
  else process.env.AGENTS_DEVICES_DIR = saved.devices;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('reading a peer through its standalone sessions CLI', () => {
  it('gets the digest and the row from the real `sessions` bin, never from the peer agents-cli', async () => {
    const digest = await fetchPeerPreviewDigest(ID, 'fixture-peer');
    expect(digest).toMatchObject({
      lastAssistant: 'Shipped the retry in retry.ts.',
      changes: { created: 1, modified: 0, deleted: 0 },
    });
    expect(await fetchPeerSessionRow(ID, 'fixture-peer')).toMatchObject({ id: ID, cwd: '/srv/work', ticketId: 'PHNX-1' });
    const log = fs.readFileSync(process.env.PEER_LOG!, 'utf-8');
    expect(log).toContain(`sessions preview ${ID} --local --json`);
    expect(log).toContain(`sessions ${ID} --json --local`);
    expect(log).not.toMatch(/\bagents\b/);
  }, 30_000);

  it('answers undefined, never a guess, for a device it cannot name or a session the peer does not hold', async () => {
    expect(await fetchPeerPreviewDigest(ID, 'not-registered')).toBeUndefined();
    const missing = 'ffff0000-1111-4222-8333-444455556666';
    expect(await fetchPeerPreviewDigest(missing, 'fixture-peer')).toBeUndefined();
    expect(await fetchPeerSessionRow(missing, 'fixture-peer')).toBeUndefined();
  }, 30_000);
});
