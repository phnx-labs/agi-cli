import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { getUserAgentsDir } from '../state.js';
import { indexArtifactSidecars, mergeArtifacts, parseClaudeContent, sanitizeEvents, splitSessionFilePath } from '@phnx-labs/sessions-cli/reader';
import Database from '../sqlite.js';
import type { SessionEvent, SessionSubagent } from '@phnx-labs/sessions-cli/reader';
import type { ActiveSession, WatchSubagent } from './active.js';

export const SUBAGENT_PROMPT_MAX_CHARS = 400;

const directoryCache = new Map<string, { mtimeMs: number; files: string[] }>();

type ChildMessage = NonNullable<WatchSubagent['messages']>[number];

const toolGroups = [
  ['read', 'file', ['Read', 'NotebookRead']],
  ['edited', 'file', ['Edit', 'Write', 'NotebookEdit', 'MultiEdit']],
  ['ran', 'command', ['Bash', 'BashOutput']],
  ['searched', 'time', ['Grep', 'Glob', 'WebSearch']],
  ['fetched', 'page', ['WebFetch']],
  ['used', 'other tool', []],
] satisfies [string, string, string[]][];

interface ChildFold {
  messages: ChildMessage[];
  tools?: { counts: number[]; atMs: number };
  offset: number;
  pending: string;
  size: number;
  metaStamp: string;
  mtimeMs: number;
  toolCount: number;
  startedAtMs?: number;
  endedAtMs?: number;
  resultExcerpt?: string;
  model?: string;
  prompt?: string;
  promptTurnId?: string;
  promptDone?: boolean;
  agentType: string;
  description: string;
  toolUseId?: string;
}

const childFolds = new Map<string, ChildFold>();

const MAX_CHILD_BYTES_PER_READ = 256 * 1024;
const MAX_CHILD_PENDING_BYTES = 1024 * 1024;

export function resolvedSubAgentCount(children: readonly string[] | undefined, toolCount: number): number {
  return children && children.length > 0 ? Math.min(30, children.length) : toolCount;
}

export function claudeSubagentFiles(sessionFile: string): string[] | undefined {
  const dir = path.resolve(sessionFile.replace(/\.jsonl$/, ''), 'subagents');
  try {
    const { mtimeMs } = fs.statSync(dir);
    let cached = directoryCache.get(dir);
    if (!cached || cached.mtimeMs !== mtimeMs) {
      const files = fs.readdirSync(dir, { withFileTypes: true })
        .filter(entry => entry.isFile() && /^agent-.+\.jsonl$/.test(entry.name))
        .map(entry => path.join(dir, entry.name));
      cached = { mtimeMs, files };
      if (directoryCache.size >= 512) directoryCache.clear();
      directoryCache.set(dir, cached);
    }
    return cached.files;
  } catch {
    return undefined;
  }
}

function toolSummary(run: NonNullable<ChildFold['tools']>): ChildMessage {
  const text = toolGroups.flatMap(([verb, noun], i) => {
    const n = run.counts[i];
    return n ? [`${verb} ${n} ${noun}${n === 1 ? '' : 's'}`] : [];
  }).join(', ');
  return { kind: 'did', atMs: run.atMs, text: text[0].toUpperCase() + text.slice(1) };
}

function appendMessage(messages: ChildMessage[], message: ChildMessage): void {
  messages.push(message);
  if (messages.length > 6) messages.splice(messages[0].kind === 'report' ? 1 : 0, 1);
}

export function projectChildMessages(messages: ChildMessage[], status: WatchSubagent['status'], readToEnd: boolean): ChildMessage[] {
  const promote = status === 'done' && readToEnd && !messages.some(m => m.kind === 'report');
  const last = promote ? messages.map(m => m.kind).lastIndexOf('said') : -1;
  return messages.map((m, i) => {
    if (m.kind !== 'said') return m;
    if (i === last) return { ...m, kind: 'report' };
    return { ...m, text: m.text.slice(0, 400) };
  });
}

