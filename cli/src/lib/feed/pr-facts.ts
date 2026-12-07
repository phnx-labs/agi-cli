import type { DetectedPr } from '@phnx-labs/sessions-cli/reader';
import type { PrCheckItem } from '../session/active.js';
import type { TouchedPr } from '../session/touched.js';
import { ghExec, type GhExec } from '../github/pr-mergeable.js';
import { OPEN_PRS_PER_QUERY, PR_NODE_FIELDS, withOpenPrQuerySlot } from '../github/project-prs.js';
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

interface CacheEntry { expiresAt: number; fact?: FactBody }

export const PR_FACTS_PER_ROW = 50;
export const PR_FACT_SETTLED_TTL_MS = 6 * 60 * 60 * 1000;

const PR_URL_RE = /^https?:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/i;
const PR_FACT_FIELDS = `${PR_NODE_FIELDS}
  mergedAt reviewDecision allCommits: commits { totalCount }`;

const cache = new Map<string, CacheEntry>();
const inFlight = new Set<string>();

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

async function runFactsQuery(query: string, gh: GhExec): Promise<Record<string, unknown>> {
  let out: string;
  try {
    out = await gh(['api', 'graphql', '-f', `query=${query}`]);
  } catch (err) {
    const stdout = (err as { stdout?: unknown }).stdout;
    if (typeof stdout !== 'string' || !stdout.trim()) throw err;
    out = stdout;
  }
  return rec(rec(JSON.parse(out)).data);
}

export async function refreshPrFacts(
  rows: Iterable<Parameters<typeof prRefsForRow>[0]>,
  options: { gh?: GhExec; nowMs?: number } = {},
): Promise<boolean> {
  const now = options.nowMs ?? Date.now();
  const gh = options.gh ?? ghExec;
  const due = new Map<string, PrRef>();
  for (const row of rows) for (const ref of prRefsForRow(row)) {
    const key = keyOf(ref.url);
    const hit = cache.get(key);
    if ((hit && hit.expiresAt > now) || inFlight.has(key)) continue;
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
      let data: Record<string, unknown> | undefined;
      try { data = await runFactsQuery(prFactsQuery(batch), gh); } catch { data = undefined; }
      const repoKeys = [...new Set(batch.map((ref) => ref.repo))];
      for (const ref of batch) {
        const key = keyOf(ref.url);
        const before = cache.get(key)?.fact;
        if (!data) {
          cache.set(key, { expiresAt: now + PR_STATUS_TTL_MS, ...(before ? { fact: before } : {}) });
          continue;
        }
        const node = rec(data[`r${repoKeys.indexOf(ref.repo)}`])[`pr${ref.number}`];
        const fact = isRecord(node) ? factFromNode(node, ref) : undefined;
        cache.set(key, { expiresAt: now + (fact && fact.state !== 'open' ? PR_FACT_SETTLED_TTL_MS : PR_STATUS_TTL_MS), ...(fact ? { fact } : {}) });
        if (JSON.stringify(before) !== JSON.stringify(fact)) changed = true;
      }
    })));
  } finally {
    for (const key of due.keys()) inFlight.delete(key);
  }
  return changed;
}

export function resetPrFactCache(): void { cache.clear(); inFlight.clear(); }
