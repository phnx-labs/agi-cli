import * as fs from 'fs';
import { StringDecoder } from 'string_decoder';
import type Database from '../sqlite.js';
import { getDB, maintainSessionSearchIndex } from './db.js';
import { parseSession } from '@phnx-labs/sessions-cli/reader';
import {
  TOOL_INDEX_VERSION,
  TOOL_INDEX_LIMIT_ORDINAL,
  TOOL_CHANGED_MAX_CALLS,
  TOOL_SESSION_EVIDENCE_MAX_BYTES,
  toolCallEvidenceBytes,
  ToolCallCollector,
  type ToolCallCollectorSnapshot,
  collectClaudeToolCalls,
  collectCodexToolCalls,
  toolCallsFromEvents,
  type IndexedToolCall,
} from '@phnx-labs/sessions-cli/reader';
import type { SessionMeta } from '@phnx-labs/sessions-cli/reader';
import {
  canonicalToolLedgerPath,
  PARTIAL_SCAN_MTIME,
  persistToolCalls,
  toolEvidenceSourcePath,
  type ToolScanResumePoint,
} from './tool-store.js';

const BACKFILL_MAX_FILES = 25;
const BACKFILL_MAX_BYTES = 16 * 1024 * 1024;
const BACKFILL_MAX_IN_MEMORY_SOURCE_BYTES = 16 * 1024 * 1024;
const BACKFILL_MAX_JSONL_RECORD_BYTES = 1024 * 1024;
export const BACKFILL_MAX_STREAM_SOURCE_BYTES = 64 * 1024 * 1024;

export interface ToolIndexCoverage {
  indexedFiles: number;
  indexedCalls: number;
  skippedFiles: number;
  limitedFiles: number;
  remainingFiles: number;
  readBytes: number;
  complete: boolean;
}

interface ToolLedgerRow {
  file_path: string;
  file_mtime_ms: number;
  file_size: number;
  extractor_version: number;
  parsed_offset: number | null;
}

function readToolLedger(db: Database.Database, sessionId: string): ToolLedgerRow | undefined {
  return db.prepare(`
    SELECT file_path, file_mtime_ms, file_size, extractor_version, parsed_offset
    FROM tool_scan_ledger WHERE session_id = ?
  `).get(sessionId) as ToolLedgerRow | undefined;
}

function readToolParserState(db: Database.Database, sessionId: string): string | null {
  const row = db.prepare(`SELECT parser_state FROM tool_scan_ledger WHERE session_id = ?`)
    .get(sessionId) as { parser_state: string | null } | undefined;
  return row?.parser_state ?? null;
}

function needsIndex(
  row: ToolLedgerRow | undefined,
  stamp: { fileMtimeMs: number; fileSize: number },
): boolean {
  return !row
    || row.file_mtime_ms !== stamp.fileMtimeMs
    || row.file_size !== stamp.fileSize
    || row.extractor_version !== TOOL_INDEX_VERSION;
}

function planToolScan(
  db: Database.Database,
  sessionId: string,
  row: ToolLedgerRow | undefined,
  sourcePath: string,
  stamp: { fileMtimeMs: number; fileSize: number },
  resumable: boolean,
): { mode: 'replace' | 'append'; startOffset: number; snapshot?: ToolCallCollectorSnapshot } {
  const full = { mode: 'replace' as const, startOffset: 0 };
  if (!resumable || !row) return full;
  if (row.extractor_version !== TOOL_INDEX_VERSION) return full;
  if (row.parsed_offset === null) return full;
  if (row.file_path !== canonicalToolLedgerPath(sourcePath)) return full;
  if (stamp.fileSize < row.file_size || stamp.fileSize < row.parsed_offset) return full;
  const parserState = readToolParserState(db, sessionId);
  if (parserState === null) return full;
  let snapshot: ToolCallCollectorSnapshot;
  try {
    snapshot = JSON.parse(parserState) as ToolCallCollectorSnapshot;
  } catch {
    return full;
  }
  if (snapshot?.v !== 1 || !Number.isSafeInteger(snapshot.nextOrdinal)) return full;
  return { mode: 'append', startOffset: row.parsed_offset, snapshot };
}