function foldChildMessage(fold: ChildFold, event: SessionEvent, atMs: number): void {
  const handback = event.type === 'tool_use' && event.tool === 'SubagentHandback';
  if (event.type === 'tool_use' && !handback) {
    const run = fold.tools ??= { counts: toolGroups.map(() => 0), atMs };
    const group = toolGroups.findIndex(([, , names]) => names.includes(event.tool ?? ''));
    run.counts[group < 0 ? toolGroups.length - 1 : group]++;
    run.atMs = atMs;
    return;
  }
  const raw = handback ? event.args?.message : event.content;
  if (typeof raw !== 'string') return;
  const text = raw.replace(/\s+/g, ' ').trim().slice(0, 1200);
  if (!text) return;
  if (fold.tools) {
    appendMessage(fold.messages, toolSummary(fold.tools));
    fold.tools = undefined;
  }
  if (handback) fold.messages = fold.messages.filter(m => m.kind !== 'report');
  appendMessage(fold.messages, { atMs, kind: handback ? 'report' : 'said', text });
}

function foldChildEvents(fold: ChildFold, events: SessionEvent[]): void {
  for (const event of events) {
    const atMs = Date.parse(event.timestamp);
    if (Number.isFinite(atMs)) {
      fold.startedAtMs = Math.min(fold.startedAtMs ?? atMs, atMs);
      fold.endedAtMs = Math.max(fold.endedAtMs ?? atMs, atMs);
    }
    if (event.type === 'tool_use' && !event._local) {
      if (event.tool !== 'SubagentHandback') fold.toolCount++;
      if (Number.isFinite(atMs)) foldChildMessage(fold, event, atMs);
    }
    if (event.role === 'assistant' && event.model && (event.type === 'message' || event.type === 'usage')) fold.model = event.model;
    if (event.type === 'message' && event.role === 'assistant' && event.content) {
      fold.resultExcerpt = event.content.slice(0, 200);
      if (Number.isFinite(atMs)) foldChildMessage(fold, event, atMs);
    }
    if (event.type === 'message' && event.role === 'user' && !fold.promptDone) foldPrompt(fold, event);
  }
}

function foldPrompt(fold: ChildFold, event: SessionEvent): void {
  if (fold.prompt !== undefined && event._turnId !== fold.promptTurnId) { fold.promptDone = true; return; }
  if (event._synthetic || event._meta) return;
  const text = (event.content ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return;
  const joined = fold.prompt ? `${fold.prompt} ${text}` : text;
  fold.prompt = joined.length > SUBAGENT_PROMPT_MAX_CHARS ? joined.slice(0, SUBAGENT_PROMPT_MAX_CHARS) : joined;
  fold.promptTurnId = event._turnId;
  if (event._turnId === undefined || joined.length >= SUBAGENT_PROMPT_MAX_CHARS) fold.promptDone = true;
}

function advanceChild(file: string, fold: ChildFold, size: number): void {
  if (size < fold.offset) {
    fold.offset = 0;
    fold.pending = '';
    fold.toolCount = 0;
    fold.messages = [];
    fold.tools = undefined;
    fold.startedAtMs = undefined;
    fold.endedAtMs = undefined;
    fold.resultExcerpt = undefined;
    fold.model = undefined;
    fold.prompt = undefined;
    fold.promptTurnId = undefined;
    fold.promptDone = undefined;
  }
  const end = Math.min(size, fold.offset + MAX_CHILD_BYTES_PER_READ);
  if (end <= fold.offset) return;
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(end - fold.offset);
    const read = fs.readSync(fd, buffer, 0, buffer.length, fold.offset);
    fold.offset += read;
    const text = fold.pending + buffer.toString('utf8', 0, read);
    const lastNl = text.lastIndexOf('\n');
    const complete = lastNl >= 0 ? text.slice(0, lastNl + 1) : '';
    fold.pending = lastNl >= 0 ? text.slice(lastNl + 1) : text;
    if (Buffer.byteLength(fold.pending) > MAX_CHILD_PENDING_BYTES) fold.pending = '';
    if (!complete) return;
    const events = parseClaudeContent(complete);
    sanitizeEvents(events);
    foldChildEvents(fold, events);
  } finally {
    fs.closeSync(fd);
  }
}

