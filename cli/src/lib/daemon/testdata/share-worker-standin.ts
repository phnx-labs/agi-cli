import * as http from 'http';
import type { AddressInfo } from 'net';


export interface StandinComment {
  id: string;
  body: string;
  author: { id: string; name: string; kind: 'human' | 'agent' };
  created_at: string;
  mentions?: string[];
}

export interface StandinThread {
  id: string;
  anchor: { quote?: string };
  comments: StandinComment[];
  cursor?: number;
}

export interface StandinPage {
  slug: string;
  session: string;
  publishedAt: string;
  label: string;
}

export interface ShareStandin {
  origin: string;
  pages: StandinPage[];
  emit(share: string, thread: StandinThread): void;
  streams(): number;
  close(): Promise<void>;
}

export async function startShareStandin(opts: { user: string; token: string }): Promise<ShareStandin> {
  let seq = 0;
  const events: Array<{ seq: number; share: string; thread: StandinThread }> = [];
  const open = new Map<http.ServerResponse, string>();
  const pages: StandinPage[] = [];

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://standin');
    if (req.headers.authorization !== `Bearer ${opts.token}`) {
      res.writeHead(403, { 'content-type': 'application/json' }).end('{"error":"forbidden"}');
      return;
    }
    if (url.searchParams.get('format') === 'json' && url.pathname !== `/${opts.user}`) {
      res.writeHead(403, { 'content-type': 'application/json' }).end('{"error":"namespace mismatch"}');
      return;
    }
    if (url.pathname === `/${opts.user}` && url.searchParams.get('format') === 'json') {
      const objects = pages.map((p) => ({ slug: p.slug, url: `https://share.getrush.ai/${opts.user}/${p.slug}`, session: p.session, publishedAt: p.publishedAt, label: p.label }));
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ user: opts.user, count: objects.length, objects }));
      return;
    }
    if (url.pathname === '/__collab/events') {
      const share = url.searchParams.get('share') ?? '';
      const after = Number(url.searchParams.get('after') ?? 0);
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      res.write('retry: 1000\n\n');
      const latest = new Map<string, (typeof events)[number]>();
      for (const e of events) if (e.share === share && e.seq > after) latest.set(e.thread.id, e);
      for (const e of [...latest.values()].sort((a, b) => a.seq - b.seq)) res.write(frame(e.seq, e.thread));
      open.set(res, share);
      req.on('close', () => open.delete(res));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"not found"}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    origin: `http://127.0.0.1:${port}`,
    pages,
    emit(share, thread) {
      seq += 1;
      const snapshot = JSON.parse(JSON.stringify({ ...thread, cursor: seq })) as StandinThread;
      events.push({ seq, share, thread: snapshot });
      for (const [res, s] of open) if (s === share) res.write(frame(seq, snapshot));
    },
    streams: () => open.size,
    async close() {
      for (const res of open.keys()) res.end();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function frame(seq: number, thread: StandinThread): string {
  return `id: ${seq}\nevent: thread\ndata: ${JSON.stringify({ thread })}\n\n`;
}
