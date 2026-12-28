#!/usr/bin/env node
// Compares `view --json` of the TypeScript CLI and the Blood binary on homes made up from a seed: invented
// installations, logins, slots, usage, checks and keys. Blood runs first and must leave the home as it was.
// Usage: node blood/view_compare.mjs "<typescript command>" <blood binary> [homes] [first seed]
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const [ts, blood, homes = '50', first = '1'] = process.argv.slice(2);
if (!ts || !blood) { console.error('usage: view_compare.mjs "<typescript command>" <blood binary> [homes] [first seed]'); process.exit(2); }

// Blood reads OpenCode's SQLite store through this program; without it only the JSON store is made.
const SQLITE = !spawnSync('sqlite3', ['-version']).error;
const HOUR = 3600e3;
const LOGIN = {
  claude: '.claude.json', codex: '.codex/auth.json', cursor: '.cursor/auth.json', grok: '.grok/auth.json',
  antigravity: '.gemini/antigravity-cli/antigravity-oauth-token', kimi: '.kimi-code/credentials/kimi-code.json',
  droid: '.factory/auth.v2.file', opencode: '.local/share/opencode/auth.json', muse: '.config/muse/auth.json',
};
const CONFIG = { claude: '.claude', codex: '.codex', cursor: '.cursor', grok: '.grok', antigravity: '.gemini/antigravity-cli', kimi: '.kimi-code', droid: '.factory', opencode: '.opencode', muse: '.config/muse', copilot: '.copilot', goose: '.config/goose', hermes: '.hermes', openclaw: '.openclaw' };
const PACKAGE = { claude: ['@anthropic-ai/claude-code', 'claude'], codex: ['@openai/codex', 'codex'], opencode: ['opencode-ai', 'opencode'], kimi: ['@moonshot-ai/kimi-code', 'kimi'], copilot: ['@github/copilot', 'copilot'], openclaw: ['openclaw', 'openclaw'] };
const COMMAND = { cursor: 'cursor-agent', antigravity: 'agy', goose: 'goose', hermes: 'hermes' };
const SESSIONS = { claude: '.claude/projects/p/s.jsonl', codex: '.codex/sessions/2026/s.jsonl', grok: '.grok/sessions/a/s.json', droid: '.factory/sessions/s.jsonl', muse: '.local/share/muse/sessions/s.jsonl', copilot: '.copilot/session-state/s.jsonl' };
const PEOPLE = ['ada', 'Grace', 'linus', 'edsger'];

function random(seed) {
  let a = seed;
  const next = () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32; };
  return { chance: (p) => next() < p, pick: (all) => all[Math.floor(next() * all.length)], int: (lo, hi) => lo + Math.floor(next() * (hi - lo + 1)) };
}