export function readSessionSubagents(
  sessionFile: string,
  parentLive: boolean,
  failedCalls: readonly string[] = [],
  nowMs = Date.now(),
  failedIds?: ReadonlySet<string>,
): WatchSubagent[] | undefined {
  const { container: dbPath, fragment } = splitSessionFilePath(sessionFile);
  if (fragment !== undefined) return readOpenCodeSubagents(dbPath, fragment, parentLive, nowMs, failedIds);
  const files = claudeSubagentFiles(sessionFile);
  if (!files) return undefined;
  const rows: WatchSubagent[] = [];
  for (const file of files) {
    try {
      const stat = fs.statSync(file);
      const metaPath = file.replace(/\.jsonl$/, '.meta.json');
      let metaStamp = '';
      try {
        const metaStat = fs.statSync(metaPath);
        metaStamp = `${metaStat.mtimeMs}:${metaStat.size}`;
      } catch {  }
      let fold = childFolds.get(file);
      if (!fold || fold.metaStamp !== metaStamp) {
        let meta: Record<string, unknown> = {};
        if (metaStamp) {
          try { meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')); } catch {  }
        }
        fold = {
          offset: fold?.offset ?? 0,
          pending: fold?.pending ?? '',
          size: fold?.size ?? 0,
          metaStamp,
          mtimeMs: stat.mtimeMs,
          toolCount: fold?.toolCount ?? 0,
          messages: fold?.messages ?? [],
          tools: fold?.tools,
          startedAtMs: fold?.startedAtMs,
          endedAtMs: fold?.endedAtMs,
          resultExcerpt: fold?.resultExcerpt,
          model: fold?.model,
          prompt: fold?.prompt,
          promptTurnId: fold?.promptTurnId,
          promptDone: fold?.promptDone,
          agentType: typeof meta.agentType === 'string' ? meta.agentType : '',
          description: typeof meta.description === 'string' ? meta.description : '',
          toolUseId: typeof meta.toolUseId === 'string' ? meta.toolUseId : undefined,
        };
        if (childFolds.size >= 512) childFolds.clear();
        childFolds.set(file, fold);
      }
      if (fold.size !== stat.size || fold.offset < stat.size) {
        advanceChild(file, fold, stat.size);
        fold.size = stat.size;
        fold.mtimeMs = stat.mtimeMs;
      }
      const id = path.basename(file, '.jsonl');
      const status: SessionSubagent['status'] = failedIds?.has(id) || (fold.toolUseId && failedCalls.includes(fold.toolUseId))
        ? 'failed'
        : parentLive && nowMs - fold.mtimeMs < 120_000 ? 'running' : 'done';
      const messages = fold.messages.slice();
      if (fold.tools) appendMessage(messages, toolSummary(fold.tools));
      rows.push({
        ...(messages.length ? { messages: projectChildMessages(messages, status, fold.offset >= stat.size) } : {}),
        id,
        agentType: fold.agentType,
        description: fold.description,
        status,
        ...(fold.startedAtMs !== undefined ? { startedAtMs: fold.startedAtMs, endedAtMs: fold.endedAtMs } : {}),
        toolCount: fold.toolCount,
        ...(fold.resultExcerpt ? { resultExcerpt: fold.resultExcerpt } : {}),
        ...(fold.model ? { model: fold.model } : {}),
        ...(fold.prompt ? { prompt: fold.prompt } : {}),
        transcriptPath: file,
      });
    } catch {  }
  }
  return rows.sort((a, b) => (a.startedAtMs ?? 0) - (b.startedAtMs ?? 0) || a.id.localeCompare(b.id)).slice(0, 30);
}

type OpenCodeChild = Record<string, unknown> & { id: string };

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

// OpenCode runs each subagent as a child session (`parent_id`) in the same database as its parent.
function readOpenCodeSubagents(
  dbPath: string,
  parentId: string,
  parentLive: boolean,
  nowMs: number,
  failedIds?: ReadonlySet<string>,
): WatchSubagent[] | undefined {
  let db: InstanceType<typeof Database> | undefined;
  try {
    db = new Database(dbPath, { readOnly: true });
    const tables = new Set((db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as { name: string }[]).map(t => t.name));
    const v2 = tables.has('session_v2')
      ? db.prepare(`SELECT s.*, (SELECT COUNT(*) FROM session_part p WHERE p.session_id = s.id AND p.type = 'tool') AS tool_count,
          (SELECT json_extract(m.data, '$.text') FROM session_message m WHERE m.session_id = s.id AND m.type = 'user' AND json_valid(m.data) ORDER BY m.seq LIMIT 1) AS prompt,
          (SELECT json_extract(p.data, '$.text') FROM session_part p WHERE p.session_id = s.id AND p.type = 'text' AND json_valid(p.data) ORDER BY p.time_created DESC LIMIT 1) AS result
        FROM session_v2 s WHERE s.parent_id = ?`).all(parentId) as OpenCodeChild[]
      : [];
    const seen = new Set(v2.map(c => c.id));
    const v1 = tables.has('session') && tables.has('part')
      ? (db.prepare(`SELECT s.*, (SELECT COUNT(*) FROM part p WHERE p.session_id = s.id AND json_valid(p.data) AND json_extract(p.data, '$.type') = 'tool') AS tool_count
        FROM session s WHERE s.parent_id = ?`).all(parentId) as OpenCodeChild[]).filter(c => !seen.has(c.id))
      : [];
    const rows = [...v2, ...v1].map((child): WatchSubagent => {
      const busy = num(child.time_busy);
      const created = num(child.time_created);
      const updated = num(child.time_updated) ?? created ?? 0;
      const working = busy !== undefined ? busy > (num(child.time_idle) ?? 0) : nowMs - updated < 120_000;
      const status: WatchSubagent['status'] = failedIds?.has(child.id) ? 'failed' : parentLive && working ? 'running' : 'done';
      let model: string | undefined;
      try { model = str(JSON.parse(String(child.model)).id); } catch { model = undefined; }
      const prompt = str(child.prompt)?.replace(/^You are a subagent spawned by another session\.\s*/, '').replace(/\s+/g, ' ').trim();
      const result = str(child.result)?.replace(/\s+/g, ' ').trim();
      return {
        id: child.id,
        agentType: str(child.agent) ?? '',
        description: str(child.title) ?? '',
        status,
        ...(created !== undefined ? { startedAtMs: created, endedAtMs: updated } : {}),
        toolCount: num(child.tool_count) ?? 0,
        ...(result ? { resultExcerpt: result.slice(0, 200) } : {}),
        ...(model ? { model } : {}),
        ...(prompt ? { prompt: prompt.slice(0, SUBAGENT_PROMPT_MAX_CHARS) } : {}),
        transcriptPath: `${dbPath}#${child.id}`,
      };
    });
    return rows.sort((a, b) => (a.startedAtMs ?? 0) - (b.startedAtMs ?? 0) || a.id.localeCompare(b.id)).slice(0, 30);
  } catch {
    return undefined;
  } finally {
    try { db?.close(); } catch {  }
  }
}

const IMAGE_EXTENSIONS: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_IMAGE_BASE64 = Math.ceil(MAX_IMAGE_BYTES * 4 / 3) + 4;

const openInlineImages = new Map<string, { base64: string; mediaType: string; dropped: boolean }>();
const pendingImagePaths = new Map<string, { path: string; size: number }[]>();

export function hasOpenInlineImage(sessionId: string): boolean {
  return openInlineImages.has(sessionId);
}

export function dropOpenInlineImage(sessionId: string): void {
  openInlineImages.delete(sessionId);
  pendingImagePaths.delete(sessionId);
}

export function appendInlineImage(sessionId: string, chunk: string, mediaType: string): void {
  if (!chunk) return;
  let open = openInlineImages.get(sessionId);
  if (!open) {
    open = { base64: '', mediaType, dropped: false };
    openInlineImages.set(sessionId, open);
  }
  if (open.dropped || open.base64.length + chunk.length > MAX_IMAGE_BASE64) {
    open.dropped = true;
    open.base64 = '';
    return;
  }
  open.base64 += chunk;
}

export function finishInlineImage(sessionId: string, root?: string): void {
  const open = openInlineImages.get(sessionId);
  openInlineImages.delete(sessionId);
  if (!open || open.dropped || !open.base64) return;
  const cached = cacheInlineImage(sessionId, open.base64, open.mediaType, root);
  if (!cached) return;
  const list = pendingImagePaths.get(sessionId) ?? [];
  list.push(cached);
  pendingImagePaths.set(sessionId, list);
}

export function takePendingImagePaths(sessionId: string): { path: string; size: number }[] {
  const list = pendingImagePaths.get(sessionId) ?? [];
  pendingImagePaths.delete(sessionId);
  return list;
}

export function cacheInlineImage(sessionId: string, data: string, mediaType: string, root = path.join(getUserAgentsDir(), '.cache', 'attachments')): { path: string; size: number } | undefined {
  const safe = Boolean(sessionId) && path.basename(sessionId) === sessionId && sessionId !== '.' && sessionId !== '..';
  const ext = IMAGE_EXTENSIONS[mediaType];
  if (!safe || !data || !ext || Buffer.byteLength(data, 'base64') > MAX_IMAGE_BYTES) return undefined;
  const bytes = Buffer.from(data, 'base64');
  if (!bytes.length) return undefined;
  const dir = path.join(root, sessionId);
  const name = `${createHash('sha256').update(bytes).digest('hex')}.${ext}`;
  const file = path.join(dir, name);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.chmodSync(dir, 0o700);
    const images = new Set(fs.readdirSync(dir));
    if (!images.has(name)) {
      if (images.size >= 10) return undefined;
      try { fs.writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 }); }
      catch (err) { if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err; }
      fs.chmodSync(file, 0o600);
    }
    return { path: file, size: bytes.length };
  } catch {
    return undefined;
  }
}

