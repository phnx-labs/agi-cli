import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { atomicWriteFile } from '../fs-atomic.js';
import { getRuntimeStateDir } from '../state.js';
import type { ActiveSession } from '../session/active.js';
import { loadLocalActiveSessions } from '../session/session-cache.js';
import { sessionProvider } from '../channels/providers/session.js';
import type { SendResult } from '../channels/registry.js';
import { descendantsOf, readAgentProcesses, type AgentProcess } from '../tmux/orphan-reap.js';
import { sseFrames, type SSEFrame } from '../cloud/stream.js';
import { BasePeriodicService, type DaemonContext } from './service.js';
import type { DaemonServiceId } from '../daemon-services.js';

const TICK_MS = 5_000;
const DEADLINE_MS = 60_000;
const LISTING_TTL_MS = 30 * 60_000;
const LISTING_RETRY_MS = 60_000;
const LISTING_TIMEOUT_MS = 90_000;
const CONNECT_TIMEOUT_MS = 30_000;
const STREAM_MAX_MS = 11 * 60_000;
const RETRY_MAX_MS = 5 * 60_000;
const SEND_RETRY_MS = 5_000;
const UNLISTED_TTL_MS = 3 * 60_000;
const HEALTHY_STREAM_MS = 30_000;
const MAX_PAGES = 32;
const DELIVERED_KEEP = 200;
const CLAIM_WINDOW_MS = 8_000;
const CLAIM_TEXT = 'Queued for your session on ';
const BODY_MAX = 1500;
const QUOTE_MAX = 200;
const SHARE_HOST = 'share.getrush.ai';
const RUSH_AUTHOR = 'rush';
const RUN_LINK = /https:\/\/cloud\.getrush\.ai\/console\/runs\/[\w-]+/;

export interface ArtifactsLogin {
  token: string;
  userId: string;
}

export interface CollabComment {
  id: string;
  body: string | null;
  author: { id: string; name: string; kind: 'human' | 'agent' };
  created_at: string;
  mentions?: string[];
  deleted?: true;
}

export interface CollabThread {
  id: string;
  status?: 'open' | 'resolved';
  anchor?: { quote?: string };
  comments: CollabComment[];
  cursor?: number;
}

interface ListedPage {
  namespace: string;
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
  harness: string;
  title: string;
  state: PageState;
  stopped: boolean;
  abort?: AbortController;
  wake?: () => void;
}

export interface HandedToRush {
  mention: CollabComment;
  run: string;
}

interface Pending {
  follow: Follow;
  thread: CollabThread;
  comments: CollabComment[];
  handed?: HandedToRush[];
  cursor: number;
  attempts: number;
  retryAt: number;
}