/** Fills `home` with a made-up state. */
function build(home, seed) {
  const r = random(seed);
  const now = Date.now();
  const at = (rel) => path.join(home, rel);
  const put = (rel, body, ageHours) => {
    fs.mkdirSync(path.dirname(at(rel)), { recursive: true });
    fs.writeFileSync(at(rel), typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
    if (ageHours !== undefined) fs.utimesSync(at(rel), new Date(now - ageHours * HOUR), new Date(now - ageHours * HOUR - 0.25));
  };
  const program = (rel, body) => { put(rel, `#!/bin/sh\n${body}\n`); fs.chmodSync(at(rel), 0o755); };
  // Off the hour, so an age or an expiry never falls on a boundary between the two runs.
  const ago = (hours) => now - hours * HOUR - 7 * 60e3;
  const iso = (ms) => new Date(ms).toISOString();
  const jwt = (claims) => ['{"alg":"none"}', JSON.stringify(claims)].map((s) => Buffer.from(s).toString('base64url')).concat('sig').join('.');
  const some = (value, p = 0.8) => (r.chance(p) ? value : undefined);
  const email = (who) => `${who}@example.test`;

  execFileSync('git', ['init', '-q', at('.agents/.system')]);
  fs.mkdirSync(at('bin'), { recursive: true });
  fs.symlinkSync(process.execPath, at('bin/node'));
  for (const name of ['security', 'secret-tool']) program(`bin/${name}`, `exit ${r.pick([0, 1])}`);

  /** Writes a login of `agent` under `base` and returns its identity key and address. */
  const signIn = (agent, base, who) => {
    const file = path.join(base, LOGIN[agent]);
    const org = `org-${r.pick(['one', 'two'])}`;
    const key = (...parts) => `${agent}:${parts.map(([k, v]) => `${k}=${v}`).join(':')}`;
    if (agent === 'claude') {
      const bare = r.chance(0.1);
      put(file, {
        oauthAccount: {
          emailAddress: email(who), accountUuid: bare ? undefined : `acct-${who}`, organizationUuid: bare ? undefined : org,
          organizationType: some(r.pick(['claude_max', 'claude_pro', 'claude_team', 'claude_enterprise', 'other_kind'])),
          organizationName: some(r.pick(['Example Org', ''])), billingType: some(r.pick(['stripe_subscription', 'invoice'])),
        },
        overageCreditGrantCache: some({ [org]: { info: { available: r.chance(0.8), amount_minor_units: r.pick([0, 1250, 10000]), currency: some(r.pick(['EUR', ''])) } } }, 0.4),
      }, r.int(1, 90));
      if (r.chance(0.5)) put(path.join(base, '.claude/.oauth_token'), r.pick(['sk-ant-oat01-invented', 'sk-ant-invented', 'invented', '']), r.int(30, 5000));
      if (r.chance(0.6)) put(path.join(base, '.claude/.credentials.json'), r.pick([{ claudeAiOauth: { accessToken: 'invented' } }, { claudeAiOauth: { accessToken: '' } }, {}]), r.int(30, 5000));
      return [key(['account', `acct-${who}`], ['org', org]), email(who), key(['org', org])];
    }
    if (agent === 'codex') {
      const auth = {
        chatgpt_account_id: `acct-${who}`, chatgpt_user_id: some(`user-${who}`), user_id: `old-${who}`, organizations: some([{ id: org }], 0.5),
        chatgpt_plan_type: some(r.pick(['plus', 'pro', 'team'])), chatgpt_subscription_active_until: some(iso(ago(r.pick([-400, 400]))), 0.7),
      };
      put(file, { tokens: { [r.pick(['id_token', 'access_token'])]: jwt({ email: some(email(who), 0.95), 'https://api.openai.com/auth': auth }) } }, r.int(1, 90));
      const parts = [['account', `acct-${who}`], ['user', auth.chatgpt_user_id ?? auth.user_id]];
      if (auth.organizations) parts.push(['org', org]);
      return [key(...parts), email(who), key(...parts)];
    }
    if (agent === 'cursor') {
      put(file, r.chance(0.9) ? { accessToken: 'invented' } : {});
      put(path.join(base, '.cursor/cli-config.json'), { authInfo: { email: some(email(who)), authId: some(`auth0|${who}`), userId: r.int(100, 999) } });
      return [key(['user', `auth0|${who}`]), email(who)];
    }
    if (agent === 'grok') {
      const row = (w, days) => ({ refresh_token: 'invented', email: some(email(w)), user_id: some(`user-${w}`), principal_id: `principal-${w}`, team_id: some('team', 0.4), create_time: iso(ago(days * 24)) });
      put(file, r.chance(0.3) ? row(who, 3) : { a: row('older', 90), b: row(who, 3) });
      return [key(['user', `user-${who}`]), email(who)];
    }
    if (agent === 'antigravity') {
      const byAddress = r.chance(0.6);
      put(file, { token: { refresh_token: r.pick(['invented', jwt({ sub: `sub-${who}` })]) }, id_token_email: byAddress ? email(who) : undefined });
      return [key(['email', email(who).toLowerCase()]), email(who)];
    }
    if (agent === 'kimi') {
      put(file, { access_token: jwt({ [r.pick(['user_id', 'sub'])]: `kimi-${who}` }) });
      return [key(['user', `kimi-${who}`]), undefined];
    }
    if (agent === 'droid') {
      const secret = crypto.createHash('sha256').update(who).digest();
      const iv = Buffer.alloc(r.pick([12, 16]), seed);
      const seal = crypto.createCipheriv('aes-256-gcm', secret, iv);
      const body = Buffer.concat([seal.update(JSON.stringify({ access_token: jwt({ email: email(who), org_id: some(org) }), active_organization_id: 'org-active' })), seal.final()]);
      put(file, [iv, seal.getAuthTag(), body].map((b) => b.toString('base64')).join(':'));
      if (r.chance(0.8)) put(path.join(base, '.factory/auth.v2.key'), secret.toString('base64'));
      return [key(['org', org]), email(who)];
    }
    if (agent === 'opencode') {
      const logins = { anthropic: { type: 'api', key: 'invented' }, openai: { type: 'oauth', access: jwt({ 'https://api.openai.com/profile': { email: email(who) }, 'https://api.openai.com/auth': { chatgpt_plan_type: 'plus' } }), refresh: 'invented' }, empty: { type: 'api', key: '' } };
      const kept = Object.fromEntries(Object.entries(logins).filter(() => r.chance(0.7)));
      if (r.chance(0.5) || !SQLITE) put(file, kept);
      else {
        fs.mkdirSync(path.dirname(at(file)), { recursive: true });
        const db = new DatabaseSync(path.join(path.dirname(at(file)), 'opencode.db'));
        db.exec('CREATE TABLE credential (integration_id TEXT, value TEXT, active INTEGER)');
        for (const [name, login] of Object.entries(kept)) db.prepare('INSERT INTO credential VALUES (?, ?, ?)').run(name, JSON.stringify(login), r.pick([1, 1, 0, null]));
        db.close();
      }
      return [key(['providers', Object.keys(kept).sort().join(',')]), undefined];
    }
    put(file, r.pick([{ access_token: 'invented', user: { email: email(who) } }, { a: { api_key: 'invented' } }, {}]));
    return [key(['email', email(who)]), email(who)];
  };

  const meta = { agents: {}, isolatedAgents: {}, run: { defaults: {} }, accounts: { native: {}, defaults: {} } };
  const device = { config: { role: r.pick(['personal', 'desktop', 'worker', undefined]) }, accounts: { native: {}, homes: {}, slots: {} } };
  const usage = {};
  const checks = {};
  const lastActive = {};
  const models = { schema: 5, entries: {} };
  const fleet = [];
  const usageKeys = [];

  const check = (key) => {
    if (r.chance(0.35)) return;
    checks[key] = {
      verdict: r.pick(['live', 'live', 'revoked', 'expired', 'rate_limited', 'unverified', 'unconfigured', 'error']), checkedAt: ago(r.pick([0, 0, 5, 40])),
      detail: some(r.pick(['HTTP 401', 'invented detail'])), runOkAt: some(ago(r.pick([1, 60])), 0.3),
    };
  };

  for (const agent of Object.keys(CONFIG)) {
    if (!r.chance(agent === 'claude' || agent === 'codex' ? 0.9 : 0.55)) continue;
    // One each for the harnesses with a shared binary: TypeScript's `view` first folds several into one.
    const labels = [...new Set(Array.from({ length: agent === 'droid' || agent === 'muse' ? 1 : r.int(1, 3) }, () => r.pick(['main', '1.2.3', '1.10.0', '2.0.0-1', '2.0.0-2', '2026.08.04'])))];
    const found = [];
    for (const label of labels) {
      const root = `.agents/.history/versions/${agent}/${label}`;
      const base = `${root}/home`;
      fs.mkdirSync(at(base), { recursive: true });
      const release = r.pick(['1.2.3', '3.4.5']);
      if (agent === 'grok') { put(`${base}/.grok/downloads/grok-${release}-x`, ''); fs.truncateSync(at(`${base}/.grok/downloads/grok-${release}-x`), 1200000); fs.chmodSync(at(`${base}/.grok/downloads/grok-${release}-x`), 0o755); }
      else if (PACKAGE[agent]) {
        const [name, bin] = PACKAGE[agent];
        put(`${root}/node_modules/${name}/package.json`, { name, version: release, bin: agent === 'claude' ? { claude: 'bin/claude.exe' } : { [bin]: 'cli.js' } });
        if (r.chance(0.95)) program(`${root}/node_modules/${name}/${agent === 'claude' ? 'bin/claude.exe' : 'cli.js'}`, 'exit 1');
        program(`${root}/node_modules/.bin/${bin}`, 'exit 1');
      } else if (COMMAND[agent]) program(`${root}/node_modules/.bin/${COMMAND[agent]}`, 'exit 1');
      else program(`.local/bin/${agent}`, `echo "${agent} ${release}"`);
      if (r.chance(0.98)) {
        const when = iso(ago(900));
        put(`${root}/installation.json`, { schema: 1, id: `inst-${agent}-${label}`, agent, label, releaseVersion: release, createdAt: when, updatedAt: when, history: [{ releaseVersion: release, installedAt: when }], updatePolicy: some(r.pick(['latest', 'pinned'])) });
      }
      if (r.chance(0.15)) put(`${root}/.isolated`, '');
      if (LOGIN[agent] && r.chance(0.8)) { found.push([label, ...signIn(agent, base, r.pick(PEOPLE))]); }
      if (SESSIONS[agent] && r.chance(0.6)) put(`${base}/${SESSIONS[agent]}`, '{}\n', r.int(1, 300));
      if (SESSIONS[agent] && r.chance(0.2)) lastActive[`${agent}:${at(base)}`] = { computedAt: now - r.pick([10e3, HOUR]), mtimeMs: r.pick([ago(3), null]) };
      if (r.chance(0.3)) meta.run.defaults[`${agent}:${label}`] = { model: `${agent}-pinned` };
      else if (r.chance(0.5)) put(agent === 'opencode' ? `${base}/.config/opencode/opencode.jsonc` : `${base}/${CONFIG[agent]}/settings.json`, agent === 'opencode' ? '{ // invented\n "model": "a/b" /* c */ }' : { model: r.pick(['sonnet', 'opus', 'claude-haiku-4-5']) });
      else if (agent === 'claude' && fs.existsSync(at(`${root}/node_modules/@anthropic-ai/claude-code/bin/claude.exe`))) {
        const source = at(`${root}/node_modules/@anthropic-ai/claude-code/bin/claude.exe`);
        const list = r.pick([[{ id: 'opus' }, { id: 'sonnet', isDefault: true }], [{ id: 'opus' }], []]);
        models.entries[`${agent}@${label}`] = { sourcePath: source, mtime: fs.statSync(source).mtimeMs, attemptedAt: ago(1), catalog: { agent, version: label, source: 'bundle', sourcePath: source, models: list, aliases: {} } };
      } else meta.run.defaults[`${agent}:*`] = { model: `${agent}-any` };
      check(`alder:${agent}:${label}`);
    }
    if (r.chance(0.8)) meta.agents[agent] = r.pick(labels);
    if (r.chance(0.2)) meta.isolatedAgents[agent] = r.pick(labels);
    if (r.chance(0.5) && !fs.existsSync(at(CONFIG[agent]))) {
      const target = at(`.agents/.history/versions/${agent}/${r.pick(labels)}/home/${CONFIG[agent]}`);
      fs.mkdirSync(target, { recursive: true });
      fs.mkdirSync(path.dirname(at(CONFIG[agent])), { recursive: true });
      fs.symlinkSync(target, at(CONFIG[agent]));
    } else if (LOGIN[agent] && r.chance(0.3)) signIn(agent, '', r.pick(PEOPLE));

    for (const [label, key, address, usageKey] of found) {
      usageKeys.push(usageKey ?? key);
      if (!r.chance(0.6)) continue;
      const id = `native-${agent}-${label}`;
      const account = {
        id, agent, name: some(r.pick(['work', 'home', address ?? 'side', `${agent}-a_b`]), 0.9), identityKey: key, identityLabel: some(address), createdAt: iso(ago(700)),
        provisioning: some(r.pick(['portable', 'per-device']), 0.5), pausedAt: some(iso(ago(9)), 0.1),
      };
      (r.chance(0.8) ? meta : device).accounts.native[id] = account;
      if (r.chance(0.2)) meta.accounts.defaults[agent] = r.pick([id, account.name ?? id]);
      if (r.chance(0.3)) device.accounts.homes[id] = r.pick(labels);
      if (r.chance(0.35)) {
        const slot = `.agents/.history/accounts/${agent}/${id}`;
        fs.mkdirSync(at(slot), { recursive: true });
        if (r.chance(0.8)) signIn(agent, slot, r.pick(PEOPLE));
        device.accounts.slots[id] = { slotDir: r.chance(0.9) ? at(slot) : at(`${slot}-gone`), authMode: r.pick(['native', 'durable', 'per-device']), verdict: r.pick(['live', 'live', 'revoked', 'unverified', 'missing', 'unconfigured']), checkedAt: some(iso(ago(r.pick([0, 9])))) };
        check(`alder:${agent}:slot:${id}`);
      }
      for (const box of ['birch', 'cedar', 'alder']) {
        if (r.chance(0.3)) fleet.push([box, { harness: agent, accountId: id, identityLabel: some(address), authMode: r.pick(['native', 'durable', 'per-device', 'other']), verdict: r.pick(['live', 'expired', 'revoked', 'rate_limited', 'unverified', 'no_evidence', 'missing', 'other']), checkedAt: some(iso(ago(r.int(0, 50)))) }]);
      }
    }
  }

  for (const key of usageKeys) {
    if (r.chance(0.3)) continue;
    const window = (name, label, minutes) => ({ key: name, label, shortLabel: some(label.slice(0, 1)), usedPercent: r.pick([0, 12.5, 49.5, 99.6, 100, 100]), resetsAt: some(iso(ago(r.pick([-3, -90, 5])))), windowMinutes: some(minutes, 0.5) });
    const refusals = Object.fromEntries(['sonnet', 'opus', 'haiku'].filter(() => r.chance(0.4)).map((m) => [m, { resetsAt: some(iso(ago(r.pick([-4, 4])))), notedAt: iso(ago(1)) }]));
    usage[key] = {
      capturedAt: some(iso(ago(r.pick([0, 2, 30]))), 0.9), windows: [window('session', 'Current session', 300), window('week', 'Current week', 10080), window('sonnet_week', 'Sonnet week', 10080)].filter(() => r.chance(0.7)),
      plan: some(r.pick(['Max 20x', 'Pro', null])), refreshHint: some('invented hint', 0.2),
      unavailable: some(r.pick([{ reason: 'out_of_credits', notedAt: iso(ago(r.pick([0, 3]))) }, { reason: 'session_limit', resetsAt: iso(ago(r.pick([-2, 2]))) }]), 0.3),
      freshnessSource: some(r.pick(['fleet', 'local']), 0.3), pollerDevice: some('birch', 0.3),
    };
    for (const holder of [key, ...Object.keys({ ...meta.accounts.native, ...device.accounts.native }).map((id) => `account:${id}`)]) if (r.chance(0.2)) usage[holder] = { ...usage[holder], windows: usage[holder]?.windows ?? [], modelRefusals: refusals };
  }

  for (const name of ['fast-one', 'deep_two', 'bad name']) {
    if (!r.chance(0.4)) continue;
    const env = { [r.pick(['ANTHROPIC_MODEL', 'OPENAI_MODEL', 'X_MODEL', 'OTHER'])]: 'invented-model', OPENAI_API_KEY: some(r.pick(['short', 'a-longer-invented-value', jwt({ email: 'ada@example.test' })]), 0.5) };
    put(`.agents/profiles/${name}.yml`, { name: some(name), host: { agent: r.pick(['claude', 'codex']), version: some('1.2.3', 0.4) }, provider: some(r.pick(['deepseek', 'openrouter'])), env, description: some('Invented', 0.4) });
  }

  if (r.chance(0.8)) {
    const bundles = Object.entries({ 'team-key': ['openrouter', 'api-key'], 'Alt.key': ['anthropic', 'setup-token'], 'z-proxy': ['litellm', 'bearer-token'] }).filter(() => r.chance(0.6))
      .map(([name, [provider, auth]]) => ({ name, vars: { ACCOUNT_ID: r.pick([`id-${name}`, { value: `id-${name}` }]), PROVIDER: provider, AUTH_TYPE: auth, [auth === 'api-key' ? 'API_KEY' : 'TOKEN']: 'keychain:invented' } }));
    if (bundles.length && r.chance(0.3)) meta.accounts.defaults.claude = bundles[0].name;
    bundles.push({ name: 'plain', vars: { SOMETHING: 'keychain:x' } });
    const mode = r.pick(['ok', 'ok', 'ok', 'ok', 'old', 'noise', 'refuses']);
    put('bin/secrets', `#!/usr/bin/env node
const fs = require('fs'); const q = JSON.parse(fs.readFileSync(3, 'utf8')); const mode = ${JSON.stringify(mode)};
const result = q.op === 'bundles.listBundles' ? ${JSON.stringify(bundles)} : !q.args[0].includes('Alt');
const answer = { v: mode === 'old' ? 3 : 2, id: q.id, engine: { contract: 1, version: '9.9.9' }, ok: mode !== 'refuses', result, error: { code: 'LOCKED', message: 'invented refusal' } };
fs.writeSync(4, mode === 'noise' ? 'not json' : JSON.stringify(answer));
`);
    fs.chmodSync(at('bin/secrets'), 0o755);
  }

  put('.agents/agents.yaml', meta);
  put('.agents/devices/alder/agents.yaml', device);
  put('.agents/.cache/claude-usage.json', usage);
  put('.agents/.cache/.auth-health.json', { version: 1, entries: checks });
  put('.agents/.cache/last-active.json', lastActive);
  put('.agents/.cache/.models-cache.json', models);
  for (const box of ['birch', 'cedar', 'alder']) {
    const rows = fleet.filter((f) => f[0] === box).map((f) => f[1]);
    if (rows.length) put(`.agents/devices/${box}/daemon-state.json`, { version: r.chance(0.95) ? 1 : 2, device: box, accounts: { rows } });
  }
}

/** Every file under `dir` with its size, time and target, to show that nothing was written. */
function listing(dir) {
  return fs.readdirSync(dir, { recursive: true }).sort().map((name) => { const s = fs.lstatSync(path.join(dir, name)); return `${name} ${s.size} ${s.mtimeMs} ${s.mode}`; }).join('\n');
}

function differences(a, b, at = '$', out = []) {
  if (JSON.stringify(a) === JSON.stringify(b)) return out;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) out.push(`${at}: ${JSON.stringify(a)} | ${JSON.stringify(b)}`);
  else {
    if (Object.keys(a).join() !== Object.keys(b).join()) out.push(`${at}: keys ${Object.keys(a)} | ${Object.keys(b)}`);
    for (const key of Object.keys(a)) if (key in b) differences(a[key], b[key], `${at}.${key}`, out);
  }
  return out;
}