export function materializeInlineImages(events: SessionEvent[], sessionId: string, root = path.join(getUserAgentsDir(), '.cache', 'attachments')): void {
  for (const event of events) {
    const data = event._imageData;
    delete event._imageData;
    if (!data || event.path || event.type !== 'attachment') continue;
    const cached = cacheInlineImage(sessionId, data, event.mediaType ?? '', root);
    if (!cached) continue;
    event.path = cached.path;
    event.sizeBytes = cached.size;
  }
}

export function enrichGlanceFiles(rows: ActiveSession[], nowMs = Date.now()): void {
  const artifacts = indexArtifactSidecars(undefined, nowMs);
  for (const row of rows) {
    if (!row.sessionId) continue;
    row.artifacts = mergeArtifacts(row.artifacts ?? [], artifacts.get(row.sessionId) ?? []);
    if (!row.artifacts.length) delete row.artifacts;
    const plan = row.artifacts?.find(artifact => artifact.bucket === 'plans')?.path;
    if (plan) row.planFile = plan;
    if ((row.kind === 'claude' || row.kind === 'opencode') && row.sessionFile) {
      const failed = new Set(row.subagents?.filter(agent => agent.status === 'failed').map(agent => agent.id));
      const subagents = readSessionSubagents(row.sessionFile, row.pidAlive === true, [], nowMs, failed);
      if (!subagents?.length) continue;
      row.subagents = subagents;
      row.subAgentCount = row.subagents.length;
    }
  }
}

