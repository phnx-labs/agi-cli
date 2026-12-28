import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative } from 'node:path';
import { getAccountProvider, listAccountProviders, providerAuthenticatesHarness } from '../../cli/src/lib/account-provider-registry.ts';
import { workerProvisioningHint } from '../../cli/src/lib/accounts/add.ts';
import { AGENTS, CREDENTIAL_FILE_SEGMENTS } from '../../cli/src/lib/agent-spec/agents.ts';
import { CAPABILITY_NAMES } from '../../cli/src/commands/inspect.ts';
import { defaultModeFor } from '../../cli/src/lib/exec.ts';
import { HARNESS_AUTH, harnessWorkerIsPerDevice } from '../../cli/src/lib/harness-auth-capabilities.ts';
import { CONFIG_ENV_ISOLATED_AGENTS } from '../../cli/src/lib/installations/shims.ts';
import { RUN_EFFORTS } from '../../cli/src/lib/run-defaults.ts';
import { loginSubcommand } from '../../cli/src/lib/signin-badge.ts';
import { AGENT_IDS, ALL_MODES } from '../../cli/src/lib/types.ts';

const blood = (file: string) => readFileSync(join(import.meta.dir, '..', file), 'utf8');

function parse(text: string): unknown {
  const tokens = text.match(/"(?:\\.|[^"\\])*"|[A-Za-z_][A-Za-z_0-9]*|[[\](){},:]/g) ?? [];
  let i = 0;
  const take = (want?: string) => {
    const t = tokens[i++];
    if (want !== undefined && t !== want) throw new Error(`expected ${want}, found ${t} in ${text.slice(0, 80)}`);
    return t;
  };
  const value = (): unknown => {
    const t = take();
    if (t.startsWith('"')) {
      if (t.includes('$')) throw new Error(`interpolated string ${t}`);
      return JSON.parse(t);
    }
    if (t === 'true' || t === 'false') return t === 'true';
    if (t === '[' || t === '(') {
      const close = t === '[' ? ']' : ')';
      const items: unknown[] = [];
      while (tokens[i] !== close) {
        items.push(value());
        if (tokens[i] === ',') i++;
      }
      take(close);
      return items;
    }
    if (t === 'Harness') {
      take('{');
      const fields: Record<string, unknown> = {};
      while (tokens[i] !== '}') {
        const key = take();
        take(':');
        fields[key] = value();
        if (tokens[i] === ',') i++;
      }
      take('}');
      return fields;
    }
    throw new Error(`cannot read ${t} in ${text.slice(0, 80)}`);
  };
  const out = value();
  if (i !== tokens.length) throw new Error(`trailing ${tokens.slice(i).join(' ')}`);
  return out;
}

function between(text: string, start: string, end: string): string {
  const at = text.indexOf(start);
  if (at < 0) throw new Error(`missing ${start}`);
  const from = at + start.length;
  return text.slice(from, text.indexOf(end, from));
}

const harnessText = blood('harness.blood');
const defaults: Record<string, unknown> = {};
for (const line of between(harnessText, 'pub struct Harness {', '\n}').split('\n')) {
  const m = line.match(/^\s+(\w+): [^=]+= (.+),$/);
  if (m) defaults[m[1]] = parse(m[2]);
}
const table = (parse(between(harnessText, 'pub fn all() -> Vec<Harness> {', '\n}')) as Record<string, unknown>[])
  .map((h) => ({ ...defaults, ...h }));

function limit(cap: unknown): string | null {
  if (cap === false) return 'no';
  if (cap === true || cap === undefined) return null;
  const { since, until, file, ...rest } = cap as { since?: string; until?: string; file?: string };
  if (Object.keys(rest).length || (since && until)) throw new Error(`capability shape Blood does not read: ${JSON.stringify(cap)}`);
  if (since) return `>=${since}`;
  if (until) return `<${until}`;
  if (file !== undefined) return null;
  throw new Error(`capability shape Blood does not read: ${JSON.stringify(cap)}`);
}

function expected(id: (typeof AGENT_IDS)[number]) {
  const a = AGENTS[id];
  const hint = workerProvisioningHint(id);
  const capabilities = a.capabilities as unknown as Record<string, unknown>;
  if (defaultModeFor(id) !== a.capabilities.modes[0]) throw new Error(`${id}: default mode is not the first supported mode`);
  return {
    id,
    command: a.cliCommand,
    package: a.npmPackage ?? '',
    legacy_package: a.legacyNpmPackage?.name ?? '',
    config: relative(homedir(), a.configDir),
    sessions: a.sessionDir ? join(...a.sessionDir) : '',
    session_ext: a.sessionDir ? a.sessionFileExt : '',
    credentials: (CREDENTIAL_FILE_SEGMENTS[id] ?? []).map((s) => join(...s)),
    isolated: CONFIG_ENV_ISOLATED_AGENTS.includes(id),
    slots: HARNESS_AUTH[id].slotEnv !== null,
    per_device: harnessWorkerIsPerDevice(id),
    login: loginSubcommand(id) ?? '',
    worker_hint: hint.startsWith(`${id} has no portable credential`) ? '' : hint,
    modes: [...a.capabilities.modes],
    headless_plan: a.capabilities.headlessPlan !== false,
    limits: CAPABILITY_NAMES.flatMap((c) => { const l = limit(capabilities[c]); return l ? [[c, l]] : []; }),
  };
}

const problems: string[] = [];
const same = (what: string, ours: unknown, theirs: unknown) => {
  if (JSON.stringify(ours) !== JSON.stringify(theirs)) {
    problems.push(`${what}\n  blood:      ${JSON.stringify(ours)}\n  typescript: ${JSON.stringify(theirs)}`);
  }
};

same('harness ids', table.map((h) => h.id), [...AGENT_IDS]);
for (const h of table) {
  const want = expected(h.id as (typeof AGENT_IDS)[number]);
  for (const key of Object.keys({ ...want, ...h })) same(`${h.id}.${key}`, h[key as keyof typeof h], want[key as keyof typeof want]);
}

const providers: Record<string, [string[], string[]]> = {};
for (const line of between(harnessText, 'match std.text.lower(provider) {', '_ =>').trim().split('\n')) {
  const m = line.match(/^\s*(.+?) => (\(.*\)),$/);
  if (!m) throw new Error(`cannot read provider line ${line}`);
  const row = parse(m[2]) as [string[], string[]];
  for (const name of m[1].split('|')) providers[JSON.parse(name.trim())] = row;
}
same('providers', Object.keys(providers).sort(), listAccountProviders());
for (const name of listAccountProviders()) {
  const kinds = [...getAccountProvider(name).authKinds];
  same(`provider ${name}`, providers[name], [kinds, AGENT_IDS.filter((id) => providerAuthenticatesHarness(name, kinds[0], id))]);
}

same('inspect.CAPABILITIES', parse(between(blood('inspect.blood'), 'CAPABILITIES: [str; 8] = ', '\n')), [...CAPABILITY_NAMES]);
same('models.modes', parse(between(blood('models.blood'), 'pub fn modes() -> Vec<str> { ', ' }')), [...ALL_MODES]);
same('models efforts', parse(between(blood('models.blood'), 'let efforts: Vec<str> = ', '\n')), [...RUN_EFFORTS]);

if (problems.length) {
  console.error(`Blood's copy of the harness table differs from TypeScript:\n${problems.join('\n')}`);
  process.exit(1);
}
console.log(`ok: harness.blood matches TypeScript for ${table.length} harnesses and ${listAccountProviders().length} providers`);