function backfillLimitCall(session: SessionMeta, reason: string): IndexedToolCall {
  return {
    ordinal: TOOL_INDEX_LIMIT_ORDINAL,
    timestamp: session.timestamp,
    tool: 'index_limit',
    programs: [],
    programOccurrences: [],
    input: reason,
    outcome: 'unknown',
    parseError: 'Additional tool calls were not indexed for this session.',
  };
}

const MISSING_SOURCE_STAMP = { fileMtimeMs: 0, fileSize: 0 };

type ResumableSnapshot = ToolCallCollectorSnapshot & { oversizedSkipped?: boolean; insideOversizedRecord?: boolean };

interface ToolParseResult {
  calls: IndexedToolCall[];
  resume: ToolScanResumePoint | null;
  coveredTo?: number;
  bytesRead?: number;
  removeOrdinals?: number[];
}

async function streamJsonlToolCalls(
  session: SessionMeta,
  from: { startOffset: number; snapshot?: ToolCallCollectorSnapshot } = { startOffset: 0 },
  sliceEnd?: number,
  readBound?: { end: number; fileSize: number },
): Promise<ToolParseResult> {
  const collector = new ToolCallCollector(from.snapshot);
  const bounded = readBound !== undefined && readBound.end < readBound.fileSize;
  const stream = fs.createReadStream(session.filePath, {
    highWaterMark: 64 * 1024,
    start: from.startOffset,
    ...(bounded ? { end: readBound.end - 1 } : {}),
  });
  const decoder = new StringDecoder('utf8');
  let pending = '';
  let pendingBytes = 0;
  const carried = from.snapshot as ResumableSnapshot | undefined;
  let droppingOversizedLine = carried?.insideOversizedRecord === true;
  let skippedOversizedLine = carried?.oversizedSkipped === true || droppingOversizedLine;
  let stopped = false;
  let parsedOffset = from.startOffset;
  let lineBytes = 0;

  const applyLine = (line: string): void => {
    if (!line.trim()) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line.endsWith('\r') ? line.slice(0, -1) : line);
    } catch {
      return;
    }
    if (session.agent === 'claude') collectClaudeToolCalls(collector, parsed);
    else collectCodexToolCalls(collector, parsed);
  };

  const consume = (text: string): void => {
    let start = 0;
    while (start < text.length) {
      const newline = text.indexOf('\n', start);
      const end = newline >= 0 ? newline : text.length;
      const segment = text.slice(start, end);
      const segmentBytes = Buffer.byteLength(segment);
      lineBytes += segmentBytes;
      if (!droppingOversizedLine) {
        if (pendingBytes + segmentBytes <= BACKFILL_MAX_JSONL_RECORD_BYTES) {
          pending += segment;
          pendingBytes += segmentBytes;
        } else {
          pending = '';
          pendingBytes = 0;
          droppingOversizedLine = true;
          skippedOversizedLine = true;
        }
      }
      if (newline < 0) break;
      if (!droppingOversizedLine) applyLine(pending);
      parsedOffset += lineBytes + 1;
      lineBytes = 0;
      pending = '';
      pendingBytes = 0;
      droppingOversizedLine = false;
      start = newline + 1;
      if (sliceEnd !== undefined && parsedOffset >= sliceEnd) {
        stopped = true;
        return;
      }
    }
  };

  let resumeAt = parsedOffset;
  for await (const chunk of stream) {
    consume(decoder.write(chunk as Buffer));
    if (stopped) {
      resumeAt = parsedOffset;
      break;
    }
    if (sliceEnd !== undefined && droppingOversizedLine && parsedOffset + lineBytes >= sliceEnd) {
      stopped = true;
      resumeAt = parsedOffset + lineBytes;
      break;
    }
  }
  if (!stopped && bounded) {
    stopped = true;
    resumeAt = droppingOversizedLine ? parsedOffset + lineBytes : parsedOffset;
  }
  if (stopped) {
    stream.destroy();
    const calls = collector.drainChanged();
    if (skippedOversizedLine && !calls.some((call) => call.ordinal === TOOL_INDEX_LIMIT_ORDINAL)) {
      calls.push(backfillLimitCall(session, 'At least one JSONL record exceeded the 1 MiB tool-backfill parser limit.'));
    }
    const snapshot: ResumableSnapshot = {
      ...collector.snapshot(),
      ...(skippedOversizedLine ? { oversizedSkipped: true } : {}),
      ...(resumeAt > parsedOffset ? { insideOversizedRecord: true } : {}),
    };
    return { calls, resume: { parserState: JSON.stringify(snapshot), parsedOffset: resumeAt }, coveredTo: resumeAt, bytesRead: stream.bytesRead };
  }
  consume(decoder.end());

  const resume = skippedOversizedLine
    ? null
    : { parserState: JSON.stringify(collector.snapshot()), parsedOffset };
  if (!droppingOversizedLine && pending.length > 0) applyLine(pending);

  const calls = collector.drainChanged();
  if (skippedOversizedLine && !calls.some((call) => call.ordinal === TOOL_INDEX_LIMIT_ORDINAL)) {
    calls.push(backfillLimitCall(
      session,
      'At least one JSONL record exceeded the 1 MiB tool-backfill parser limit.',
    ));
  }
  return { calls, resume, bytesRead: stream.bytesRead };
}