export interface PreviewSubAgent {
  id?: string;
  description: string;
  agentType?: string;
  status: 'running' | 'completed' | 'failed';
  startedAt?: string;
  durationMs?: number;
}

export interface PreviewImage {
  path: string;
  source: 'attached' | 'produced' | 'read';
  at?: string;
}

const PREVIEW_SUBAGENTS_MAX = 30;
const PREVIEW_IMAGES_MAX = 6;

const IMAGE_PATH_RE = /\.(png|jpe?g|gif|webp|bmp|tiff?|heic|svg)$/i;
const IMAGE_READ_TOOLS = new Set(['Read', 'read_file', 'view_file', 'view_image', 'cat_file', 'get_file']);

export function previewSubAgentsFromEvents(events: SessionEvent[], isSubAgent: (tool: string, command: string) => boolean): PreviewSubAgent[] {
  type Row = PreviewSubAgent & { background?: boolean };
  const rows: Row[] = [];
  const byCall = new Map<string, Row>();
  for (const event of events) {
    if (event.type === 'tool_use' && !event._local && isSubAgent(event.tool ?? '', event.command ?? '')) {
      const args = event.args ?? {};
      const text = (value: unknown): string | undefined => typeof value === 'string' && value.trim() ? value.replace(/\s+/g, ' ').trim() : undefined;
      const row: Row = {
        ...(event.callId ? { id: event.callId } : {}),
        description: (text(args.description) ?? text(args.prompt) ?? text(event.command) ?? event.tool ?? 'subagent').slice(0, 200),
        ...(text(args.subagent_type) ? { agentType: text(args.subagent_type) } : {}),
        status: 'running',
        ...(event.timestamp ? { startedAt: event.timestamp } : {}),
        ...(args.run_in_background === true ? { background: true } : {}),
      };
      rows.push(row);
      if (event.callId) byCall.set(event.callId, row);
    } else if ((event.type === 'tool_result' || event.type === 'error') && event.callId) {
      const row = byCall.get(event.callId);
      if (!row) continue;
      row.status = event.type === 'error' || event.success === false ? 'failed' : row.background ? 'running' : 'completed';
      const started = row.startedAt ? Date.parse(row.startedAt) : NaN;
      const ended = Date.parse(event.timestamp);
      if (row.status !== 'running' && Number.isFinite(started) && Number.isFinite(ended) && ended >= started) row.durationMs = ended - started;
    }
  }
  return rows.slice(-PREVIEW_SUBAGENTS_MAX).map(({ background: _background, ...row }) => row);
}

