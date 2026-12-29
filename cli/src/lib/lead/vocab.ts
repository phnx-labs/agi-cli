import { listProjectDefsCached, loadProjectDef, projectNameForCwd, resolveDefinedProjectPath, type ProjectDef } from '../projects.js';
import { sessionHeadline } from '../session/title.js';
import { fetchOpenTickets } from './brief.js';

export const VOCAB_MAX_TERMS = 1000;
const TERM_MAX_CHARS = 50;
const TERM_MAX_WORDS = 5;
const FORBIDDEN = /[<>{}[\]\\]/;

export interface VocabSource {
  name: string;
  read: () => Promise<Array<string | undefined>>;
}

export interface Vocab {
  terms: string[];
  unavailable: Array<{ source: string; error: string }>;
}

export function vocabTerms(groups: Array<Array<string | undefined>>, max = VOCAB_MAX_TERMS): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const group of groups) {
    for (const raw of group) {
      const term = raw?.replace(/\s+/g, ' ').trim();
      if (!term || term.length > TERM_MAX_CHARS || term.split(' ').length > TERM_MAX_WORDS || FORBIDDEN.test(term)) continue;
      const key = term.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(term);
      if (out.length >= max) return out;
    }
  }
  return out;
}

export async function readVocab(sources: VocabSource[], max = VOCAB_MAX_TERMS): Promise<Vocab> {
  const read = await Promise.all(sources.map(async (s) => {
    try {
      return { terms: await s.read() };
    } catch (err) {
      return { error: { source: s.name, error: err instanceof Error ? err.message : String(err) } };
    }
  }));
  return {
    terms: vocabTerms(read.map((r) => r.terms ?? []), max),
    unavailable: read.flatMap((r) => (r.error ? [r.error] : [])),
  };
}

function linearKey(def: ProjectDef): string | undefined {
  return def.linear?.projectId ?? def.linear?.name;
}

export function vocabSources(project?: string): VocabSource[] {
  const defs = listProjectDefsCached();
  const def = project ? loadProjectDef(project) : undefined;
  if (project && !def) throw new Error(`Unknown project '${project}'. Run: agents projects list`);
  const root = def ? resolveDefinedProjectPath(def, undefined, false) : undefined;
  const ticketDefs = [...new Map((def ? [def] : defs).filter(linearKey).map((d) => [linearKey(d), d])).values()];
  return [
    { name: 'projects', read: async () => defs.flatMap((d) => [d.name, d.linear?.name]) },
    { name: 'devices', read: async () => Object.keys(await (await import('../devices/registry.js')).loadDevices()) },
    {
      name: 'sessions',
      read: async () => {
        const { readPsRoster } = await import('../session/roster.js');
        const { sessions } = await readPsRoster({ json: true });
        return sessions
          .filter((s) => !project || projectNameForCwd(s.cwd, defs) === project)
          .map((s) => sessionHeadline(s));
      },
    },
    {
      name: 'tickets',
      read: async () => {
        const lists = await Promise.all(ticketDefs.map((d) => fetchOpenTickets(d, resolveDefinedProjectPath(d, undefined, false))));
        return lists.flat().flatMap((t) => [t.id, t.title]);
      },
    },
    { name: 'secrets bundles', read: async () => (await (await import('../secrets-client.js')).listBundles()).map((b) => b.name) },
    { name: 'skills', read: async () => (await import('../resources.js')).listResources('skills', root).map((r) => r.name) },
    { name: 'mcp servers', read: async () => (await import('../../commands/mcp.js')).buildMcpRows({}).map((r) => r.name) },
  ];
}
