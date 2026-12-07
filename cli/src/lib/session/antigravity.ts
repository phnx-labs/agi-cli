import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import Database from '../sqlite.js';
import type { SessionEvent } from '@phnx-labs/sessions-cli/reader';

// agy (Antigravity CLI) keeps one conversation under several siblings of its home
// (~/.gemini/antigravity-cli): conversations/<id>.db (protobuf steps),
// brain/<id>/.system_generated/logs/transcript.jsonl (readable steps),
// annotations/<id>.pbtxt (the generated title) and conversation_summaries.db
// (workspace, preview, times). agy 1.5.x writes the brain transcript for every
// conversation; the db is what older agy versions wrote alone.

export interface AntigravityConversation {
  id: string;
  dbPath?: string;
  transcriptPath?: string;
  annotationPath?: string;
}

export interface AntigravitySummary {
  title?: string;
  preview?: string;
  cwd?: string;
  lastModifiedMs?: number;
  parentId?: string;
}

export interface AntigravityTranscript {
  events: SessionEvent[];
  firstUserMessage?: string;
  lastUserMessage?: string;
  model?: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  firstAt?: string;
  lastAt?: string;
  messageCount: number;
  userContent: string;
  assistantContent: string;
}

const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// transcript.jsonl clips long steps (`<truncated N bytes>`); transcript_full.jsonl,
// the file agy hands hooks as transcriptPath, keeps them whole.
function transcriptPathFor(root: string, id: string): string | undefined {
  const logs = path.join(root, 'brain', id, '.system_generated', 'logs');
  return ['transcript_full.jsonl', 'transcript.jsonl'].map((f) => path.join(logs, f)).find((p) => fs.existsSync(p));
}

// Tool calls are indexed from the readable transcript beside a conversations/<id>.db.
export function antigravityTranscriptForDb(dbPath: string): string | undefined {
  return transcriptPathFor(path.dirname(path.dirname(dbPath)), path.basename(dbPath, '.db'));
}

function readdirSafe(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

export function listAntigravityConversations(root: string): AntigravityConversation[] {
  const byId = new Map<string, AntigravityConversation>();
  const entry = (id: string): AntigravityConversation => {
    let c = byId.get(id);
    if (!c) byId.set(id, (c = { id }));
    return c;
  };
  for (const name of readdirSafe(path.join(root, 'conversations'))) {
    const id = name.endsWith('.db') ? name.slice(0, -3) : '';
    if (CONVERSATION_ID.test(id)) entry(id).dbPath = path.join(root, 'conversations', name);
  }
  for (const id of readdirSafe(path.join(root, 'brain'))) {
    if (!CONVERSATION_ID.test(id)) continue;
    const transcript = transcriptPathFor(root, id);
    if (transcript) entry(id).transcriptPath = transcript;
  }
  for (const c of byId.values()) {
    const annotation = path.join(root, 'annotations', `${c.id}.pbtxt`);
    if (fs.existsSync(annotation)) c.annotationPath = annotation;
  }
  return [...byId.values()];
}

// annotations/<id>.pbtxt is protobuf text format: `title:"Factory.ai Market Position Analysis"`.
export function readAntigravityTitle(annotationPath: string): string | undefined {
  let text: string;
  try {
    text = fs.readFileSync(annotationPath, 'utf8');
  } catch {
    return undefined;
  }
  const m = text.match(/(?:^|\s)title:\s*"((?:[^"\\]|\\.)*)"/);
  if (!m) return undefined;
  const title = m[1].replace(/\\(["\\'])/g, '$1').replace(/\\n/g, ' ').trim();
  return title || undefined;
}

// agy writes `2026-12-07 18:41:17.337210228+00:00`; Date.parse needs a T and at most ms precision.
function parseSummaryTime(value: unknown): number | undefined {
  if (typeof value !== 'string' || !value || value.startsWith('0001-')) return undefined;
  const iso = value.replace(' ', 'T').replace(/(\.\d{3})\d+/, '$1');
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : undefined;
}

function workspaceCwd(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw) return undefined;
  try {
    const uris = JSON.parse(raw);
    const first = Array.isArray(uris) ? uris.find((u) => typeof u === 'string' && u) : undefined;
    if (!first) return undefined;
    return first.startsWith('file://') ? fileURLToPath(first) : first;
  } catch {
    return undefined;
  }
}

export function readAntigravitySummaries(root: string): Map<string, AntigravitySummary> {
  const out = new Map<string, AntigravitySummary>();
  const dbPath = path.join(root, 'conversation_summaries.db');
  if (!fs.existsSync(dbPath)) return out;
  let db: InstanceType<typeof Database> | undefined;
  try {
    db = new Database(dbPath, { readOnly: true });
    const rows = db.prepare(
      'SELECT conversation_id, title, preview, last_modified_time, workspace_uris, parent_conversation_id FROM conversation_summaries',
    ).all() as Array<Record<string, unknown>>;
    for (const row of rows) {
      const id = row.conversation_id;
      if (typeof id !== 'string' || !id) continue;
      out.set(id, {
        title: typeof row.title === 'string' && row.title.trim() ? row.title.trim() : undefined,
        preview: typeof row.preview === 'string' && row.preview.trim() ? row.preview.trim() : undefined,
        cwd: workspaceCwd(row.workspace_uris),
        lastModifiedMs: parseSummaryTime(row.last_modified_time),
        parentId: typeof row.parent_conversation_id === 'string' && row.parent_conversation_id ? row.parent_conversation_id : undefined,
      });
    }
  } catch {
    // Schema drift or a locked db leaves the summaries empty; the transcript still indexes.
  } finally {
    try { db?.close(); } catch {  }
  }
  return out;
}

// A user turn arrives wrapped: <USER_REQUEST>…</USER_REQUEST> followed by metadata blocks.
// A clipped transcript.jsonl turn can lose its closing tag mid-request.
export function antigravityUserRequest(content: string): string {
  const open = content.indexOf('<USER_REQUEST>');
  if (open < 0) return content.trim();
  const body = content.slice(open + '<USER_REQUEST>'.length);
  const end = [body.indexOf('</USER_REQUEST>'), body.indexOf('<ADDITIONAL_METADATA>'), body.indexOf('\n<truncated ')]
    .filter((i) => i >= 0)
    .reduce((a, b) => Math.min(a, b), body.length);
  return body.slice(0, end).trim();
}

// transcript.jsonl encodes each tool argument as a JSON string literal ("\"/path\"").
function decodeToolArgs(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== 'string') {
      out[key] = value;
      continue;
    }
    try {
      out[key] = JSON.parse(value);
    } catch {
      out[key] = value;
    }
  }
  return out;
}

