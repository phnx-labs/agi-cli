import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import * as readline from 'node:readline';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { linearIssueUrl } from '@phnx-labs/sessions-cli/reader';
import { detectAuthFailure } from '../exec.js';
import { cachedTicketPriority, writeTicketPriority } from '../feed/ticket-priority.js';
import { listProjectDefsCached, projectNameForCwd, resolveDefinedProjectPath, type ProjectDef } from '../projects.js';
import {
  LeadTurnParser, shouldRotate, summarize,
  type LeadEngine, type LeadEvent, type LeadRef, type LeadTiming, type TurnResult,
} from './events.js';
import { extractRefs, enrichTickets } from './refs.js';
import { ConfirmError, isEditable, mintConfirm, readConfirm, sweepExpiredConfirms, type HeldAction } from './confirm.js';
import { runConfirm, settleDeadReviews } from './act.js';
import {
  AUTO_DELAY_MS, AUTO_SHOWN, alreadyHandled, handBackAutoAction, handBackStale, ownerOnlyReason, readAutoActions, readLeadMode, recordAutoAction, settleAutoAction,
  type AutoAction, type LeadMode,
} from './auto.js';
import { markLeadDraft, writeLeadDraft } from './drafts.js';
import {
  FeedRoster, filterProject, formatAttention, formatRosterRow, rankAsks, rosterDelta, type LeadAttention, type RosterRow, type RosterSnapshot,
} from './roster.js';
import { BannedPhraseFilter, stripBanned } from './speak.js';
import {
  LEAD_RULES_ID, agentsMdDigest, briefSummary, buildBrief, composeTurnMessage, fetchOpenTickets, fetchRecentPrs, fleetLine,
  linearTeamKey, projectRepo,
  type BriefInputs, type BriefPr, type BriefTicket,
} from './brief.js';
import {
  DRAFT_TURN_PREFIX, appendHistory, bannedPhrases, clearSessionState, isRuleChange, keepOwnerRules, normalizeNote, readMemory, readSessionState, writeMemory, writeSessionState,
  type LeadHistoryTool, type LeadSessionState,
} from './store.js';
import { ensureLeadDir, leadRoot, type LeadPaths } from './paths.js';
import { appendNote, assertHeldArgv, assertTicketId, editorContextLines, type EditorContext } from './shapes.js';
import {
  LEAD_ALLOWED_TOOLS, agentsCliLaunch, leadChildEnv, leadRunArgs, writeAgentsShim, writeLeadSettings,
  type Launch, type LeadSessionStart,
} from './harness.js';

export const LEAD_IDLE_EXIT_MS = 4 * 60 * 60 * 1000;
export const ROSTER_WAIT_MS = 4_000;
export const CONFIRM_SWEEP_MS = 5 * 60 * 1000;
export const REVIEW_SWEEP_MS = 60 * 1000;
const CHILD_STOP_GRACE_MS = 5_000;
const FEED_BACKOFF_MIN_MS = 2_000;
const FEED_BACKOFF_MAX_MS = 60_000;
const DRAFT_BATCH_MS = 20_000;
const STDERR_TAIL_CHARS = 4_000;
const HOST_GONE = 'The Lead host stopped before it ran; confirm it by hand.';
const RESUME_MISSING_RE = /No session matching|No conversation found|Native resume is unavailable|Cannot recover session/i;
const KEYCHAIN_REFUSAL_RE = /cannot open the login keychain/i;

export const MEMORY_PROMPT =
  'Your context is about to be rotated. Write the memory your successor Lead needs, as a short Markdown list (at most 25 lines): ' +
  'standing owner preferences, what was dispatched to whom (ticket ids, session titles), open threads and pending confirms. ' +
  'Facts only, no greeting. Reply with the list and nothing else.';

export type LeadHostState = 'warm' | 'cold' | 'stopped';

export interface LeadStatus {
  project: string;
  state: LeadHostState;
  session: string | null;
  engine: LeadEngine | null;
  model: string;
  account?: string;
  host: string;
  brief: string[];
  memory: string[];
  tools: string[];
  pid: number | null;
  version: string | null;
  busy: boolean;
  queued: number;
  turns: number;
  contextPct: number | null;
  lastTurnAt: string | null;
  mode: LeadMode;
  auto: AutoAction[];
}

export type LeadRequest =
  | { op: 'ask'; text: string; voice?: number; context?: EditorContext }
  | { op: 'status' }
  | { op: 'stop' }
  | { op: 'roster'; project?: string }
  | { op: 'resolve'; session: string }
  | { op: 'hold-stop'; session: string }
  | { op: 'hold'; held: Omit<HeldAction, 'project'> }
  | { op: 'attention' }
  | { op: 'attention-item'; key: string }
  | { op: 'open'; session?: string; pr?: number; ticket?: string }
  | { op: 'remember'; note: string };

export interface LeadHostRecord {
  pid: number;
  project: string;
  version: string;
  model: string;
  account?: string;
  startedAtMs: number;
}

export interface LeadHostOptions {
  project: string;
  def: ProjectDef;
  paths: LeadPaths;
  model: string;
  account?: string;
  version: string;
  harness: (args: string[]) => Launch;
  feed: Launch | null;
  childEnv?: NodeJS.ProcessEnv;
  fetchTickets?: (def: ProjectDef) => Promise<BriefTicket[]>;
  fetchPrs?: (def: ProjectDef) => Promise<BriefPr[]>;
  teamKey?: string;
  idleExitMs?: number;
  launch?: (args: string[]) => Launch;
  autoDelayMs?: number;
  log?: (line: string) => void;
}

interface ActiveTurn {
  emit: (e: LeadEvent) => void;
  onItem: (msg: Record<string, unknown>) => void;
  onExit: (code: number | null, signal: NodeJS.Signals | null) => void;
}

class ChildGone extends Error {
  constructor(readonly sawInit: boolean, readonly stderr: string, message: string) { super(message); }
}

function secs(ms: number): number {
  return Math.round(ms / 10) / 100;
}