function collectionLimitCall(timestamp: string): IndexedToolCall {
  return {
    ordinal: TOOL_INDEX_LIMIT_ORDINAL,
    timestamp,
    tool: 'index_limit',
    programs: [],
    programOccurrences: [],
    input: 'Tool evidence collection stopped at the 5 MiB or 10,000-call scan limit.',
    outcome: 'unknown',
    parseError: 'Additional tool calls were not retained during this scan.',
  };
}

export const COLLECTION_BYTE_BUDGET = TOOL_SESSION_EVIDENCE_MAX_BYTES - toolCallEvidenceBytes(collectionLimitCall('1970-01-01T00:00:00.000Z'));

const COLLECTION_LIMIT_INPUT = collectionLimitCall('1970-01-01T00:00:00.000Z').input;

function capSlicedCalls(db: Database.Database, session: SessionMeta, parsed: ToolParseResult, mode: 'replace' | 'append'): ToolParseResult {
  const ledger = mode === 'append'
    ? db.prepare(`SELECT call_count, evidence_bytes, parser_state FROM tool_scan_ledger WHERE session_id = ?`)
      .get(session.id) as { call_count: number; evidence_bytes: number; parser_state: string | null } | undefined
    : undefined;
  const sizeOf = db.prepare(`SELECT evidence_bytes FROM tool_calls WHERE session_id = ? AND ordinal = ?`);
  const storedMarker = ledger ? sizeOf.get(session.id, TOOL_INDEX_LIMIT_ORDINAL) as { evidence_bytes: number } | undefined : undefined;
  let total = (ledger?.evidence_bytes ?? 0) - (storedMarker?.evidence_bytes ?? 0);
  let count = (ledger?.call_count ?? 0) - (storedMarker ? 1 : 0);
  let capped = parsedCapFlag(ledger?.parser_state ?? null);
  const kept: IndexedToolCall[] = [];
  const removeOrdinals: number[] = [];
  const rejectedNew = new Set<number>();
  let marker: IndexedToolCall | undefined;
  for (const call of [...parsed.calls].sort((a, b) => a.ordinal - b.ordinal)) {
    if (call.ordinal === TOOL_INDEX_LIMIT_ORDINAL) {
      if (call.input === COLLECTION_LIMIT_INPUT) capped = true;
      else marker = call;
      continue;
    }
    const previous = ledger ? (sizeOf.get(session.id, call.ordinal) as { evidence_bytes: number } | undefined)?.evidence_bytes : undefined;
    const isNew = previous === undefined;
    const bytes = toolCallEvidenceBytes(call);
    if (total - (previous ?? 0) + bytes > COLLECTION_BYTE_BUDGET || (isNew && count >= TOOL_CHANGED_MAX_CALLS)) {
      capped = true;
      if (isNew) {
        rejectedNew.add(call.ordinal);
      } else {
        removeOrdinals.push(call.ordinal);
        total -= previous;
        count--;
      }
      continue;
    }
    total = total - (previous ?? 0) + bytes;
    if (isNew) count++;
    kept.push(call);
  }
  if (capped) marker = collectionLimitCall(session.timestamp);
  if (marker) kept.push(marker);
  let resume = parsed.resume;
  if (resume && (capped || rejectedNew.size > 0)) {
    const state = JSON.parse(resume.parserState) as ResumableSnapshot & { capped?: boolean };
    const pending = (state.pending ?? []).filter((call) => !rejectedNew.has(call.ordinal));
    resume = { ...resume, parserState: JSON.stringify({ ...state, pending, ...(capped ? { capped: true } : {}) }) };
  }
  return { ...parsed, calls: kept, resume, removeOrdinals };
}