type FetchFn = (url: string, init: { method?: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<Response>;

interface PageCommentsServiceOptions {
  getSessions?: () => Promise<ActiveSession[]>;
  send?: (text: string, sessionId: string) => Promise<SendResult>;
  readLogin?: () => Promise<ArtifactsLogin | null>;
  fetch?: FetchFn;
  readProcesses?: () => Promise<AgentProcess[]>;
  processStart?: (pid: number) => Promise<number | null>;
  readLive?: (sessionId: string) => Promise<ActiveSession | undefined>;
  stateDir?: string;
  now?: () => number;
}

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

export function mentionsSession(comment: CollabComment, sessionId: string): boolean {
  return !!comment.mentions?.some((id) => id.endsWith(`+${sessionId}`));
}

const handedKey = (h: HandedToRush): string => `rush:${h.mention.id}`;

const isClaim = (c: CollabComment): boolean => c.author.kind === 'agent' && !!c.body?.startsWith(CLAIM_TEXT);

export function commentsForAgent(thread: CollabThread, ownerId: string, sinceMs: number, sessionId = ''): CollabComment[] {
  if (thread.status === 'resolved') return [];
  const run: CollabComment[] = [];
  for (let i = thread.comments.length - 1; i >= 0; i -= 1) {
    const c = thread.comments[i]!;
    if (isClaim(c)) continue;
    if (c.author.kind === 'agent') break;
    if (c.author.id === ownerId) run.unshift(c);
  }
  return run.filter((c) => {
    if (c.deleted || !c.body?.trim() || (c.mentions?.length && !mentionsSession(c, sessionId))) return false;
    const at = Date.parse(c.created_at);
    return Number.isFinite(at) && at >= sinceMs;
  });
}

const isRush = (c: CollabComment): boolean => c.author.kind === 'agent' && c.author.id === RUSH_AUTHOR;

/** The owner's mentions of this session that Rush answered instead, each with the run answering it: Rush
 * spoke after the mention and the session's agent never did. Rush links the run when it starts one; a later
 * mention in the thread goes to that same run, so it carries the thread's earlier link. */
export function handedToRush(thread: CollabThread, ownerId: string, sinceMs: number, sessionId: string): HandedToRush[] {
  if (thread.status === 'resolved') return [];
  const linkIn = (cs: CollabComment[]) => cs.filter(isRush).map((c) => RUN_LINK.exec(c.body ?? '')?.[0]).filter((l): l is string => !!l);
  const handed: HandedToRush[] = [];
  thread.comments.forEach((c, i) => {
    if (c.deleted || c.author.kind !== 'human' || c.author.id !== ownerId || !mentionsSession(c, sessionId)) return;
    if (!(Date.parse(c.created_at) >= sinceMs)) return;
    const after = thread.comments.slice(i + 1);
    if (!after.some(isRush) || after.some((a) => a.author.kind === 'agent' && !isRush(a))) return;
    const run = linkIn(after)[0] ?? linkIn(thread.comments.slice(0, i)).at(-1);
    if (run) handed.push({ mention: c, run });
  });
  return handed;
}

function oneLine(value: string, max: number): string {
  const flat = value
    .replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export function commentPrompt(page: { url: string; title: string }, thread: CollabThread, comments: CollabComment[]): string {
  const quote = thread.anchor?.quote ? oneLine(thread.anchor.quote, QUOTE_MAX) : '';
  const who = oneLine(comments[0]?.author.name ?? '', 80);
  const said = comments.map((c) => oneLine(c.body ?? '', BODY_MAX)).join(' Then: ');
  return `[Page comment] ${who} commented on your page "${oneLine(page.title, 120)}" (${page.url}), thread ${thread.id}`
    + `${quote ? `, on "${quote}"` : ''}: ${said}`
    + ` | Answer in that thread: artifacts comments reply ${page.url} ${thread.id} "<your reply>"`;
}

export function handedPrompt(page: { url: string; title: string }, thread: CollabThread, handed: HandedToRush[]): string {
  const quote = thread.anchor?.quote ? oneLine(thread.anchor.quote, QUOTE_MAX) : '';
  const who = oneLine(handed[0]?.mention.author.name ?? '', 80);
  const said = handed.map((h) => oneLine(h.mention.body ?? '', BODY_MAX)).join(' Then: ');
  const runs = [...new Set(handed.map((h) => h.run))].join(' and ');
  return `[Page comment answered by Rush] ${who} mentioned you on your page "${oneLine(page.title, 120)}" (${page.url}), thread ${thread.id}`
    + `${quote ? `, on "${quote}"` : ''}: ${said}`
    + ` | This machine did not pick it up in time, so a Rush run is answering it instead: ${runs}. Its answer is posted in that thread;`
    + ` do not answer it again or contradict it. Read the thread: artifacts comments ${page.url}`;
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

export function atPrompt(session: Pick<ActiveSession, 'status' | 'activity'>): boolean {
  return session.status === 'idle' || (session.status === 'orphaned' && session.activity === 'idle');
}

export function waitsOnPage(procs: AgentProcess[], sessionPid: number | undefined, share: string, onlyPage = false): number[] {
  if (!sessionPid) return [];
  const tree = new Set(descendantsOf(procs, [sessionPid]).filter((pid) => pid !== sessionPid));
  const page = new RegExp(`${share.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w.%-])`);
  return procs
    .filter((p) => tree.has(p.pid) && /^(\S*\/)?((node|bun)\s+(\S*\/)?)?artifacts\s+comments\s/.test(p.args) && /\s--wait\b/.test(p.args))
    .filter((p) => page.test(p.args) || (onlyPage && !/https?:\/\//.test(p.args)))
    .map((p) => p.pid);
}

const execFileAsync = promisify(execFile);

async function processStartedMs(pid: number): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 5_000 });
    const at = Date.parse(stdout.trim());
    return Number.isFinite(at) ? at : null;
  } catch {
    return null;
  }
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
  private readonly processStart: (pid: number) => Promise<number | null>;
  private readonly readLive: (sessionId: string) => Promise<ActiveSession | undefined>;
  private readonly stateDir: string;
  private readonly now: () => number;
  private readonly follows = new Map<string, Follow>();
  private pending: Pending[] = [];
  private sessions = new Map<string, ActiveSession>();
  private listing = new Map<string, ListedPage>();
  private unlisted = new Map<string, number>();
  private listedAt = 0;
  private listingTriedAt = 0;
  private refreshing: Promise<void> | null = null;
  private loggedNoLogin = false;
  private ctxRef: DaemonContext | null = null;

  constructor(opts: PageCommentsServiceOptions = {}) {
    super();
    this.getSessions = opts.getSessions ?? (async () => (await loadLocalActiveSessions()).sessions);
    this.send = opts.send ?? ((text, sessionId) => sessionProvider.send(text, { target: sessionId }));
    this.readLogin = opts.readLogin ?? readArtifactsLogin;
    this.fetch = opts.fetch ?? ((url, init) => fetch(url, init));
    this.readProcesses = opts.readProcesses ?? (() => readAgentProcesses());
    this.processStart = opts.processStart ?? processStartedMs;
    this.readLive = opts.readLive ?? (async (id) => (await loadLocalActiveSessions({ forceRefresh: true })).sessions.find((s) => s.sessionId === id));
    this.stateDir = opts.stateDir ?? path.join(getRuntimeStateDir(), 'page-comments');
    this.now = opts.now ?? Date.now;
  }

  async listingSettled(): Promise<void> {
    await this.refreshing;
  }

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
    this.sessions = new Map(sessions.filter((s) => s.sessionId).map((s) => [s.sessionId!, s]));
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
      const harness = this.sessions.get(want.sessionId)?.kind ?? '';
      const follow: Follow = { ...page, sessionId: want.sessionId, harness, title: want.title, state, stopped: false };
      this.follows.set(url, follow);
      ctx.log('INFO', `page-comments: following ${url} for session ${want.sessionId.slice(0, 8)}`, { event: 'page_comments.follow', url, sessionId: want.sessionId });
      void this.run(follow, login.userId);
    }

    await this.deliver(ctx);
  }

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
    const unknown = candidates.some((c) => {
      const key = c.url.toLowerCase();
      return !this.listing.has(key) && nowMs - (this.unlisted.get(key) ?? -Infinity) >= UNLISTED_TTL_MS;
    });
    const stale = nowMs - this.listedAt >= LISTING_TTL_MS;
    if (candidates.length && (unknown || stale) && !this.refreshing && nowMs - this.listingTriedAt >= LISTING_RETRY_MS) {
      this.listingTriedAt = nowMs;
      this.refreshing = this.refreshListing(ctx, login, [...new Set(candidates.map((c) => c.namespace))])
        .then((answered) => {
          for (const c of candidates) {
            const key = c.url.toLowerCase();
            if (answered.has(c.namespace) && !this.listing.has(key)) this.unlisted.set(key, this.now());
          }
        })
        .catch((err: Error) => ctx.log('WARN', `page-comments: share listing failed: ${err.message}`, { event: 'page_comments.listing_failed', upstream: SHARE_HOST }))
        .finally(() => {
          this.refreshing = null;
          this.listingTriedAt = this.now();
        });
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

  private async refreshListing(ctx: DaemonContext, login: ArtifactsLogin, namespaces: string[]): Promise<Set<string>> {
    let anyListed = false;
    const answered = new Set<string>();
    for (const namespace of namespaces) {
      const listUrl = `https://${SHARE_HOST}/${encodeURIComponent(namespace)}?format=json&scope=mine`;
      let objects: Array<{ url?: string; session?: string | null; publishedAt?: string; label?: string | null }>;
      try {
        const res = await this.fetch(listUrl, { headers: { authorization: `Bearer ${login.token}`, accept: 'application/json' }, signal: AbortSignal.timeout(LISTING_TIMEOUT_MS) });
        if (res.status === 403 || res.status === 404) {
          await res.body?.cancel().catch(() => undefined);
          this.replaceNamespace(namespace, []);
          answered.add(namespace);
          continue;
        }
        if (!res.ok) {
          await res.body?.cancel().catch(() => undefined);
          ctx.log('WARN', `page-comments: share listing for ${namespace} answered ${res.status}`, { event: 'page_comments.listing_failed', upstream: SHARE_HOST, status: res.status });
          continue;
        }
        objects = ((await res.json()) as { objects?: typeof objects }).objects ?? [];
      } catch (err) {
        ctx.log('WARN', `page-comments: share listing for ${namespace} unreachable: ${(err as Error).message}`, { event: 'page_comments.listing_failed', upstream: SHARE_HOST });
        continue;
      }
      const pages: Array<[string, ListedPage]> = [];
      for (const o of objects) {
        const page = o.url ? pageOf(o.url) : null;
        if (!page) continue;
        const at = Date.parse(o.publishedAt ?? '');
        pages.push([page.url.toLowerCase(), { namespace, session: o.session ?? null, publishedAtMs: Number.isFinite(at) ? at : 0, label: o.label ?? null }]);
      }
      this.replaceNamespace(namespace, pages);
      answered.add(namespace);
      anyListed = true;
    }
    if (anyListed) this.listedAt = this.now();
    return answered;
  }

  private replaceNamespace(namespace: string, pages: Array<[string, ListedPage]>): void {
    for (const [url, page] of this.listing) if (page.namespace === namespace) this.listing.delete(url);
    for (const [url, page] of pages) this.listing.set(url, page);
  }

  private async run(follow: Follow, ownerId: string): Promise<void> {
    let backoff = 1000;
    while (!follow.stopped) {
      const login = await this.readLogin();
      if (follow.stopped) return;
      let retryMs = RETRY_MAX_MS;
      if (login) {
        retryMs = backoff;
        const abort = new AbortController();
        follow.abort = abort;
        const lifetime = setTimeout(() => abort.abort(), STREAM_MAX_MS);
        const connect = setTimeout(() => abort.abort(), CONNECT_TIMEOUT_MS);
        let reading = false;
        try {
          const query = new URLSearchParams({ share: follow.share, after: String(follow.state.cursor) });
          const res = await this.fetch(`${follow.origin}/__collab/events?${query}`, {
            headers: { authorization: `Bearer ${login.token}`, accept: 'text/event-stream', ...this.sessionHeaders(follow) },
            signal: abort.signal,
          });
          clearTimeout(connect);
          if (res.ok) {
            reading = true;
            const openedAt = Date.now();
            for await (const frame of sseFrames(res)) {
              await this.onFrame(follow, frame, ownerId);
              backoff = 1000;
              retryMs = 1000;
            }
            if (Date.now() - openedAt >= HEALTHY_STREAM_MS) backoff = 1000;
            retryMs = backoff;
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
          if (!abort.signal.aborted || !reading) {
            this.log('WARN', `page-comments: ${follow.url} stream failed: ${(err as Error).message}`, { event: 'page_comments.stream_failed', upstream: SHARE_HOST });
            backoff = Math.min(backoff * 2, RETRY_MAX_MS);
            retryMs = backoff;
          }
        } finally {
          clearTimeout(lifetime);
          clearTimeout(connect);
          abort.abort();
        }
      }
      if (follow.stopped) return;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, retryMs);
        follow.wake = () => { clearTimeout(timer); resolve(); };
      });
    }
  }

  private async onFrame(follow: Follow, frame: SSEFrame, ownerId: string): Promise<void> {
    if (follow.stopped) return;
    const frameCursor = frame.id && /^\d+$/.test(frame.id) ? Number(frame.id) : undefined;
    let thread: CollabThread | undefined;
    if (frame.event === 'thread') {
      try {
        thread = (JSON.parse(frame.data) as { thread?: CollabThread }).thread;
      } catch {
        thread = undefined;
      }
    }
    const cursor = Math.max(follow.state.cursor, frameCursor ?? thread?.cursor ?? 0);
    if (frame.event === 'purged') this.pending = this.pending.filter((p) => p.follow !== follow);
    if (thread && Array.isArray(thread.comments)) await this.track(follow, thread, cursor, ownerId);
    if (cursor === follow.state.cursor) return;
    follow.state.cursor = cursor;
    await this.writeState(follow);
  }

  private async track(follow: Follow, thread: CollabThread, cursor: number, ownerId: string): Promise<void> {
    this.trackHanded(follow, thread, cursor, ownerId);
    let fresh = commentsForAgent(thread, ownerId, follow.state.sinceMs, follow.sessionId)
      .filter((c) => !follow.state.delivered.includes(c.id));
    const queued = this.pending.find((p) => p.follow === follow && p.thread.id === thread.id && !p.handed);
    if (!fresh.length) {
      if (queued) this.pending = this.pending.filter((p) => p !== queued);
      return;
    }
    let added = fresh.filter((c) => !queued?.comments.some((q) => q.id === c.id));
    if (queued) {
      queued.thread = thread;
      queued.comments = fresh;
    }
    if (!added.length) return;
    const ceded: CollabComment[] = [];
    for (const c of added) if (mentionsSession(c, follow.sessionId) && !(await this.claim(follow, thread, c))) ceded.push(c);
    if (ceded.length) {
      await this.markDelivered(follow, ceded.map((c) => c.id));
      fresh = fresh.filter((c) => !ceded.includes(c));
      added = added.filter((c) => !ceded.includes(c));
      if (queued) queued.comments = fresh;
      if (!fresh.length && queued) this.pending = this.pending.filter((p) => p !== queued);
      if (!added.length) return;
    }
    const heard = await this.heardByWait(follow, added);
    if (heard.length) {
      await this.markDelivered(follow, heard.map((c) => c.id));
      const left = fresh.filter((c) => !heard.includes(c));
      if (queued) {
        if (left.length) queued.comments = left;
        else this.pending = this.pending.filter((p) => p !== queued);
      }
      this.log('INFO', `page-comments: session ${follow.sessionId.slice(0, 8)} is waiting on ${follow.url} itself; not typing ${heard.length} comment(s)`, { event: 'page_comments.self_wait', url: follow.url });
      if (!left.length || heard.length === added.length) return;
      if (!queued) this.pending.push({ follow, thread, comments: left, cursor, attempts: 0, retryAt: 0 });
      return;
    }
    if (!queued) this.pending.push({ follow, thread, comments: fresh, cursor, attempts: 0, retryAt: 0 });
    this.log('INFO', `page-comments: queued ${added.length} comment(s) on ${follow.url} for session ${follow.sessionId.slice(0, 8)}`, { event: 'page_comments.queued', url: follow.url, thread: thread.id });
  }

  private trackHanded(follow: Follow, thread: CollabThread, cursor: number, ownerId: string): void {
    const handed = handedToRush(thread, ownerId, follow.state.sinceMs, follow.sessionId)
      .filter((h) => !follow.state.delivered.includes(handedKey(h)));
    const queued = this.pending.find((p) => p.follow === follow && p.thread.id === thread.id && p.handed);
    if (queued) {
      if (handed.length) Object.assign(queued, { thread, handed });
      else this.pending = this.pending.filter((p) => p !== queued);
      return;
    }
    if (!handed.length) return;
    this.pending.push({ follow, thread, comments: [], handed, cursor, attempts: 0, retryAt: 0 });
    this.log('INFO', `page-comments: Rush answered ${handed.length} mention(s) on ${follow.url}; queued a notice for session ${follow.sessionId.slice(0, 8)}`, { event: 'page_comments.handed_queued', url: follow.url, thread: thread.id, run: handed[0]!.run });
  }

  private sessionHeaders(follow: Follow): Record<string, string> {
    return { 'x-share-session': follow.sessionId, ...(follow.harness ? { 'x-share-agent': follow.harness } : {}) };
  }

  private async claim(follow: Follow, thread: CollabThread, mention: CollabComment): Promise<boolean> {
    const at = thread.comments.findIndex((c) => c.id === mention.id);
    if (thread.comments.slice(at + 1).some(isClaim)) return true;
    const ceded = (why: string, fields: Record<string, unknown> = {}) => {
      this.log('INFO', `page-comments: left a mention on ${follow.url} to Rush: ${why}`, { event: 'page_comments.claim_ceded', url: follow.url, thread: thread.id, reason: why, ...fields });
      return false;
    };
    if (this.now() - Date.parse(mention.created_at) > CLAIM_WINDOW_MS) return ceded('late');
    const login = await this.readLogin();
    if (!login || !follow.harness) return ceded(login ? 'no_agent' : 'no_login');
    const host = os.hostname().split('.')[0];
    let res: Response;
    try {
      res = await this.fetch(`${follow.origin}/__collab/threads/${encodeURIComponent(thread.id)}/replies?${new URLSearchParams({ share: follow.share })}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${login.token}`, accept: 'application/json', 'content-type': 'application/json',
          'x-collab-actor-kind': 'agent', 'x-collab-agent': follow.harness, 'idempotency-key': `claim:${mention.id}`,
        },
        body: JSON.stringify({ body: `${CLAIM_TEXT}${host}. It answers here when it is next free.` }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (err) {
      this.log('WARN', `page-comments: claim on ${follow.url} got no answer: ${(err as Error).message}`, { event: 'page_comments.claim_unknown', upstream: SHARE_HOST });
      return true;
    }
    await res.body?.cancel().catch(() => undefined);
    if (res.status >= 500) {
      this.log('WARN', `page-comments: claim on ${follow.url} answered ${res.status}`, { event: 'page_comments.claim_unknown', upstream: SHARE_HOST, status: res.status });
      return true;
    }
    if (!res.ok) {
      this.log('WARN', `page-comments: could not claim a mention on ${follow.url}: ${res.status}`, { event: 'page_comments.claim_failed', upstream: SHARE_HOST, status: res.status });
      return ceded('refused', { status: res.status });
    }
    this.log('INFO', `page-comments: claimed a mention on ${follow.url} for session ${follow.sessionId.slice(0, 8)}`, { event: 'page_comments.claimed', url: follow.url, thread: thread.id });
    return true;
  }

  private async heardByWait(follow: Follow, comments: CollabComment[]): Promise<CollabComment[]> {
    const session = this.sessions.get(follow.sessionId);
    if (!session) return [];
    const onlyPage = [...this.follows.values()].filter((f) => f.sessionId === follow.sessionId).length === 1;
    const pids = waitsOnPage(await this.readProcesses(), session.pid, follow.share, onlyPage);
    if (!pids.length) return [];
    const starts = (await Promise.all(pids.map((pid) => this.processStart(pid)))).filter((at): at is number => at !== null);
    if (!starts.length) return [];
    const since = Math.min(...starts);
    return comments.filter((c) => Date.parse(c.created_at) >= since);
  }

  private async deliver(ctx: DaemonContext): Promise<void> {
    const nowMs = this.now();
    const busy = new Set<string>();
    for (const item of [...this.pending]) {
      const { follow } = item;
      const session = this.sessions.get(follow.sessionId);
      if (!session || !atPrompt(session) || busy.has(follow.sessionId) || item.retryAt > nowMs) continue;
      busy.add(follow.sessionId);
      const live = await this.readLive(follow.sessionId);
      if (!live || !atPrompt(live) || !this.pending.includes(item)) continue;
      const typed = [...item.comments];
      const handed = item.handed ? [...item.handed] : undefined;
      let result: SendResult;
      try {
        result = await this.send(handed ? handedPrompt(follow, item.thread, handed) : commentPrompt(follow, item.thread, typed), follow.sessionId);
      } catch (err) {
        result = { ok: false, channel: 'session', id: follow.sessionId, error: (err as Error).message, writes: 0 };
      }
      if ((result.ok || (result.writes ?? 0) > 0) && handed) {
        const left = item.handed!.filter((h) => !handed.some((d) => d.mention.id === h.mention.id));
        if (left.length) Object.assign(item, { handed: left, attempts: 0, retryAt: 0 });
        else this.pending = this.pending.filter((p) => p !== item);
        await this.markDelivered(follow, handed.map(handedKey));
        ctx.log(result.ok ? 'INFO' : 'WARN', `page-comments: told session ${follow.sessionId.slice(0, 8)} that Rush is answering ${handed.length} mention(s) on ${follow.url}${result.ok ? '' : `, unconfirmed: ${result.error ?? 'unknown error'}`}`, { event: result.ok ? 'page_comments.handed_delivered' : 'page_comments.unconfirmed', url: follow.url, thread: item.thread.id, run: handed[0]!.run });
        continue;
      }
      if (result.ok || (result.writes ?? 0) > 0) {
        const left = item.comments.filter((c) => !typed.includes(c) && !typed.some((t) => t.id === c.id));
        if (left.length) {
          item.comments = left;
          item.attempts = 0;
          item.retryAt = 0;
        } else {
          this.pending = this.pending.filter((p) => p !== item);
        }
        await this.markDelivered(follow, typed.map((c) => c.id));
        if (result.ok) ctx.log('INFO', `page-comments: delivered a comment on ${follow.url} to session ${follow.sessionId.slice(0, 8)} (${result.backend ?? 'session'})`, { event: 'page_comments.delivered', url: follow.url, thread: item.thread.id, backend: result.backend });
        else ctx.log('WARN', `page-comments: typed a comment on ${follow.url} into session ${follow.sessionId.slice(0, 8)} but could not confirm it: ${result.error ?? 'unknown error'}; not typing it again`, { event: 'page_comments.unconfirmed', url: follow.url });
        continue;
      }
      item.attempts += 1;
      item.retryAt = nowMs + Math.min(SEND_RETRY_MS * 2 ** item.attempts, RETRY_MAX_MS);
      ctx.log('WARN', `page-comments: could not type into session ${follow.sessionId.slice(0, 8)}: ${result.error ?? 'unknown error'}; retrying`, { event: 'page_comments.send_failed', url: follow.url, attempts: item.attempts });
    }
  }

  private async markDelivered(follow: Follow, ids: string[]): Promise<void> {
    follow.state.delivered = [...follow.state.delivered, ...ids].slice(-DELIVERED_KEEP);
    await this.writeState(follow);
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
