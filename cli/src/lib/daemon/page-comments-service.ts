/**
 * Page comments (PHNX-4836): the page owner's comment on a page that a live session on this
 * box published is typed into that session once it is idle, through `agents send`'s delivery
 * (`sessionProvider`). Candidate pages are the sessions' `sharedLinks`; the owner's share
 * listing names the session that published each, so a session that only mentioned a page
 * hears nothing. Each page's `/__collab/events` stream is followed here as the artifacts-cli
 * login that published it. A comment that mentions anyone is for them (@Rush starts a cloud
 * run, rush/api `run-file-agent.ts`), and a session running `artifacts comments <page> --wait`
 * hears it itself. `<state>/page-comments/` keeps each page's cursor and delivered comments.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { atomicWriteFile } from '../fs-atomic.js';
import { getRuntimeStateDir } from '../state.js';
import { getActiveSessions, type ActiveSession } from '../session/active.js';
import { sessionProvider } from '../channels/providers/session.js';
import type { SendResult } from '../channels/registry.js';
import { descendantsOf, readAgentProcesses, type AgentProcess } from '../tmux/orphan-reap.js';
import { sseFrames, type SSEFrame } from '../cloud/stream.js';
import { BasePeriodicService, type DaemonContext } from './service.js';
import type { DaemonServiceId } from '../daemon-services.js';

const TICK_MS = 5_000;
const DEADLINE_MS = 20_000;
const LISTING_TTL_MS = 30 * 60_000;
const LISTING_RETRY_MS = 60_000;
const STREAM_MAX_MS = 11 * 60_000;
const RETRY_MAX_MS = 5 * 60_000;
const MAX_PAGES = 32;
const MAX_SEND_ATTEMPTS = 3;
const DELIVERED_KEEP = 200;
const BODY_MAX = 1500;
const QUOTE_MAX = 200;
const SHARE_HOST = 'share.getrush.ai';

export interface ArtifactsLogin {
  token: string;
  userId: string;
}

interface CollabComment {
  id: string;
  body: string | null;
  author: { id: string; name: string; kind: 'human' | 'agent' };
  created_at: string;
  mentions?: string[];
  deleted?: true;
}

export interface CollabThread {
  id: string;
  anchor?: { quote?: string };
  comments: CollabComment[];
  cursor?: number;
}

interface ListedPage {
  session: string | null;
  publishedAtMs: number;
  label: string | null;
}

interface PageState {
  cursor: number;
  sinceMs: number;
  delivered: string[];
}

interface Follow {
  url: string;
  origin: string;
  share: string;
  sessionId: string;
  title: string;
  state: PageState;
  seen: Map<string, number>;
  stopped: boolean;
  abort?: AbortController;
  wake?: () => void;
}

interface Pending {
  follow: Follow;
  thread: CollabThread;
  comment: CollabComment;
  cursor: number;
  attempts: number;
}

type FetchFn = (url: string, init: { headers: Record<string, string>; signal?: AbortSignal }) => Promise<Response>;

interface PageCommentsServiceOptions {
  getSessions?: () => Promise<ActiveSession[]>;
  send?: (text: string, sessionId: string) => Promise<SendResult>;
  readLogin?: () => Promise<ArtifactsLogin | null>;
  fetch?: FetchFn;
  readProcesses?: () => Promise<AgentProcess[]>;
  stateDir?: string;
  now?: () => number;
}

/** The artifacts-cli Phoenix login (`artifacts auth login`): the identity that publishes, and owns, the pages. */
export async function readArtifactsLogin(): Promise<ArtifactsLogin | null> {
  const dir = process.env.ARTIFACTS_CONFIG ? path.dirname(process.env.ARTIFACTS_CONFIG) : path.join(os.homedir(), '.artifacts');
  try {
    const s = JSON.parse(await fs.promises.readFile(path.join(dir, 'phoenix-session.json'), 'utf-8')) as { access_token?: string; userId?: string; expires_at?: number };
    if (!s.access_token || !s.userId) return null;
    if (typeof s.expires_at === 'number' && s.expires_at <= Date.now()) return null;
    return { token: s.access_token, userId: s.userId };
  } catch {
    return null;
  }
}

