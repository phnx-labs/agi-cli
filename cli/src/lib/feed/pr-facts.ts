import type { DetectedPr } from '@phnx-labs/sessions-cli/reader';
import type { PrCheckItem } from '../session/active.js';
import type { TouchedPr } from '../session/touched.js';
import { ghExec, type GhExec } from '../github/pr-mergeable.js';
import { OPEN_PRS_PER_QUERY, PR_HEAD_FIELDS, withOpenPrQuerySlot } from '../github/project-prs.js';
import { isRateLimitError } from '../github/rest.js';
import { rowRecency } from '../session/remote/watch.js';
import { PR_STATUS_TTL_MS, checkItemsFrom, checksVerdict } from './pr-status.js';

export interface PrFact {
  url: string;
  number: number;
  repo: string;
  title: string;
  state: 'open' | 'merged' | 'closed';
  isDraft: boolean;
  commits: number;
  updatedAtMs: number;
  mergedAtMs?: number;
  author: string;
  headSha?: string;
  checks?: 'passing' | 'failing' | 'pending';
  checkItems?: PrCheckItem[];
  mergeable?: string;
  reviewDecision?: string;
  created: boolean;
}

type FactBody = Omit<PrFact, 'created'>;

interface PrRef { url: string; number: number; repo: string; created: boolean }

interface CacheEntry { expiresAt: number; fact?: FactBody; failures?: number; missed?: boolean }

export const PR_FACTS_PER_ROW = 50;
export const PR_FACT_SETTLED_TTL_MS = 6 * 60 * 60 * 1000;
export const PR_FACTS_PER_PASS = 30;
export const PR_FACT_BACKOFF_MAX_MS = 15 * 60 * 1000;

const PR_URL_RE = /^https?:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/i;
const PR_FACT_FIELDS = `${PR_HEAD_FIELDS}
  author { __typename login }
  mergedAt reviewDecision allCommits: commits { totalCount }`;

const cache = new Map<string, CacheEntry>();
const inFlight = new Set<string>();
let blockedUntil = 0;

const keyOf = (url: string) => url.toLowerCase();

function refFromUrl(url: string, created: boolean): PrRef | undefined {
  const m = PR_URL_RE.exec(url);
  if (!m) return undefined;
  return { url: `https://github.com/${m[1]}/${m[2]}/pull/${m[3]}`, number: Number(m[3]), repo: `${m[1]}/${m[2]}`, created };
}

export function prRefsForRow(row: { pr?: DetectedPr; prs?: DetectedPr[]; touchedPrs?: TouchedPr[] }): PrRef[] {
  const refs = new Map<string, PrRef>();
  const add = (ref: PrRef | undefined) => {
    if (!ref || refs.size >= PR_FACTS_PER_ROW) return;
    const existing = refs.get(keyOf(ref.url));
    if (existing) existing.created ||= ref.created;
    else refs.set(keyOf(ref.url), ref);
  };
  for (const pr of [...(row.prs ?? []), ...(row.pr ? [row.pr] : [])]) add(refFromUrl(pr.url, true));
  for (const pr of row.touchedPrs ?? []) add(refFromUrl(pr.url, false));
  return [...refs.values()];
}

export function cachedPrFacts(row: Parameters<typeof prRefsForRow>[0]): PrFact[] {
  return prRefsForRow(row).flatMap((ref) => {
    const fact = cache.get(keyOf(ref.url))?.fact;
    return fact ? [{ ...fact, created: ref.created }] : [];
  });
}