function newTurnId(): string {
  return `t_${randomBytes(6).toString('hex')}`;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function isLeadRow(row: { title: string; cwd?: string }): boolean {
  if (row.title.startsWith('lead-')) return true;
  if (!row.cwd) return false;
  const rel = path.relative(leadRoot(), path.resolve(row.cwd));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function readHostRecord(paths: LeadPaths): LeadHostRecord | null {
  try {
    return JSON.parse(fs.readFileSync(paths.host, 'utf-8')) as LeadHostRecord;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

export function acquireHostLock(paths: LeadPaths): void {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(paths.lock, String(process.pid), { flag: 'wx', mode: 0o600 });
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      const holder = Number.parseInt(fs.readFileSync(paths.lock, 'utf-8'), 10);
      if (Number.isInteger(holder) && holder !== process.pid && pidAlive(holder)) {
        throw new Error(`Another Lead host (pid ${holder}) holds ${paths.lock}.`);
      }
      fs.rmSync(paths.lock, { force: true });
    }
  }
  throw new Error(`Could not take ${paths.lock}.`);
}

export function statusFromFiles(project: string, paths: LeadPaths, model: string, account?: string): LeadStatus {
  const state = readSessionState(paths);
  return {
    project,
    state: 'stopped',
    session: state?.sessionId ?? null,
    engine: state?.lastEngine ?? null,
    model: state?.model ?? model,
    ...(account ? { account } : {}),
    host: os.hostname(),
    brief: state?.brief ?? [],
    memory: readMemory(paths).split('\n').filter((l) => l.trim().length > 0),
    tools: [...LEAD_ALLOWED_TOOLS],
    pid: null,
    version: null,
    busy: false,
    queued: 0,
    turns: state?.turns ?? 0,
    contextPct: state?.contextTokens && state.contextWindow
      ? Math.round((state.contextTokens / state.contextWindow) * 1000) / 10
      : null,
    lastTurnAt: state?.lastTurnAtMs ? new Date(state.lastTurnAtMs).toISOString() : null,
    mode: readLeadMode(paths),
    auto: readAutoActions(paths).slice(0, AUTO_SHOWN),
  };
}

export class LeadHost {
  private server: net.Server | null = null;
  private child: ChildProcess | null = null;
  private childSessionId: string | null = null;
  private childStderr = '';
  private active: ActiveTurn | null = null;
  private queue: Promise<void> = Promise.resolve();
  private queued = 0;
  private ownerWaiting = 0;
  private running: 'owner' | 'asks' | null = null;
  private draftCancelled = false;
  private draftInterruptRepeated = false;
  private busy = false;
  private stopping = false;
  private readonly roster = new FeedRoster();
  private feedChild: ChildProcess | null = null;
  private feedBackoffMs = FEED_BACKOFF_MIN_MS;
  private timers: NodeJS.Timeout[] = [];
  private idleTimer: NodeJS.Timeout | null = null;
  private readonly ticketCache = new Map<string, BriefTicket>();
  private readonly knownPrs = new Set<number>();
  private readonly ticketPrefixes = new Set<string>();
  private rotatedFrom: string | undefined;
  private resolveClosed!: () => void;
  private readonly draftedAsks = new Set<string>();
  private draftBatch: LeadAttention[] = [];
  private draftTimer: NodeJS.Timeout | null = null;
  private readonly autoTimers = new Map<string, NodeJS.Timeout>();
  readonly closed = new Promise<void>((resolve) => { this.resolveClosed = resolve; });

  constructor(private readonly opts: LeadHostOptions) {
    const key = opts.teamKey ?? linearTeamKey(os.homedir());
    if (key) this.ticketPrefixes.add(key);
  }

  private log(line: string): void {
    this.opts.log?.(`${new Date().toISOString()} ${line}`);
  }

  async start(): Promise<void> {
    const paths = ensureLeadDir(this.opts.project);
    acquireHostLock(paths);
    try {
      await this.claimSocket();
      this.server = net.createServer((socket) => this.onConnection(socket));
      await new Promise<void>((resolve, reject) => {
        this.server!.once('error', reject);
        this.server!.listen(paths.endpoint, () => resolve());
      });
    } catch (err) {
      fs.rmSync(paths.lock, { force: true });
      throw err;
    }
    if (process.platform !== 'win32') fs.chmodSync(paths.socket, 0o600);
    writeLeadSettings(paths);
    writeAgentsShim(paths);
    const record: LeadHostRecord = {
      pid: process.pid, project: this.opts.project, version: this.opts.version, model: this.opts.model,
      ...(this.opts.account ? { account: this.opts.account } : {}), startedAtMs: Date.now(),
    };
    fs.writeFileSync(paths.host, JSON.stringify(record));
    const overdue = handBackStale(this.opts.paths, HOST_GONE).length + settleDeadReviews(this.opts.paths);
    if (overdue > 0) this.log(`${overdue} auto actions a previous host left pending; left for the owner`);
    this.startFeed();
    this.armIdle();
    const sweep = setInterval(() => {
      const removed = sweepExpiredConfirms();
      if (removed > 0) this.log(`swept ${removed} expired confirm tokens`);
    }, CONFIRM_SWEEP_MS);
    sweep.unref();
    this.timers.push(sweep);
    const reviews = setInterval(() => {
      const dead = settleDeadReviews(this.opts.paths);
      if (dead > 0) this.log(`${dead} reviews whose runner died settled failed`);
    }, REVIEW_SWEEP_MS);
    reviews.unref();
    this.timers.push(reviews);
    void this.refreshRefData();
    this.log(`host listening for ${this.opts.project} (pid ${process.pid}, version ${this.opts.version}, model ${this.opts.model}, account ${this.opts.account ?? 'rotation'})`);
  }

  private async claimSocket(): Promise<void> {
    const live = await new Promise<boolean>((resolve) => {
      const probe = net.connect(this.opts.paths.endpoint);
      probe.once('connect', () => { probe.destroy(); resolve(true); });
      probe.once('error', () => resolve(false));
    });
    if (live) throw new Error(`A Lead host for '${this.opts.project}' is already listening on ${this.opts.paths.socket}.`);
    if (process.platform !== 'win32') fs.rmSync(this.opts.paths.socket, { force: true });
  }

  private armIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.busy || this.queued > 0) { this.armIdle(); return; }
      this.log('idle limit reached; shutting down');
      void this.shutdown();
    }, this.opts.idleExitMs ?? LEAD_IDLE_EXIT_MS);
  }

  private startFeed(): void {
    if (!this.opts.feed || this.stopping) return;
    const feed = spawn(this.opts.feed.command, this.opts.feed.args, { stdio: ['ignore', 'pipe', 'pipe'] });
    this.feedChild = feed;
    readline.createInterface({ input: feed.stdout! }).on('line', (line) => {
      if (!line.trim()) return;
      let envelope: Record<string, unknown>;
      try {
        envelope = JSON.parse(line) as Record<string, unknown>;
      } catch {
        this.log(`feed: unparseable line dropped (${line.slice(0, 80)})`);
        return;
      }
      this.feedBackoffMs = FEED_BACKOFF_MIN_MS;
      this.roster.apply(envelope);
      this.noteNewAsks();
    });
    feed.stderr!.on('data', (d: Buffer) => this.log(`feed stderr: ${d.toString().trim().slice(0, 300)}`));
    feed.on('exit', (code, signal) => {
      this.feedChild = null;
      if (this.stopping) return;
      this.log(`feed watch exited (${code ?? signal}); restarting in ${this.feedBackoffMs}ms`);
      const t = setTimeout(() => this.startFeed(), this.feedBackoffMs);
      t.unref();
      this.timers.push(t);
      this.feedBackoffMs = Math.min(this.feedBackoffMs * 2, FEED_BACKOFF_MAX_MS);
    });
  }

  private isSelf(row: RosterRow): boolean {
    return row.id === this.childSessionId || isLeadRow(row);
  }

  private withPriority(row: RosterRow): RosterRow {
    const priority = cachedTicketPriority(row.ticket, Date.now());
    return priority === undefined ? row : { ...row, priority };
  }

  private rows(): RosterSnapshot {
    return Object.fromEntries(Object.entries(this.roster.snapshot()).map(([id, r]) => [id, this.withPriority(r)]));
  }

  private liveRows(): RosterRow[] {
    return Object.values(this.rows()).filter((r) => !this.isSelf(r));
  }

  private projectRoster(project = this.opts.project): RosterSnapshot {
    const defs = listProjectDefsCached();
    const others: RosterSnapshot = Object.fromEntries(this.liveRows().map((r) => [r.id, r]));
    return filterProject(others, project, (cwd) => projectNameForCwd(cwd, defs));
  }

  private fleetSummary(): string {
    const all = Object.values(this.roster.snapshot());
    const others = all.filter((r) => !this.isSelf(r));
    return fleetLine(others, all.length - others.length);
  }

  private findRow(ref: string, rows: RosterRow[]): RosterRow | undefined {
    const exact = rows.find((r) => r.id === ref);
    if (exact) return exact;
    const prefixed = rows.filter((r) => r.id.startsWith(ref));
    return prefixed.length === 1 ? prefixed[0] : undefined;
  }

  private onConnection(socket: net.Socket): void {
    socket.on('error', () => {});
    const rl = readline.createInterface({ input: socket });
    rl.once('line', (line) => {
      rl.close();
      let req: LeadRequest;
      try {
        req = JSON.parse(line) as LeadRequest;
      } catch {
        socket.end(`${JSON.stringify({ type: 'error', message: 'unparseable request' })}\n`);
        return;
      }
      const emit = (event: unknown) => { if (!socket.destroyed) socket.write(`${JSON.stringify(event)}\n`); };
      const reply = (event: unknown) => { emit(event); socket.end(); };
      if (req.op === 'ask') {
        this.armIdle();
        void this.enqueue(req.text, req.voice, emit, req.context).finally(() => socket.end());
        return;
      }
      try {
        if (req.op === 'status') reply(this.status());
        else if (req.op === 'stop') {
          void this.queue.then(async () => {
            reply({ type: 'stopped', project: this.opts.project });
            await this.shutdown();
          });
        } else if (req.op === 'roster') reply(this.rosterReply(req.project ?? this.opts.project));
        else if (req.op === 'resolve') reply(this.resolveReply(req.session));
        else if (req.op === 'hold-stop') reply(this.holdStop(req.session));
        else if (req.op === 'hold') reply(this.hold({ ...req.held, project: this.opts.project }));
        else if (req.op === 'attention') reply(this.attentionReply());
        else if (req.op === 'attention-item') {
          void this.attentionItem(req.key).then(reply, (err: unknown) => reply({ type: 'error', message: err instanceof Error ? err.message : String(err) }));
        }
        else if (req.op === 'open') reply(this.open(req));
        else if (req.op === 'remember') reply(this.remember(req.note));
        else reply({ type: 'error', message: `unknown op ${(req as { op?: string }).op}` });
      } catch (err) {
        reply({ type: 'error', message: err instanceof Error ? err.message : String(err) });
      }
    });
  }

  private rosterReply(project: string): { type: 'roster'; text: string } {
    if (!this.roster.ready) throw new Error('The live feed is not connected yet; try again in a few seconds.');
    const rows = Object.values(this.projectRoster(project));
    const lines = rows.length ? rows.map((r) => formatRosterRow(r, Date.now())) : [`No live sessions for ${project}.`];
    return { type: 'roster', text: [`Live sessions for ${project} (${rows.length}):`, ...lines, this.fleetSummary()].join('\n') };
  }

  private open(req: { session?: string; pr?: number; ticket?: string }): { type: 'opened'; label: string } {
    if (!this.active || this.running !== 'owner') throw new Error('Nothing opened: the owner is not reading a turn right now.');
    let ref: LeadRef;
    if (req.session) {
      const row = this.findRow(req.session, Object.values(this.projectRoster()));
      if (!row) throw new Error(`No live session '${req.session}' in ${this.opts.project}; check the roster tool.`);
      ref = { kind: 'session', id: row.id, title: row.title, ...(row.host ? { host: row.host } : {}) };
    } else if (req.pr !== undefined) {
      if (!Number.isInteger(req.pr) || req.pr <= 0) throw new Error(`Not a PR number: ${req.pr}`);
      const repo = projectRepo(this.opts.def);
      if (!repo) throw new Error(`${this.opts.project} has no GitHub repository to open a PR in.`);
      ref = { kind: 'pr', repo, number: req.pr, url: `https://github.com/${repo}/pull/${req.pr}` };
    } else if (req.ticket) {
      assertTicketId(req.ticket);
      ref = { kind: 'ticket', id: req.ticket, url: linearIssueUrl(req.ticket) };
    } else throw new Error('Name one --session, --pr or --ticket to open.');
    this.active.emit({ type: 'open', ref });
    const label = ref.kind === 'session' ? `“${ref.title}”` : ref.kind === 'pr' ? `${ref.repo}#${ref.number}` : ref.id;
    return { type: 'opened', label };
  }

  private remember(raw: string): { type: 'remembered'; text: string } {
    const note = normalizeNote(raw);
    if (isRuleChange(note) && (!this.active || this.running !== 'owner')) {
      throw new Error('Nothing saved: only the owner sets or withdraws a rule, and this turn was not started by the owner.');
    }
    const before = readMemory(this.opts.paths);
    const after = appendNote(before, note);
    if (after === before) return { type: 'remembered', text: 'Already noted.' };
    writeMemory(this.opts.paths, after);
    this.log(`memory.md: ${isRuleChange(note) ? 'owner rule saved' : 'note saved'}`);
    return { type: 'remembered', text: 'Noted.' };
  }

  private resolveReply(session: string): { type: 'session'; id: string; title: string; host: string } {
    const row = this.findRow(session, Object.values(this.projectRoster()));
    if (!row) throw new Error(`No live session '${session}' in ${this.opts.project}; check the roster tool.`);
    return { type: 'session', id: row.id, title: row.title, host: row.host };
  }

  private holdStop(session: string): { type: 'held'; token: string; label: string } {
    const row = this.findRow(session, this.liveRows());
    const sessionId = row?.id ?? session;
    return this.hold({
      project: this.opts.project,
      action: 'stop',
      argv: ['ps', 'stop', sessionId],
      sessionId,
      label: row ? `Stop “${row.title}”` : `Stop session ${session}`,
    });
  }

  private hold(held: HeldAction): { type: 'held'; token: string; label: string; runAtMs?: number; ownerOnly?: string } {
    assertHeldArgv(held);
    const ask = held.action === 'answer' ? this.openAsk(held.argv[2]) : undefined;
    if (held.action === 'answer' && !ask) {
      throw new Error(`The ask ${held.argv[2]} is no longer open; check the attention tool.`);
    }
    const autoKind = held.action === 'answer' || held.action === 'review' ? held.action : undefined;
    const auto = autoKind !== undefined && readLeadMode(this.opts.paths) === 'auto';
    const key = held.action === 'answer' ? held.argv[2] : held.key;
    const ownerOnly = auto
      ? alreadyHandled(this.opts.paths, key, held.label, autoKind!) ? 'auto mode already ran, or the owner undid, one for this ask; only the owner\'s Confirm sends it now' : this.autoRefusal(held)
      : undefined;
    const record = mintConfirm(held);
    const runAtMs = auto && !ownerOnly ? Date.now() + (this.opts.autoDelayMs ?? AUTO_DELAY_MS) : undefined;
    if (runAtMs !== undefined) {
      recordAutoAction(this.opts.paths, {
        token: record.token, action: autoKind!, label: record.label, runAtMs,
        ...(record.detail !== undefined ? { detail: record.detail } : {}),
        ...(record.sessionId !== undefined ? { sessionId: record.sessionId } : {}),
        ...(key !== undefined ? { key } : {}),
      });
      const timer = setTimeout(() => void this.runAuto(record.token), runAtMs - Date.now());
      this.autoTimers.set(record.token, timer);
    }
    if (held.action === 'answer') {
      const [, , key, flag, value] = held.argv;
      writeLeadDraft({
        key, label: held.detail ?? value, project: this.opts.project, at: new Date().toISOString(),
        ...(flag === '--choice' ? { choiceId: value } : { text: value }),
        ...(ownerOnly ? { hold: 'owner' as const } : {}),
      });
    }
    this.active?.emit({
      type: 'confirm',
      token: record.token,
      action: record.action,
      label: record.label,
      ...(record.detail !== undefined ? { detail: record.detail } : {}),
      ...(record.sessionId !== undefined ? { sessionId: record.sessionId } : {}),
      ...(isEditable(record) ? { editable: true } : {}),
      ...(runAtMs !== undefined ? { runAtMs } : {}),
    });
    this.log(runAtMs !== undefined
      ? `auto ${record.action} (${record.label}) as ${record.token}, runs at ${new Date(runAtMs).toISOString()}`
      : `held ${record.action} (${record.label}) as ${record.token}${ownerOnly ? `; auto mode leaves it to the owner (${ownerOnly})` : ''}`);
    return { type: 'held', token: record.token, label: record.label, ...(runAtMs !== undefined ? { runAtMs } : {}), ...(ownerOnly ? { ownerOnly } : {}) };
  }

  private autoRefusal(held: HeldAction): string | undefined {
    if (!this.roster.ready) return 'the live feed is not connected';
    const key = held.action === 'answer' ? held.argv[2] : held.key;
    const ask = key ? this.openAsk(key) : undefined;
    if (!ask) return 'the ask is no longer open';
    if (!this.projectRoster()[ask.sessionId]) return `the ask belongs to another project, not ${this.opts.project}`;
    if (ask.kind !== (held.action === 'review' ? 'review' : 'question')) return `the ask is a ${ask.kind}, not a plain question`;
    if (this.roster.openAttention().some((a) => a.sessionId === ask.sessionId && a.kind !== 'question' && a.kind !== 'review')) {
      return 'the session waits on an approval or plan prompt';
    }
    if (held.action === 'review') return undefined;
    const said = held.argv[3] === '--text' ? held.argv[4] : ask.choices.find((c) => c.id === held.argv[4])?.label ?? held.argv[4];
    const why = ownerOnlyReason(said, held.detail, ask.question, ask.context, ...ask.choices.flatMap((c) => [c.label, c.description]));
    return why && `it touches ${why}`;
  }

  private handBack(token: string, state: 'cancelled' | 'failed', why: string): void {
    const record = handBackAutoAction(this.opts.paths, token, state, why);
    if (record?.action === 'answer' && record.key) markLeadDraft(record.key, state === 'failed' ? 'failed' : 'owner');
    this.log(`auto ${token} left for the owner: ${why}`);
  }

  private async runAuto(token: string): Promise<void> {
    this.autoTimers.delete(token);
    if (readAutoActions(this.opts.paths).find((a) => a.token === token)?.state !== 'pending') {
      this.log(`auto ${token} left for the owner: it was settled before its time`);
      return;
    }
    if (readLeadMode(this.opts.paths) !== 'auto') {
      this.handBack(token, 'cancelled', 'Auto mode was turned off; it waits for the owner\'s Confirm.');
      return;
    }
    const held = readConfirm(token);
    const refused = held ? this.autoRefusal(held) : 'its confirm token is gone';
    if (refused) {
      this.handBack(token, 'cancelled', `Left for the owner when it was due: ${refused}.`);
      return;
    }
    try {
      const ok = await runConfirm(token, (e) => { if (e.type === 'error') this.log(`auto ${token}: ${e.message}`); }, this.opts.launch ?? agentsCliLaunch, { auto: true });
      this.log(`auto ${token} ${ok ? 'ran' : 'failed'}`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (err instanceof ConfirmError && err.reason === 'expired') {
        const record = readAutoActions(this.opts.paths).find((a) => a.token === token);
        settleAutoAction(this.opts.paths, token, 'failed', message);
        if (record?.action === 'answer' && record.key) markLeadDraft(record.key, 'failed');
      }
      this.log(`auto ${token} did not run: ${message}`);
    }
  }

  private noteNewAsks(): void {
    if (!this.roster.ready || this.stopping) return;
    const mine = this.projectRoster();
    for (const ask of this.roster.openAttention()) {
      if (this.draftedAsks.has(ask.key) || !mine[ask.sessionId]) continue;
      this.draftedAsks.add(ask.key);
      this.draftBatch.push(ask);
    }
    if (this.draftBatch.length === 0 || this.draftTimer) return;
    this.draftTimer = setTimeout(() => {
      this.draftTimer = null;
      const open = this.draftBatch.filter((a) => this.openAsk(a.key));
      this.draftBatch = [];
      if (open.length === 0) return;
      const rows = this.rows();
      const asks = rankAsks(open, (id) => rows[id]).map((a) => formatAttention(a, rows[a.sessionId]));
      void this.enqueue(draftTurnText(asks, readLeadMode(this.opts.paths)), undefined, (e) => {
        if (e.type !== 'error') return;
        this.log(`draft turn did not finish: ${e.message}`);
        if (this.ownerWaiting > 0 || this.draftCancelled) for (const a of open) this.draftedAsks.delete(a.key);
      }, undefined, 'asks');
    }, DRAFT_BATCH_MS);
    this.draftTimer.unref?.();
    this.timers.push(this.draftTimer);
  }

  private openAsk(key: string): LeadAttention | undefined {
    return this.roster.openAttention().find((a) => a.key === key);
  }

  private projectAskLines(): string[] {
    const mine = this.projectRoster();
    const asks = this.roster.openAttention();
    const own = rankAsks(asks.filter((a) => mine[a.sessionId]), (id) => mine[id]);
    const elsewhere = asks.length - own.length;
    const more = elsewhere ? [`${elsewhere} more in other projects; the attention tool lists them.`] : [];
    if (own.length === 0) return [`No open asks in ${this.opts.project}.`, ...more];
    return [`Open asks in ${this.opts.project} (${own.length}):`, ...own.map((a) => formatAttention(a, mine[a.sessionId])), ...more];
  }

  private attentionReply(): { type: 'attention'; text: string } {
    if (!this.roster.ready) throw new Error('The live feed is not connected yet; try again in a few seconds.');
    const asks = this.roster.openAttention();
    if (asks.length === 0) return { type: 'attention', text: 'No open asks across the fleet.' };
    const rows = this.rows();
    return { type: 'attention', text: [`Open asks across the fleet (${asks.length}):`, ...rankAsks(asks, (id) => rows[id]).map((a) => formatAttention(a, rows[a.sessionId]))].join('\n') };
  }

  private async attentionItem(key: string): Promise<{ type: 'attention-item'; ask: LeadAttention; title: string; ours: boolean; pr?: string }> {
    if (!(await this.roster.whenReady(this.opts.feed ? ROSTER_WAIT_MS : 0))) throw new Error('The live feed is not connected yet; try again in a few seconds.');
    const ask = this.openAsk(key);
    if (!ask) throw new Error(`No open ask '${key}' in the live feed; check the attention tool.`);
    const row = this.roster.snapshot()[ask.sessionId];
    const number = /^pr(\d+):/.exec(key.split('/')[2] ?? '')?.[1];
    const pr = ask.kind === 'review' && number && row?.prUrl?.endsWith(`/pull/${number}`) ? row.prUrl : undefined;
    const ours = Boolean(this.projectRoster()[ask.sessionId]);
    return { type: 'attention-item', ask, title: row?.title ?? ask.sessionId.slice(0, 8), ours, ...(pr ? { pr } : {}) };
  }

  status(): LeadStatus {
    const base = statusFromFiles(this.opts.project, this.opts.paths, this.opts.model, this.opts.account);
    return {
      ...base,
      state: this.child ? 'warm' : 'cold',
      session: this.childSessionId ?? base.session,
      model: this.opts.model,
      pid: process.pid,
      version: this.opts.version,
      busy: this.busy,
      queued: this.queued,
    };
  }

  private interruptChild(): void {
    this.log('interrupting the draft turn: the owner asked');
    this.draftCancelled = true;
    this.writeInterrupt();
  }

  private writeInterrupt(): void {
    this.child?.stdin?.write(`${JSON.stringify({ type: 'control_request', request_id: `int-${Date.now()}`, request: { subtype: 'interrupt' } })}\n`);
  }

  private schedule(job: () => Promise<void>): Promise<void> {
    const next = this.queue.then(job);
    this.queue = next.catch(() => {});
    return next;
  }

  enqueue(text: string, voice: number | undefined, emit: (e: LeadEvent) => void, context?: EditorContext, trigger?: 'asks'): Promise<void> {
    this.queued++;
    if (!trigger) {
      this.ownerWaiting++;
      if (this.running === 'asks') this.interruptChild();
    }
    return this.schedule(async () => {
      this.queued--;
      if (!trigger) this.ownerWaiting--;
      else if (this.ownerWaiting > 0) {
        emit({ type: 'error', message: 'skipped: the owner asked first' });
        return;
      }
      this.running = trigger ?? 'owner';
      this.draftCancelled = false;
      this.draftInterruptRepeated = false;
      this.busy = true;
      let rotate: LeadSessionState | null = null;
      try {
        rotate = await this.runTurn(text, voice, emit, context, trigger);
      } catch (err) {
        emit({ type: 'error', message: err instanceof Error ? err.message : String(err) });
      } finally {
        this.running = null;
        this.busy = false;
        this.armIdle();
        if (!trigger) this.noteNewAsks();
      }
      if (rotate) {
        const state = rotate;
        void this.schedule(async () => {
          this.busy = true;
          try {
            await this.rotate(state);
          } catch (err) {
            this.log(`rotation failed: ${err instanceof Error ? err.message : String(err)}`);
          } finally {
            this.busy = false;
          }
        });
      }
    });
  }

  private spawnChild(start: LeadSessionStart): void {
    const { paths, project } = this.opts;
    const launch = this.opts.harness(leadRunArgs(project, this.opts.model, start, paths, this.opts.account));
    this.log(`spawn ${start.mode} ${start.sessionId}`);
    const env = this.opts.childEnv ?? leadChildEnv(project, paths);
    const child = spawn(launch.command, launch.args, { cwd: paths.dir, stdio: ['pipe', 'pipe', 'pipe'], env });
    this.child = child;
    this.childSessionId = start.sessionId;
    this.childStderr = '';
    child.stdin!.on('error', (err) => this.log(`child stdin: ${err.message}`));
    readline.createInterface({ input: child.stdout! }).on('line', (line) => {
      if (!line.trim()) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        this.log(`child stdout (non-JSON): ${line.slice(0, 200)}`);
        return;
      }
      this.active?.onItem(msg);
    });
    child.stderr!.on('data', (d: Buffer) => {
      const text = d.toString();
      this.childStderr = (this.childStderr + text).slice(-STDERR_TAIL_CHARS);
      this.log(`child stderr: ${text.trim().slice(0, 500)}`);
    });
    child.on('exit', (code, signal) => {
      this.log(`child exited (${code ?? signal})`);
      if (this.child === child) {
        this.child = null;
        this.childSessionId = null;
      }
      this.active?.onExit(code, signal);
    });
  }

  private async refreshRefData(): Promise<{ tickets: BriefTicket[] | { error: string }; prs: BriefPr[] | { error: string } }> {
    const { def } = this.opts;
    const root = resolveDefinedProjectPath(def, undefined, false);
    const fetchTickets = this.opts.fetchTickets ?? ((d: ProjectDef) => fetchOpenTickets(d, root));
    const fetchPrs = this.opts.fetchPrs ?? ((d: ProjectDef) => fetchRecentPrs(projectRepo(d), root));
    const asError = (err: unknown) => ({ error: err instanceof Error ? err.message : String(err) });
    const [tickets, prs] = await Promise.all([fetchTickets(def).catch(asError), fetchPrs(def).catch(asError)]);
    if (Array.isArray(tickets)) {
      const now = Date.now();
      for (const t of tickets) {
        this.ticketCache.set(t.id, t);
        writeTicketPriority(t.id, t.priority ?? null, now);
        this.ticketPrefixes.add(t.id.split('-')[0]);
      }
    } else this.log(`tickets unavailable: ${tickets.error}`);
    if (Array.isArray(prs)) for (const p of prs) this.knownPrs.add(p.number);
    else this.log(`PRs unavailable: ${prs.error}`);
    return { tickets, prs };
  }

  private async gatherBrief(): Promise<BriefInputs> {
    const { def, project } = this.opts;
    const [{ tickets, prs }] = await Promise.all([
      this.refreshRefData(),
      this.roster.whenReady(this.opts.feed ? ROSTER_WAIT_MS : 0),
    ]);
    return {
      project, def,
      agentsDigest: agentsMdDigest(resolveDefinedProjectPath(def, undefined, false)),
      roster: this.projectRoster(),
      fleet: this.fleetSummary(),
      tickets, prs,
      memory: readMemory(this.opts.paths),
    };
  }

  private async exchange(message: string, emit: (e: LeadEvent) => void, turnId: string): Promise<{ result: TurnResult; parser: LeadTurnParser; initAtMs: number | null; tools: LeadHistoryTool[] }> {
    const child = this.child;
    if (!child) throw new Error('Lead process is not running');
    const parser = new LeadTurnParser();
    const tools = new Map<string, LeadHistoryTool>();
    let initAtMs: number | null = null;
    const result = await new Promise<TurnResult>((resolve, reject) => {
      this.active = {
        emit,
        onItem: (msg) => {
          if (this.draftCancelled && this.running === 'asks' && !this.draftInterruptRepeated && (msg.type === 'stream_event' || msg.type === 'assistant')) {
            this.draftInterruptRepeated = true;
            this.writeInterrupt();
          }
          for (const item of parser.feed(msg, Date.now())) {
            if (item.kind === 'init') initAtMs = Date.now();
            else if (item.kind === 'result') resolve(item.result);
            else {
              const ev = item.event;
              if (ev.type === 'tool') {
                if (ev.state === 'run') tools.set(ev.id, { label: ev.label, cmd: ev.cmd, state: 'run', secs: 0 });
                else {
                  const t = tools.get(ev.id);
                  if (t) { t.state = ev.state; t.secs = ev.secs; }
                }
              }
              emit(ev);
            }
          }
        },
        onExit: (code, signal) => reject(new ChildGone(initAtMs !== null, this.childStderr, `Lead process exited (${code ?? signal}) during turn ${turnId}`)),
      };
      child.stdin!.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: message } })}\n`);
    }).finally(() => { this.active = null; });
    return { result, parser, initAtMs, tools: [...tools.values()] };
  }

  private async runTurn(text: string, voice: number | undefined, ownerEmit: (e: LeadEvent) => void, context?: EditorContext, trigger?: 'asks'): Promise<LeadSessionState | null> {
    const banned = bannedPhrases(readMemory(this.opts.paths));
    const filter = new BannedPhraseFilter(banned, ownerEmit);
    try {
      return await this.filteredTurn(text, voice, filter.emit, banned, context, trigger);
    } finally {
      filter.flush();
    }
  }

  private async filteredTurn(text: string, voice: number | undefined, emit: (e: LeadEvent) => void, banned: string[], context?: EditorContext, trigger?: 'asks'): Promise<LeadSessionState | null> {
    const turnId = newTurnId();
    const startedAt = Date.now();
    let state = readSessionState(this.opts.paths);
    let engine = 'warm' as LeadEngine;
    let briefText: string | undefined;
    let bootStart: number | null = null;
    const coldStart = async (forceFresh: boolean) => {
      engine = 'cold';
      bootStart ??= Date.now();
      if (state && state.briefed && !forceFresh) {
        this.spawnChild({ mode: 'resume', sessionId: state.sessionId });
        emit({ type: 'turn', turn: turnId, project: this.opts.project, session: state.sessionId, engine });
        emit({ type: 'status', state: 'booting' });
        briefText = undefined;
        return;
      }
      const sessionId = randomUUID();
      this.spawnChild({ mode: 'fresh', sessionId });
      emit({ type: 'turn', turn: turnId, project: this.opts.project, session: sessionId, engine });
      emit({ type: 'status', state: 'booting' });
      const inputs = await this.gatherBrief();
      briefText = buildBrief(inputs);
      state = {
        sessionId,
        model: this.opts.model,
        ...(this.opts.account ? { account: this.opts.account } : {}),
        startedAtMs: Date.now(),
        turns: 0,
        briefed: false,
        brief: briefSummary(inputs),
        rules: LEAD_RULES_ID,
        rotatedFrom: this.rotatedFrom,
        roster: inputs.roster,
      };
      this.rotatedFrom = undefined;
    };

    if (state && (state.rules !== LEAD_RULES_ID || state.account !== this.opts.account)) {
      const why = state.rules !== LEAD_RULES_ID ? 'was briefed with older rules' : `ran on ${state.account ?? 'a rotated account'}, not ${this.opts.account ?? 'rotation'}`;
      this.log(`session ${state.sessionId} ${why}; starting a fresh session from the brief`);
      if (this.child) await this.stopChild();
      clearSessionState(this.opts.paths);
      state = null;
    }
    if (this.child && state && this.childSessionId === state.sessionId) {
      emit({ type: 'turn', turn: turnId, project: this.opts.project, session: state.sessionId, engine });
      emit({ type: 'status', state: 'thinking' });
    } else {
      if (this.child) await this.stopChild();
      await coldStart(false);
    }

    const feedLive = () => this.roster.ready || !this.opts.feed;
    let roster = briefText || !feedLive() ? state?.roster ?? {} : this.projectRoster();
    const delta = () => {
      if (briefText) return [];
      if (!feedLive()) return ['Live feed not connected yet; the roster tool will say when it is.'];
      const projectLines = rosterDelta(state?.roster ?? null, roster);
      return [...(projectLines.length ? projectLines : ['No changes to this project\'s sessions.']), this.fleetSummary()];
    };
    const editor = context ? editorContextLines(context) : [];
    const message = () => composeTurnMessage({ brief: briefText, delta: delta(), asks: feedLive() ? this.projectAskLines() : [], editor, text, voiceSecs: voice });
    const sent = Date.now();
    if (trigger === 'asks' && this.draftCancelled) {
      emit({ type: 'error', message: 'cancelled: the owner asked first' });
      return null;
    }
    const startOver = async (why: string) => {
      this.log(`session ${state?.sessionId} ${why}; starting a fresh session from the brief`);
      await this.stopChild();
      clearSessionState(this.opts.paths);
      state = null;
      await coldStart(true);
      roster = state!.roster ?? {};
      if (trigger === 'asks' && this.draftCancelled) {
        emit({ type: 'error', message: 'cancelled: the owner asked first' });
        return null;
      }
      return this.exchange(message(), emit, turnId);
    };
    let outcome: Awaited<ReturnType<LeadHost['exchange']>>;
    try {
      outcome = await this.exchange(message(), emit, turnId);
    } catch (err) {
      const surface = (gone: unknown) => gone instanceof ChildGone && gone.stderr.trim() ? new Error(`${gone.message}: ${gone.stderr.trim().split('\n').pop()}`) : gone;
      const resumeRefused = err instanceof ChildGone && !err.sawInit && engine === 'cold' && !briefText;
      const keychainShut = resumeRefused && KEYCHAIN_REFUSAL_RE.test(err.stderr);
      if (!resumeRefused || (!keychainShut && !RESUME_MISSING_RE.test(err.stderr))) throw surface(err);
      const previous = state;
      const fresh = await startOver(keychainShut ? 'cannot reach the login keychain' : 'is gone').catch((again: unknown) => {
        if (keychainShut && previous) writeSessionState(this.opts.paths, previous);
        throw surface(again);
      });
      if (!fresh) return null;
      outcome = fresh;
    }
    if (!briefText && outcome.result.isError && detectAuthFailure(outcome.result.text)) {
      const fresh = await startOver(`cannot sign in (${outcome.result.text.split('\n')[0].slice(0, 200)})`);
      if (!fresh) return null;
      outcome = fresh;
    }

    const { result, parser, initAtMs, tools } = outcome;
    const finished = Date.now();
    const toolSecs = parser.toolSeconds();
    const bootSecs = bootStart !== null ? secs((initAtMs ?? sent) - bootStart) : 0;
    const timing: LeadTiming = {
      boot: bootSecs,
      tools: toolSecs,
      model: Math.max(0, Math.round((secs(finished - startedAt) - bootSecs - toolSecs) * 100) / 100),
    };
    const next: LeadSessionState = {
      ...state!,
      briefed: true,
      turns: state!.turns + 1,
      lastTurnAtMs: finished,
      lastEngine: engine,
      roster: briefText ? state!.roster : roster,
      contextTokens: result.usage?.tokens ?? state!.contextTokens,
      contextWindow: result.usage?.window ?? state!.contextWindow,
    };
    writeSessionState(this.opts.paths, next);

    if (result.isError) {
      emit({ type: 'error', message: result.text || 'the Lead turn ended with an error' });
      return null;
    }
    const reply = stripBanned(result.text, banned);
    if (reply !== result.text) this.log(`removed banned phrases from turn ${turnId}${reply ? '' : '; nothing else was left'}`);
    const refs = enrichTickets(
      extractRefs(reply, {
        ticketPrefixes: this.ticketPrefixes,
        repo: projectRepo(this.opts.def),
        knownPrs: this.knownPrs,
        sessions: this.liveRows(),
      }),
      { cached: (id) => this.ticketCache.get(id), urlFor: (id) => linearIssueUrl(id) },
    );
    const summary = summarize(reply);
    emit({ type: 'done', turn: turnId, text: reply, summary, refs, timing });
    appendHistory(this.opts.paths, {
      turn: turnId,
      at: new Date(startedAt).toISOString(),
      ask: trigger ? '' : text,
      ...(trigger ? { trigger } : {}),
      ...(voice !== undefined ? { voice } : {}),
      text: reply,
      summary,
      refs,
      tools,
      session: next.sessionId,
      timing,
    });
    return shouldRotate(result.usage) ? next : null;
  }

  private async rotate(state: LeadSessionState): Promise<void> {
    this.log(`rotating ${state.sessionId} at ${state.contextTokens}/${state.contextWindow} tokens`);
    const { result } = await this.exchange(MEMORY_PROMPT, () => {}, 'rotation');
    if (result.isError || !result.text.trim()) {
      throw new Error(`context rotation could not write memory.md: ${result.text || 'empty reply'}`);
    }
    writeMemory(this.opts.paths, keepOwnerRules(readMemory(this.opts.paths), result.text.trim()));
    await this.stopChild();
    clearSessionState(this.opts.paths);
    this.rotatedFrom = state.sessionId;
    this.log(`rotated ${state.sessionId}; memory.md written, next turn starts fresh`);
  }

  private async stopChild(): Promise<void> {
    const child = this.child;
    if (!child) return;
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    child.stdin!.end();
    const timer = setTimeout(() => child.kill('SIGTERM'), CHILD_STOP_GRACE_MS);
    const hard = setTimeout(() => child.kill('SIGKILL'), CHILD_STOP_GRACE_MS * 2);
    await exited;
    clearTimeout(timer);
    clearTimeout(hard);
  }

  async shutdown(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    for (const t of this.timers) clearTimeout(t);
    this.feedChild?.kill('SIGTERM');
    for (const [token, timer] of this.autoTimers) {
      clearTimeout(timer);
      this.handBack(token, 'failed', HOST_GONE);
    }
    this.autoTimers.clear();
    await this.stopChild();
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
    fs.rmSync(this.opts.paths.host, { force: true });
    fs.rmSync(this.opts.paths.lock, { force: true });
    if (process.platform !== 'win32') fs.rmSync(this.opts.paths.socket, { force: true });
    this.log('host stopped');
    this.resolveClosed();
  }
}

export function draftTurnText(asks: string[], mode: LeadMode = 'ask'): string {
  const secs = AUTO_DELAY_MS / 1000;
  const rules = mode === 'auto'
    ? [
      DRAFT_TURN_PREFIX + ` Auto mode is on: the owner is away. These agents in this project stopped and are waiting on the owner. For each one, answer as the owner most likely would, from the goals, the project rules, your memory and what the agent said (\`agents lead tool roster --session <id>\` shows its last turns when you need more).`,
      `- Answer with \`agents lead tool answer --key <key> --text "<one line>"\` (or \`--choice <id>\`). It is sent automatically ${secs} s later unless the owner undoes it.`,
      `- A review request ("Review PR #N") gets a reviewer: \`agents lead tool review --key <key>\`. It starts automatically ${secs} s later unless the owner undoes it.`,
      '- An agent that stopped before finishing ("Not done") gets the specific next step, never a bare "continue".',
      '- Hold anything that is the owner\'s: spending or cancelling money, publishing or releasing, deleting, credentials or sign-ins, or a taste call you cannot infer. Draft nothing for it and say why in one line.',
      '- Do not use send, start, dispatch or stop for these.',
    ]
    : [
      DRAFT_TURN_PREFIX + ' These agents in this project stopped and are waiting on the owner. For each one, draft the reply the owner would most likely send, from the goals, the project rules, your memory and what the agent said (`agents lead tool roster --session <id>` shows its last turns when you need more).',
      '- Draft with `agents lead tool answer --key <key> --text "<one line>"` (or `--choice <id>`). It is shown on that agent\'s card for the owner to send; nothing is delivered until they do.',
      '- An agent that stopped before finishing ("Not done") gets the specific next step, never a bare "continue".',
      '- Draft nothing when the decision is the owner\'s: spending or cancelling money, publishing or releasing, deleting, credentials, or a taste call you cannot infer. Say why in one line instead.',
      '- Do not use send, start, dispatch or stop for these.',
    ];
  return [...rules, '', ...asks].join('\n');
}