export function previewSubAgentsFromFiles(sessionFile: string, fromEvents: readonly PreviewSubAgent[], nowMs = Date.now()): PreviewSubAgent[] | undefined {
  const children = readSessionSubagents(sessionFile, true, [], nowMs);
  if (!children?.length) return undefined;
  const settled = new Map(fromEvents.filter(row => row.id && row.status !== 'running').map(row => [row.id!, row]));
  return children.map((child) => {
    const metaPath = child.transcriptPath.replace(/\.jsonl$/, '.meta.json');
    let toolUseId: string | undefined;
    try { toolUseId = JSON.parse(fs.readFileSync(metaPath, 'utf8')).toolUseId; } catch {  }
    const result = toolUseId ? settled.get(toolUseId) : undefined;
    const status: PreviewSubAgent['status'] = result?.status ?? (child.status === 'failed' ? 'failed' : child.status === 'running' ? 'running' : 'completed');
    let endedAtMs: number | undefined;
    try { endedAtMs = fs.statSync(child.transcriptPath).mtimeMs; } catch {  }
    const durationMs = result?.durationMs
      ?? (child.startedAtMs !== undefined && endedAtMs !== undefined && endedAtMs >= child.startedAtMs ? Math.round(endedAtMs - child.startedAtMs) : undefined);
    return {
      id: child.id,
      description: child.description,
      ...(child.agentType ? { agentType: child.agentType } : {}),
      status,
      ...(child.startedAtMs !== undefined ? { startedAt: new Date(child.startedAtMs).toISOString() } : {}),
      ...(durationMs !== undefined && status !== 'running' ? { durationMs } : {}),
    };
  });
}

export function previewImagesFromEvents(events: SessionEvent[], changes: ReadonlyArray<{ path: string; op: string }>, cwd?: string): PreviewImage[] {
  const resolve = (p: string): string => path.isAbsolute(p) || !cwd ? p : path.resolve(cwd, p);
  const out: PreviewImage[] = [];
  const lastTouch = new Map<string, string>();
  for (const event of events) {
    if (event.type === 'attachment' && event.path && (event.mediaType ?? '').startsWith('image/')) {
      out.push({ path: resolve(event.path), source: 'attached', ...(event.timestamp ? { at: event.timestamp } : {}) });
      continue;
    }
    if (event.type !== 'tool_use' || event._local) continue;
    const raw = event.path || event.args?.file_path || event.args?.path;
    if (typeof raw !== 'string' || !IMAGE_PATH_RE.test(raw)) continue;
    const abs = resolve(raw);
    if (event.timestamp) lastTouch.set(abs, event.timestamp);
    if (IMAGE_READ_TOOLS.has(event.tool ?? '')) out.push({ path: abs, source: 'read', ...(event.timestamp ? { at: event.timestamp } : {}) });
  }
  for (const change of changes) {
    if (change.op === 'deleted' || !IMAGE_PATH_RE.test(change.path)) continue;
    const abs = resolve(change.path);
    const at = lastTouch.get(abs);
    out.push({ path: abs, source: 'produced', ...(at ? { at } : {}) });
  }
  return mergePreviewImages(out.filter(image => fs.existsSync(image.path)));
}

export function cachedAttachmentImages(sessionId: string, root = path.join(getUserAgentsDir(), '.cache', 'attachments')): PreviewImage[] {
  if (!sessionId || path.basename(sessionId) !== sessionId) return [];
  const dir = path.join(root, sessionId);
  try {
    return fs.readdirSync(dir)
      .filter(name => IMAGE_PATH_RE.test(name))
      .map((name) => {
        const file = path.join(dir, name);
        return { path: file, source: 'attached' as const, at: new Date(fs.statSync(file).mtimeMs).toISOString() };
      });
  } catch {
    return [];
  }
}

export function mergePreviewImages(...lists: PreviewImage[][]): PreviewImage[] {
  const byPath = new Map<string, PreviewImage>();
  for (const image of lists.flat()) {
    const prior = byPath.get(image.path);
    if (!prior || (image.at ?? '') >= (prior.at ?? '')) byPath.set(image.path, prior?.source === 'attached' ? { ...image, source: 'attached' } : image);
  }
  return [...byPath.values()]
    .sort((a, b) => (a.at ?? '').localeCompare(b.at ?? ''))
    .slice(-PREVIEW_IMAGES_MAX);
}