export function withPrFacts<T extends Parameters<typeof prRefsForRow>[0] & { prFacts?: PrFact[] }>(row: T): T {
  const prFacts = cachedPrFacts(row);
  if (prFacts.length) return { ...row, prFacts };
  if (!row.prFacts) return row;
  const { prFacts: _gone, ...rest } = row;
  return rest as T;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const rec = (v: unknown): Record<string, unknown> => (isRecord(v) ? v : {});

const TRUNCATED_ROLLUP: Record<string, PrFact['checks']> = { SUCCESS: 'passing', FAILURE: 'failing', ERROR: 'failing' };

function factFromNode(node: Record<string, unknown>, { url, number, repo }: PrRef): FactBody | undefined {
  const updatedAtMs = Date.parse(String(node.updatedAt ?? ''));
  if (Number(node.number) !== number || !Number.isFinite(updatedAtMs)) return undefined;
  const state = String(node.state ?? '').toLowerCase();
  if (state !== 'open' && state !== 'merged' && state !== 'closed') return undefined;
  const commitNodes = rec(node.commits).nodes;
  const rollup = rec(rec(rec(Array.isArray(commitNodes) ? commitNodes[0] : null).commit).statusCheckRollup);
  const contexts = rec(rollup.contexts);
  const rows = Array.isArray(contexts.nodes) ? contexts.nodes.filter(isRecord) : [];
  const truncated = rec(contexts.pageInfo).hasNextPage === true;
  const checks = truncated && typeof rollup.state === 'string'
    ? TRUNCATED_ROLLUP[rollup.state] ?? 'pending'
    : checksVerdict(rows);
  const checkItems = checkItemsFrom(rows);
  const mergedAtMs = Date.parse(String(node.mergedAt ?? ''));
  const author = rec(node.author);
  return {
    url, number, repo,
    title: String(node.title ?? ''),
    state,
    isDraft: node.isDraft === true,
    commits: Number(rec(node.allCommits).totalCount ?? 0),
    updatedAtMs,
    ...(Number.isFinite(mergedAtMs) ? { mergedAtMs } : {}),
    author: `${author.login ?? ''}${author.__typename === 'Bot' ? '[bot]' : ''}`,
    ...(typeof node.headRefOid === 'string' && node.headRefOid ? { headSha: node.headRefOid } : {}),
    ...(checks ? { checks } : {}),
    ...(checkItems ? { checkItems } : {}),
    ...(typeof node.mergeable === 'string' ? { mergeable: node.mergeable } : {}),
    ...(typeof node.reviewDecision === 'string' ? { reviewDecision: node.reviewDecision } : {}),
  };
}

export function prFactsQuery(refs: readonly PrRef[]): string {
  const byRepo = new Map<string, PrRef[]>();
  for (const ref of refs) byRepo.set(ref.repo, [...(byRepo.get(ref.repo) ?? []), ref]);
  const repos = [...byRepo.entries()].map(([repo, prs], i) => {
    const [owner, name] = repo.split('/');
    const fields = prs.map((ref) => `pr${ref.number}: pullRequest(number: ${ref.number}) { ${PR_FACT_FIELDS} }`).join('\n    ');
    return `r${i}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) {\n    ${fields}\n  }`;
  });
  return `query {\n  ${repos.join('\n  ')}\n}`;
}

interface FactsResponse { data?: Record<string, unknown>; retryAtMs?: number }

function headerMap(head: string): Map<string, string> {
  const headers = new Map<string, string>();
  for (const line of head.split(/\r?\n/).slice(1)) {
    const at = line.indexOf(':');
    if (at > 0) headers.set(line.slice(0, at).trim().toLowerCase(), line.slice(at + 1).trim());
  }
  return headers;
}

export function parseFactsResponse(out: string, nowMs: number): FactsResponse {
  const split = /\r?\n\r?\n/.exec(out);
  if (!out.startsWith('HTTP/') || !split) throw new Error('gh api -i returned no HTTP status line');
  const head = out.slice(0, split.index);
  const status = Number(head.split(' ')[1]);
  const headers = headerMap(head);
  const body = rec(JSON.parse(out.slice(split.index + split[0].length) || '{}'));
  const errors = Array.isArray(body.errors) ? body.errors.filter(isRecord) : [];
  const rateLimited = status === 403 || status === 429
    || errors.some((e) => e.type === 'RATE_LIMITED' || isRateLimitError(String(e.message ?? '')));
  const retryAfterS = Number(headers.get('retry-after'));
  const resetS = Number(headers.get('x-ratelimit-reset'));
  const exhausted = headers.get('x-ratelimit-remaining') === '0';
  const retryAtMs = (rateLimited || exhausted)
    ? (Number.isFinite(retryAfterS) && retryAfterS > 0 ? nowMs + retryAfterS * 1000 : Number.isFinite(resetS) && resetS > 0 ? resetS * 1000 : undefined)
    : undefined;
  return { ...(!rateLimited && isRecord(body.data) ? { data: body.data } : {}), ...(retryAtMs ? { retryAtMs } : {}) };
}

async function runFactsQuery(query: string, gh: GhExec, nowMs: number): Promise<FactsResponse> {
  let out: string;
  try {
    out = await gh(['api', 'graphql', '-i', '-f', `query=${query}`]);
  } catch (err) {
    const stdout = (err as { stdout?: unknown }).stdout;
    if (typeof stdout !== 'string' || !stdout.trim()) throw err;
    out = stdout;
  }
  return parseFactsResponse(out, nowMs);
}

export const prFactBackoffMs = (failures: number) =>
  Math.min(PR_STATUS_TTL_MS * 2 ** Math.max(0, failures - 1), PR_FACT_BACKOFF_MAX_MS);

type FactRow = Parameters<typeof prRefsForRow>[0] & { previous?: boolean; lastActivityMs?: number; startedAtMs?: number };

function storeFailure(key: string, now: number, retryAtMs: number | undefined): void {
  const hit = cache.get(key);
  const failures = (hit?.failures ?? 0) + 1;
  cache.set(key, {
    expiresAt: Math.max(now + prFactBackoffMs(failures), retryAtMs ?? 0),
    failures,
    ...(hit?.fact ? { fact: hit.fact } : {}),
  });
}

function storeRead(key: string, now: number, fact: FactBody | undefined): void {
  const hit = cache.get(key);
  if (fact) {
    cache.set(key, { expiresAt: now + (fact.state === 'open' ? PR_STATUS_TTL_MS : PR_FACT_SETTLED_TTL_MS), fact });
  } else if (hit?.fact && !hit.missed) {
    cache.set(key, { expiresAt: now + PR_STATUS_TTL_MS, fact: hit.fact, missed: true });
  } else {
    cache.set(key, { expiresAt: now + PR_FACT_SETTLED_TTL_MS });
  }
}

export async function refreshPrFacts(
  rows: Iterable<FactRow>,
  options: { gh?: GhExec; nowMs?: number } = {},
): Promise<boolean> {
  const now = options.nowMs ?? Date.now();
  if (now < blockedUntil) return false;
  const gh = options.gh ?? ghExec;
  const ordered = [...rows].sort((a, b) => Number(a.previous === true) - Number(b.previous === true) || rowRecency(b) - rowRecency(a));
  const due = new Map<string, PrRef>();
  for (const row of ordered) for (const ref of prRefsForRow(row)) {
    if (due.size >= PR_FACTS_PER_PASS) break;
    const key = keyOf(ref.url);
    const hit = cache.get(key);
    if ((hit && hit.expiresAt > now) || inFlight.has(key) || due.has(key)) continue;
    due.set(key, ref);
  }
  if (due.size === 0) return false;
  const refs = [...due.values()];
  for (const key of due.keys()) inFlight.add(key);
  const batches: PrRef[][] = [];
  for (let i = 0; i < refs.length; i += OPEN_PRS_PER_QUERY) batches.push(refs.slice(i, i + OPEN_PRS_PER_QUERY));
  let changed = false;
  try {
    await Promise.all(batches.map((batch) => withOpenPrQuerySlot(async () => {
      let response: FactsResponse = {};
      if (now >= blockedUntil) {
        try { response = await runFactsQuery(prFactsQuery(batch), gh, now); } catch { response = {}; }
      }
      if (response.retryAtMs) blockedUntil = Math.max(blockedUntil, response.retryAtMs);
      const { data } = response;
      const repoKeys = [...new Set(batch.map((ref) => ref.repo))];
      for (const ref of batch) {
        const key = keyOf(ref.url);
        if (!data) { storeFailure(key, now, response.retryAtMs); continue; }
        const before = cache.get(key)?.fact;
        const node = rec(data[`r${repoKeys.indexOf(ref.repo)}`])[`pr${ref.number}`];
        storeRead(key, now, isRecord(node) ? factFromNode(node, ref) : undefined);
        if (JSON.stringify(before) !== JSON.stringify(cache.get(key)?.fact)) changed = true;
      }
    })));
  } finally {
    for (const key of due.keys()) inFlight.delete(key);
  }
  return changed;
}

export function resetPrFactCache(): void { cache.clear(); inFlight.clear(); blockedUntil = 0; }