const tally = { same: 0, 'same but for stderr': 0, differs: 0, 'not ported': 0 };
let bytes = 0;
for (let seed = Number(first); seed < Number(first) + Number(homes); seed++) {
  const home = fs.mkdtempSync('/tmp/bv');
  build(home, seed);
  const env = { HOME: home, PATH: `${home}/bin:/usr/bin:/bin`, TZ: 'America/Los_Angeles', AGENTS_SYNC_MACHINE_ID: 'alder', AGENTS_SKIP_MIGRATION: '1' };
  const run = (command) => { const [file, ...args] = command.split(' '); const got = spawnSync(file, [...args, 'view', '--json'], { env, cwd: home, encoding: 'utf8', maxBuffer: 1 << 28 }); return [got.stdout, got.stderr, got.status]; };
  const before = listing(home);
  const ours = run(blood);
  const wrote = listing(home) !== before;
  const theirs = run(ts);
  const agrees = ours[0] === theirs[0] && ours[2] === theirs[2] && !wrote;
  const verdict = ours[2] === 3 ? 'not ported' : !agrees ? 'differs' : ours[1] === theirs[1] ? 'same' : 'same but for stderr';
  tally[verdict]++;
  bytes += theirs[0].length;
  if (verdict !== 'same') {
    console.log(`${verdict}: seed ${seed}${wrote ? ' (Blood wrote to the home)' : ''}`);
    if (ours[2] !== theirs[2] || ours[1] !== theirs[1]) console.log(`  exit ${theirs[2]} | ${ours[2]}\n  stderr ${JSON.stringify(theirs[1].slice(0, 300))}\n       | ${JSON.stringify(ours[1].slice(0, 300))}`);
    if (theirs[0] && ours[0]) for (const line of differences(JSON.parse(theirs[0]), JSON.parse(ours[0])).slice(0, 12)) console.log(`  ${line}`);
  }
  fs.rmSync(home, { recursive: true, maxRetries: 20, retryDelay: 100 });
}
if (!SQLITE) console.log('sqlite3 is not installed: no home had a SQLite login store');
console.log(`${Object.entries(tally).map(([k, v]) => `${v} ${k}`).join(', ')} (${bytes} bytes compared)`);
process.exit(tally.differs ? 1 : 0);