/** The newest comment of a thread when it is the owner's, new since `sinceMs`, and addressed to no one. */
export function commentForAgent(thread: CollabThread, ownerId: string, sinceMs: number): CollabComment | null {
  const last = thread.comments.at(-1);
  if (!last || last.deleted || !last.body?.trim()) return null;
  if (last.author.kind !== 'human' || last.author.id !== ownerId) return null;
  if (last.mentions?.length) return null;
  const at = Date.parse(last.created_at);
  return Number.isFinite(at) && at >= sinceMs ? last : null;
}

/** A commenter's text on one terminal line: no control or bidi characters, no newlines. */
function oneLine(value: string, max: number): string {
  const flat = value
    .replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export function commentPrompt(page: { url: string; title: string }, thread: CollabThread, comment: CollabComment): string {
  const quote = thread.anchor?.quote ? oneLine(thread.anchor.quote, QUOTE_MAX) : '';
  return `[Page comment] ${oneLine(comment.author.name, 80)} commented on your page "${oneLine(page.title, 120)}" (${page.url}), thread ${thread.id}`
    + `${quote ? `, on "${quote}"` : ''}: ${oneLine(comment.body ?? '', BODY_MAX)}`
    + ` | Answer in that thread: artifacts comments reply ${page.url} ${thread.id} "<your reply>"`;
}

function pageOf(raw: string): { url: string; origin: string; share: string; namespace: string } | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const parts = url.pathname.split('/').filter(Boolean);
  if (url.hostname !== SHARE_HOST || parts.length !== 2) return null;
  const share = `/${parts[0]}/${parts[1]}`;
  return { url: `${url.origin}${share}`, origin: url.origin, share, namespace: parts[0]! };
}

export class PageCommentsService extends BasePeriodicService {
  readonly id: DaemonServiceId = 'page-comments';
  readonly intervalMs = TICK_MS;
  readonly deadlineMs = DEADLINE_MS;

  private readonly getSessions: () => Promise<ActiveSession[]>;
  private readonly send: (text: string, sessionId: string) => Promise<SendResult>;
  private readonly readLogin: () => Promise<ArtifactsLogin | null>;
  private readonly fetch: FetchFn;
  private readonly readProcesses: () => Promise<AgentProcess[]>;
  private readonly stateDir: string;
  private readonly now: () => number;
  private readonly follows = new Map<string, Follow>();
  private pending: Pending[] = [];
  private listing = new Map<string, ListedPage>();
  private listedAt = 0;
  private listingTriedAt = 0;
  private loggedNoLogin = false;
  private ctxRef: DaemonContext | null = null;

  constructor(opts: PageCommentsServiceOptions = {}) {
    super();
    this.getSessions = opts.getSessions ?? (() => getActiveSessions());
    this.send = opts.send ?? ((text, sessionId) => sessionProvider.send(text, { target: sessionId }));
    this.readLogin = opts.readLogin ?? readArtifactsLogin;
    this.fetch = opts.fetch ?? ((url, init) => fetch(url, init));
    this.readProcesses = opts.readProcesses ?? (() => readAgentProcesses());
    this.stateDir = opts.stateDir ?? path.join(getRuntimeStateDir(), 'page-comments');
    this.now = opts.now ?? Date.now;
  }

  /** Pages followed right now, for tests and diagnostics. */
  followedPages(): string[] {
    return [...this.follows.keys()];
  }

  protected async onStart(ctx: DaemonContext): Promise<void> {
    this.ctxRef = ctx;
  }

  protected async onStop(): Promise<void> {
    for (const follow of this.follows.values()) this.stopFollow(follow);
    this.follows.clear();
    this.pending = [];
  }