const TOOL_NAMES: Record<string, string> = {
  run_command: 'Bash',
  read_file: 'Read',
  view_file: 'Read',
  write_to_file: 'Write',
  replace_file_content: 'Edit',
  multi_replace_file_content: 'Edit',
  grep_search: 'Grep',
  find_by_name: 'Glob',
  list_dir: 'LS',
  search_web: 'WebSearch',
  read_url_content: 'WebFetch',
};

function toolPath(args: Record<string, unknown>): string | undefined {
  for (const key of ['AbsolutePath', 'Path', 'TargetFile', 'DirectoryPath', 'SearchPath']) {
    if (typeof args[key] === 'string' && args[key]) return args[key] as string;
  }
  return undefined;
}

function isoTime(value: unknown, fallback: string): string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : fallback;
}

export function parseAntigravityTranscript(transcriptPath: string): AntigravityTranscript | null {
  let raw: string;
  try {
    raw = fs.readFileSync(transcriptPath, 'utf8');
  } catch {
    return null;
  }
  const result: AntigravityTranscript = {
    events: [],
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    messageCount: 0,
    userContent: '',
    assistantContent: '',
  };
  const userParts: string[] = [];
  const assistantParts: string[] = [];
  let lastTime = '';
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let step: Record<string, unknown>;
    try {
      step = JSON.parse(line);
    } catch {
      continue;
    }
    if (!step || typeof step !== 'object') continue;
    const timestamp = isoTime(step.created_at, lastTime || new Date(0).toISOString());
    lastTime = timestamp;
    result.firstAt ??= timestamp;
    result.lastAt = timestamp;
    const content = typeof step.content === 'string' ? step.content : '';

    if (step.type === 'USER_INPUT') {
      const text = antigravityUserRequest(content);
      if (!text) continue;
      result.firstUserMessage ??= text;
      result.lastUserMessage = text;
      result.messageCount++;
      userParts.push(text);
      result.events.push({ type: 'message', agent: 'antigravity', timestamp, role: 'user', content: text });
      continue;
    }
    if (step.type !== 'PLANNER_RESPONSE') continue;

    if (typeof step.model === 'string' && step.model) result.model = step.model;
    const input = Number(step.input_tokens) || 0;
    const output = Number(step.output_tokens) || 0;
    const cacheRead = Number(step.cache_read_tokens) || 0;
    result.inputTokens += input;
    result.outputTokens += output;
    result.cacheReadTokens += cacheRead;
    if (typeof step.thinking === 'string' && step.thinking.trim()) {
      result.events.push({ type: 'thinking', agent: 'antigravity', timestamp, content: step.thinking.trim() });
    }
    if (content.trim()) {
      result.messageCount++;
      assistantParts.push(content.trim());
      result.events.push({
        type: 'message', agent: 'antigravity', timestamp, role: 'assistant', content: content.trim(),
        model: result.model, inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead,
      });
    }
    const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
    calls.forEach((call: Record<string, unknown>, i: number) => {
      const name = typeof call?.name === 'string' ? call.name : '';
      if (!name) return;
      const args = decodeToolArgs(call.args);
      const tool = TOOL_NAMES[name] ?? name;
      result.events.push({
        type: 'tool_use',
        agent: 'antigravity',
        timestamp,
        tool,
        callId: `${step.step_index ?? ''}:${i}`,
        args,
        command: tool === 'Bash' && typeof args.CommandLine === 'string' ? args.CommandLine : undefined,
        path: toolPath(args),
        content: typeof args.toolSummary === 'string' ? args.toolSummary : undefined,
      });
    });
  }
  result.userContent = userParts.join('\n');
  result.assistantContent = assistantParts.join('\n');
  return result;
}