function parsedCapFlag(parserState: string | null): boolean {
  if (!parserState) return false;
  try {
    return (JSON.parse(parserState) as { capped?: boolean }).capped === true;
  } catch {
    return false;
  }
}

function markUnindexable(db: Database.Database, session: SessionMeta, reason: string, stamp: { fileMtimeMs: number; fileSize: number }): void {
  const hasLedger = readToolLedger(db, session.id) !== undefined;
  try {
    persistToolCalls(db, session, [backfillLimitCall(session, reason)], stamp, { mode: hasLedger ? 'append' : 'replace', resume: null });
  } catch {
  }
}

function isResumableToolSource(agent: string): boolean {
  return agent === 'claude' || agent === 'codex';
}

async function toolCallsForBackfill(
  session: SessionMeta,
  sourceBytes: number,
  from: { startOffset: number; snapshot?: ToolCallCollectorSnapshot } = { startOffset: 0 },
  sliceBytes?: number,
  readBudget?: number,
): Promise<ToolParseResult> {
  if (isResumableToolSource(session.agent)) {
    if (sourceBytes > BACKFILL_MAX_STREAM_SOURCE_BYTES) {
      return {
        calls: [backfillLimitCall(
          session,
          'Transcript exceeds the 64 MiB safe streaming tool-backfill limit.',
        )],
        resume: null,
      };
    }
    const sliceEnd = sliceBytes !== undefined && sourceBytes - from.startOffset > sliceBytes
      ? from.startOffset + sliceBytes
      : undefined;
    const readBound = readBudget !== undefined ? { end: from.startOffset + readBudget, fileSize: sourceBytes } : undefined;
    return streamJsonlToolCalls(session, from, sliceEnd, readBound);
  }
  const inMemoryLimit = Math.min(BACKFILL_MAX_IN_MEMORY_SOURCE_BYTES, sliceBytes ?? Infinity);
  if (sourceBytes > inMemoryLimit) {
    return {
      calls: [backfillLimitCall(
        session,
        `Transcript exceeds the ${inMemoryLimit / (1024 * 1024)} MiB safe in-memory tool-backfill parser limit.`,
      )],
      resume: null,
    };
  }
  return { calls: toolCallsFromEvents(parseSession(session.filePath, session.agent)), resume: null };
}