  protected async onTick(ctx: DaemonContext): Promise<void> {
    this.ctxRef = ctx;
    const login = await this.readLogin();
    if (!login) {
      if (!this.loggedNoLogin) ctx.log('INFO', 'page-comments: no artifacts-cli login on this box (artifacts auth login); following no pages', { event: 'page_comments.no_login' });
      this.loggedNoLogin = true;
      await this.onStop();
      return;
    }
    this.loggedNoLogin = false;
    const sessions = await this.getSessions();
    const wanted = await this.wantedPages(ctx, login, sessions);

    for (const [url, follow] of this.follows) {
      if (wanted.get(url)?.sessionId === follow.sessionId) continue;
      this.stopFollow(follow);
      this.follows.delete(url);
      this.pending = this.pending.filter((p) => p.follow !== follow);
    }
    for (const [url, want] of wanted) {
      if (this.follows.has(url)) continue;
      const page = pageOf(url)!;
      const state = await this.readState(page.share, want.publishedAtMs);
      const follow: Follow = { ...page, sessionId: want.sessionId, title: want.title, state, seen: new Map(), stopped: false };
      this.follows.set(url, follow);
      ctx.log('INFO', `page-comments: following ${url} for session ${want.sessionId.slice(0, 8)}`, { event: 'page_comments.follow', url, sessionId: want.sessionId });
      void this.run(follow, login.userId);
    }

    await this.deliver(ctx, sessions);
  }

  /** Each live session's own pages: in its `sharedLinks` and published by it, per the owner's listing. */
  private async wantedPages(ctx: DaemonContext, login: ArtifactsLogin, sessions: ActiveSession[]): Promise<Map<string, { sessionId: string; title: string; publishedAtMs: number }>> {
    const candidates: Array<{ url: string; sessionId: string; atMs: number; namespace: string }> = [];
    for (const session of sessions) {
      if (!session.sessionId) continue;
      for (const link of session.sharedLinks ?? []) {
        const page = pageOf(link.url);
        if (page) candidates.push({ url: page.url, sessionId: session.sessionId, atMs: link.atMs, namespace: page.namespace });
      }
    }
    const nowMs = this.now();
    const unknown = candidates.some((c) => !this.listing.has(c.url.toLowerCase()));
    const stale = nowMs - this.listedAt >= LISTING_TTL_MS;
    if (candidates.length && (unknown || stale) && nowMs - this.listingTriedAt >= LISTING_RETRY_MS) {
      this.listingTriedAt = nowMs;
      await this.refreshListing(ctx, login, [...new Set(candidates.map((c) => c.namespace))]);
    }
    const wanted = new Map<string, { sessionId: string; title: string; publishedAtMs: number }>();
    for (const c of candidates.sort((a, b) => b.atMs - a.atMs)) {
      const listed = this.listing.get(c.url.toLowerCase());
      if (!listed || listed.session !== c.sessionId || wanted.has(c.url)) continue;
      if (wanted.size >= MAX_PAGES) break;
      wanted.set(c.url, { sessionId: c.sessionId, title: listed.label ?? c.url, publishedAtMs: listed.publishedAtMs });
    }
    return wanted;
  }

  private async refreshListing(ctx: DaemonContext, login: ArtifactsLogin, namespaces: string[]): Promise<void> {
    const next = new Map<string, ListedPage>();
    for (const namespace of namespaces) {
      const listUrl = `https://${SHARE_HOST}/${encodeURIComponent(namespace)}?format=json&scope=mine`;
      let res: Response;
      try {
        res = await this.fetch(listUrl, { headers: { authorization: `Bearer ${login.token}`, accept: 'application/json' } });
      } catch (err) {
        ctx.log('WARN', `page-comments: share listing unreachable: ${(err as Error).message}`, { event: 'page_comments.listing_failed', upstream: SHARE_HOST });
        return;
      }
      if (res.status === 404) continue;
      if (!res.ok) {
        ctx.log('WARN', `page-comments: share listing answered ${res.status}`, { event: 'page_comments.listing_failed', upstream: SHARE_HOST, status: res.status });
        return;
      }
      const body = (await res.json()) as { objects?: Array<{ url?: string; session?: string | null; publishedAt?: string; label?: string | null }> };
      for (const o of body.objects ?? []) {
        const page = o.url ? pageOf(o.url) : null;
        if (!page) continue;
        const at = Date.parse(o.publishedAt ?? '');
        next.set(page.url.toLowerCase(), { session: o.session ?? null, publishedAtMs: Number.isFinite(at) ? at : 0, label: o.label ?? null });
      }
    }
    this.listing = next;
    this.listedAt = this.now();
  }

