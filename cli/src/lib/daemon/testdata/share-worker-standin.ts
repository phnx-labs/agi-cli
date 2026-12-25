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
  refuseReplies: boolean;
  dropReplies: boolean;
  requests: Array<{ method: string; path: string; headers: http.IncomingHttpHeaders; body?: unknown }>;
  close(): Promise<void>;
}

export async function startShareStandin(opts: { user: string; token: string }): Promise<ShareStandin> {
  let seq = 0;
  const events: Array<{ seq: number; share: string; thread: StandinThread }> = [];
  const open = new Map<http.ServerResponse, string>();
  const pages: StandinPage[] = [];
  const requests: ShareStandin['requests'] = [];
  const threads = new Map<string, StandinThread>();
  const publish = (share: string, thread: StandinThread) => {
    seq += 1;
    const snapshot = JSON.parse(JSON.stringify({ ...thread, cursor: seq })) as StandinThread;
    threads.set(thread.id, snapshot);
    events.push({ seq, share, thread: snapshot });
    for (const [res, s] of open) if (s === share) res.write(frame(seq, snapshot));
    return snapshot;
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://standin');
    const reply = /^\/__collab\/threads\/([^/]+)\/replies$/.exec(url.pathname);
    if (req.method === 'POST' && reply) {
      let raw = '';
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        const body = JSON.parse(raw || '{}') as { body?: string };
        requests.push({ method: 'POST', path: url.pathname, headers: req.headers, body });
        if (standin.dropReplies) { req.socket.destroy(); return; }
        if (standin.refuseReplies) { res.writeHead(503, { 'content-type': 'application/json' }).end('{"error":"unavailable"}'); return; }
        const thread = threads.get(decodeURIComponent(reply[1]!));
        if (req.headers.authorization !== `Bearer ${opts.token}` || !thread) {
          res.writeHead(thread ? 403 : 404, { 'content-type': 'application/json' }).end('{"error":"refused"}');
          return;
        }
        const kind = req.headers['x-collab-actor-kind'] === 'agent' ? 'agent' as const : 'human' as const;
        const posted = publish(url.searchParams.get('share') ?? '', { ...thread, comments: [...thread.comments,
          { id: `r${seq + 1}`, body: body.body ?? '', author: { id: 'owner-0001', name: 'Muqsit', kind }, created_at: new Date().toISOString() }] });
        res.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({ thread: posted }));
      });
      return;
    }
    requests.push({ method: req.method ?? 'GET', path: url.pathname, headers: req.headers });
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

  const standin: ShareStandin = {
    refuseReplies: false,
    dropReplies: false,
    origin: `http://127.0.0.1:${port}`,
    pages,
    requests,
    emit(share, thread) {
      publish(share, thread);
    },
    streams: () => open.size,
    async close() {
      for (const res of open.keys()) res.end();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  return standin;
}

function frame(seq: number, thread: StandinThread): string {
  return `id: ${seq}\nevent: thread\ndata: ${JSON.stringify({ thread })}\n\n`;
}