export async function ensureToolIndex(
  sessions: SessionMeta[],
  limits: { maxFiles?: number; maxBytes?: number; maxSliceBytes?: number; verifySourceStamps?: boolean } = {},
): Promise<ToolIndexCoverage> {
  const maxFiles = limits.maxFiles ?? BACKFILL_MAX_FILES;
  const maxBytes = limits.maxBytes ?? BACKFILL_MAX_BYTES;
  const db = getDB();
  const pending: Array<{
    session: SessionMeta;
    stamp: { fileMtimeMs: number; fileSize: number };
    plan: ReturnType<typeof planToolScan>;
    readBytes: number;
  }> = [];
  let skippedFiles = 0;

  for (const session of sessions) {
    if (!session.filePath) continue;
    const sourcePath = toolEvidenceSourcePath(session.filePath, session.agent);
    const ledger = readToolLedger(db, session.id);
    const mustStatSource = limits.verifySourceStamps || sourcePath !== session.filePath;
    const indexed = !mustStatSource
      ? db.prepare(`
          SELECT file_mtime_ms, file_size FROM sessions WHERE id = ?
        `).get(session.id) as { file_mtime_ms: number | null; file_size: number | null } | undefined
      : undefined;
    let stamp = indexed?.file_mtime_ms != null && indexed.file_size != null
      ? { fileMtimeMs: indexed.file_mtime_ms, fileSize: indexed.file_size }
      : undefined;
    if (mustStatSource || !stamp) {
      try {
        const stat = fs.statSync(sourcePath);
        stamp = { fileMtimeMs: stat.mtimeMs, fileSize: stat.size };
      } catch {
        if (!needsIndex(ledger, MISSING_SOURCE_STAMP)) continue;
        markUnindexable(db, session, 'Transcript is not on this machine.', MISSING_SOURCE_STAMP);
        skippedFiles++;
        continue;
      }
    }
    if (!needsIndex(ledger, stamp)) continue;
    const plan = planToolScan(db, session.id, ledger, sourcePath, stamp, isResumableToolSource(session.agent));
    pending.push({
      session,
      stamp,
      plan,
      readBytes: Math.min(Math.max(0, stamp.fileSize - plan.startOffset), limits.maxSliceBytes ?? Infinity),
    });
  }

  let indexedFiles = 0;
  let indexedCalls = 0;
  let consumedBytes = 0;
  let attemptedFiles = 0;
  for (const item of pending) {
    if (attemptedFiles >= maxFiles) break;
    const sliced = limits.maxSliceBytes !== undefined && isResumableToolSource(item.session.agent);
    const remaining = maxBytes - consumedBytes;
    if (sliced ? remaining <= 0 : attemptedFiles > 0 && item.readBytes > remaining) break;
    attemptedFiles++;
    let parsed: ToolParseResult | undefined;
    try {
      parsed = await toolCallsForBackfill(item.session, item.stamp.fileSize, item.plan, limits.maxSliceBytes, sliced ? remaining : undefined);
      if (sliced) parsed = capSlicedCalls(db, item.session, parsed, item.plan.mode);
      consumedBytes += parsed.bytesRead ?? item.readBytes;
    } catch (err) {
      consumedBytes += item.readBytes;
      markUnindexable(db, item.session, `Transcript could not be read for tool backfill: ${(err as Error).message}`, item.stamp);
      skippedFiles++;
      continue;
    }
    try {
      const covered = parsed.coveredTo === undefined ? item.stamp : { fileMtimeMs: PARTIAL_SCAN_MTIME, fileSize: parsed.coveredTo };
      persistToolCalls(db, item.session, parsed.calls, covered, { mode: item.plan.mode, resume: parsed.resume, removeOrdinals: parsed.removeOrdinals });
      indexedFiles++;
      indexedCalls += parsed.calls.length;
    } catch {
      skippedFiles++;
    }
  }
  if (indexedFiles > 0) maintainSessionSearchIndex(db);

  const remainingFiles = Math.max(0, pending.length - attemptedFiles);
  const limitedSessionIds = new Set<string>();
  const sessionIds = sessions.map((session) => session.id);
  for (let offset = 0; offset < sessionIds.length; offset += 500) {
    const ids = sessionIds.slice(offset, offset + 500);
    if (ids.length === 0) continue;
    const placeholders = ids.map(() => '?').join(',');
    const rows = db.prepare(`
      SELECT DISTINCT session_id FROM tool_calls
      WHERE tool = 'index_limit' AND session_id IN (${placeholders})
    `).all(...ids) as Array<{ session_id: string }>;
    for (const row of rows) limitedSessionIds.add(row.session_id);
  }
  const limitedFiles = limitedSessionIds.size;
  return {
    indexedFiles,
    indexedCalls,
    skippedFiles,
    limitedFiles,
    remainingFiles,
    readBytes: consumedBytes,
    complete: remainingFiles === 0 && skippedFiles === 0 && limitedFiles === 0,
  };
}