  /** Follows one page's event stream until stopped, reconnecting from the last cursor. */
  private async run(follow: Follow, ownerId: string): Promise<void> {
    let backoff = 1000;
    while (!follow.stopped) {
      const login = await this.readLogin();
      let retryMs = backoff;
      if (login) {
        const abort = new AbortController();
        follow.abort = abort;
        const lifetime = setTimeout(() => abort.abort(), STREAM_MAX_MS);
        try {
          const query = new URLSearchParams({ share: follow.share, after: String(follow.state.cursor) });
          const res = await this.fetch(`${follow.origin}/__collab/events?${query}`, {
            headers: { authorization: `Bearer ${login.token}`, accept: 'text/event-stream' },
            signal: abort.signal,
          });
          if (res.ok) {
            backoff = 1000;
            retryMs = 1000;
            for await (const frame of sseFrames(res)) await this.onFrame(follow, frame, ownerId);
          } else {
            await res.body?.cancel().catch(() => undefined);
            if (res.status === 404) {
              this.log('INFO', `page-comments: ${follow.url} is gone (404); not following it`, { event: 'page_comments.gone', url: follow.url });
              return;
            }
            this.log('WARN', `page-comments: ${follow.url} events answered ${res.status}`, { event: 'page_comments.stream_refused', upstream: SHARE_HOST, status: res.status });
            if (res.status === 401 || res.status === 403) retryMs = RETRY_MAX_MS;
            else backoff = Math.min(backoff * 2, RETRY_MAX_MS);
          }
        } catch (err) {
          if (follow.stopped) return;
          if (!abort.signal.aborted) {
            this.log('DEBUG', `page-comments: ${follow.url} stream dropped: ${(err as Error).message}`, { event: 'page_comments.stream_dropped', upstream: SHARE_HOST });
            backoff = Math.min(backoff * 2, RETRY_MAX_MS);
          }
        } finally {
          clearTimeout(lifetime);
        }
      } else {
        retryMs = RETRY_MAX_MS;
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, retryMs);
        follow.wake = () => { clearTimeout(timer); resolve(); };
      });
    }
  }

  private async onFrame(follow: Follow, frame: SSEFrame, ownerId: string): Promise<void> {
    if (follow.stopped) return;
    const frameCursor = frame.id && /^\d+$/.test(frame.id) ? Number(frame.id) : undefined;
    if (frame.event === 'purged') follow.seen.clear();
    let thread: CollabThread | undefined;
    if (frame.event === 'thread') {
      try {
        thread = (JSON.parse(frame.data) as { thread?: CollabThread }).thread;
      } catch {
        thread = undefined;
      }
    }
    const cursor = Math.max(follow.state.cursor, frameCursor ?? thread?.cursor ?? 0);
    if (thread && Array.isArray(thread.comments)) {
      const before = follow.seen.get(thread.id) ?? 0;
      follow.seen.set(thread.id, Math.max(before, thread.comments.length));
      const comment = thread.comments.length > before ? commentForAgent(thread, ownerId, follow.state.sinceMs) : null;
      if (comment && !follow.state.delivered.includes(comment.id) && !this.pending.some((p) => p.comment.id === comment.id)) {
        this.pending.push({ follow, thread, comment, cursor, attempts: 0 });
        this.log('INFO', `page-comments: queued a comment on ${follow.url} for session ${follow.sessionId.slice(0, 8)}`, { event: 'page_comments.queued', url: follow.url, thread: thread.id });
      }
    }
    if (cursor === follow.state.cursor) return;
    follow.state.cursor = cursor;
    await this.writeState(follow);
  }

  /** Types each queued comment into its session once that session is idle, one per session per tick. */
  private async deliver(ctx: DaemonContext, sessions: ActiveSession[]): Promise<void> {
    if (!this.pending.length) return;
    const byId = new Map(sessions.filter((s) => s.sessionId).map((s) => [s.sessionId!, s]));
    let procs: AgentProcess[] | null = null;
    const busy = new Set<string>();
    for (const item of [...this.pending]) {
      const { follow } = item;
      const session = byId.get(follow.sessionId);
      if (!session || !atPrompt(session) || busy.has(follow.sessionId)) continue;
      busy.add(follow.sessionId);
      procs ??= await this.readProcesses();
      if (waitsOnPage(procs, session.pid, follow.share)) {
        await this.settle(item);
        ctx.log('INFO', `page-comments: session ${follow.sessionId.slice(0, 8)} is waiting on ${follow.url} itself; not typing`, { event: 'page_comments.self_wait', url: follow.url });
        continue;
      }
      const result = await this.send(commentPrompt(follow, item.thread, item.comment), follow.sessionId);
      if (result.ok) {
        await this.settle(item);
        ctx.log('INFO', `page-comments: delivered a comment on ${follow.url} to session ${follow.sessionId.slice(0, 8)} (${result.backend ?? 'session'})`, { event: 'page_comments.delivered', url: follow.url, thread: item.thread.id, backend: result.backend });
        continue;
      }
      item.attempts += 1;
      const dropped = item.attempts >= MAX_SEND_ATTEMPTS;
      if (dropped) await this.settle(item);
      ctx.log('WARN', `page-comments: could not type into session ${follow.sessionId.slice(0, 8)}: ${result.error ?? 'unknown error'}${dropped ? '; dropped' : ''}`, { event: 'page_comments.send_failed', url: follow.url, attempts: item.attempts });
    }
  }

  private async settle(item: Pending): Promise<void> {
    this.pending = this.pending.filter((p) => p !== item);
    const { state } = item.follow;
    state.delivered = [...state.delivered, item.comment.id].slice(-DELIVERED_KEEP);
    await this.writeState(item.follow);
  }

  private stopFollow(follow: Follow): void {
    follow.stopped = true;
    follow.abort?.abort();
    follow.wake?.();
  }

  private statePath(share: string): string {
    return path.join(this.stateDir, `${encodeURIComponent(share)}.json`);
  }

  private async readState(share: string, publishedAtMs: number): Promise<PageState> {
    try {
      const s = JSON.parse(await fs.promises.readFile(this.statePath(share), 'utf-8')) as Partial<PageState>;
      if (typeof s.cursor === 'number' && typeof s.sinceMs === 'number' && Array.isArray(s.delivered)) return s as PageState;
    } catch {
    }
    return { cursor: 0, sinceMs: publishedAtMs, delivered: [] };
  }

  /** The cursor saved is the one before the oldest comment still waiting, so a restart replays it. */
  private async writeState(follow: Follow): Promise<void> {
    const waiting = this.pending.filter((p) => p.follow === follow).map((p) => p.cursor - 1);
    const cursor = Math.min(follow.state.cursor, ...waiting);
    await fs.promises.mkdir(this.stateDir, { recursive: true });
    await atomicWriteFile(this.statePath(follow.share), JSON.stringify({ ...follow.state, cursor }), 'utf-8');
  }

  private log(level: string, message: string, fields: Record<string, unknown>): void {
    this.ctxRef?.log(level, message, fields);
  }
}

/** Waiting at its prompt: idle, or idle with no terminal attached (`orphaned`), never mid-turn or on an ask. */
export function atPrompt(session: Pick<ActiveSession, 'status' | 'activity'>): boolean {
  return session.status === 'idle' || (session.status === 'orphaned' && session.activity === 'idle');
}

/** A `artifacts comments <page> --wait` the session started: it wakes the session on its own. */
export function waitsOnPage(procs: AgentProcess[], sessionPid: number | undefined, share: string): boolean {
  if (!sessionPid) return false;
  const tree = new Set(descendantsOf(procs, [sessionPid]));
  const slug = share.split('/').pop()!;
  return procs.some((p) => tree.has(p.pid) && /\bcomments\b/.test(p.args) && /--wait\b/.test(p.args) && p.args.includes(slug));
}
