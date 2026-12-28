import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fetchPeerPreviewDigest, fetchPeerSessionRow } from './remote-list.js';

const ID = 'abcd7777-1111-4222-8333-444455556666';
let root: string;
let saved: { path?: string; devices?: string };

// `ssh` here runs the remote command on this machine, and `sessions` stands in for
// the peer's standalone CLI, so the whole read (registry, command, capture, parse) is real.
beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'peer-sessions-'));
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
    `if [ "$1" = preview ]; then echo '{"schemaVersion":1,"lastAssistant":"shipped it","changes":{"created":1,"modified":2,"deleted":0}}'; exit 0; fi`,
    `if [ "$1" = "${ID}" ]; then echo '[{"id":"${ID}","cwd":"/srv/work","ticketId":"PHNX-1"}]'; exit 0; fi`,
    'echo "error: unknown command" >&2; exit 1',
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
  saved = { path: process.env.PATH, devices: process.env.AGENTS_DEVICES_DIR };
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
  process.env.AGENTS_DEVICES_DIR = devices;
  process.env.PEER_LOG = path.join(root, 'peer.log');
});

afterAll(() => {
  process.env.PATH = saved.path;
  if (saved.devices === undefined) delete process.env.AGENTS_DEVICES_DIR;
  else process.env.AGENTS_DEVICES_DIR = saved.devices;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('reading a peer through its standalone sessions CLI', () => {
  it('asks `sessions preview <id> --local --json` for the digest and `sessions <id> --json --local` for the row', async () => {
    expect(await fetchPeerPreviewDigest(ID, 'fixture-peer')).toEqual({
      schemaVersion: 1, lastAssistant: 'shipped it', changes: { created: 1, modified: 2, deleted: 0 },
    });
    expect(await fetchPeerSessionRow(ID, 'fixture-peer')).toEqual({ id: ID, cwd: '/srv/work', ticketId: 'PHNX-1' });
    const log = fs.readFileSync(process.env.PEER_LOG!, 'utf-8');
    expect(log).toContain(`sessions preview ${ID} --local --json`);
    expect(log).toContain(`sessions ${ID} --json --local`);
    expect(log).not.toMatch(/\bagents\b/);
  });

  it('answers undefined, never a guess, for a device it cannot name or a peer that refuses', async () => {
    expect(await fetchPeerPreviewDigest(ID, 'not-registered')).toBeUndefined();
    expect(await fetchPeerSessionRow('ffff0000-1111-4222-8333-444455556666', 'fixture-peer')).toBeUndefined();
  });
});
