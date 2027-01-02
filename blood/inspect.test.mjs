import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const full = process.argv.includes('--full');
const [binary, home, typescript] = process.argv.slice(2).filter((a) => a !== '--full');
if (!binary || !home || !typescript) {
  console.error('usage: inspect.test.mjs <binary, or typescript to check only the saved lists> <home> <typescript command> [--full]');
  process.exit(2);
}

function put(rel, text, mode) {
  const file = join(home, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof text === 'string' ? text : `${JSON.stringify(text, null, 2)}\n`);
  if (mode) chmodSync(file, mode);
}

const PACKAGES = {
  claude: ['@anthropic-ai/claude-code', 'claude'], codex: ['@openai/codex', 'codex'], opencode: ['@opencode/cli', 'opencode'],
  openclaw: ['openclaw', 'openclaw'], copilot: ['@github/copilot', 'copilot'], amp: ['@sourcegraph/amp', 'amp'],
  kimi: ['@moonshot-ai/kimi-code', 'kimi'], cursor: [null, 'cursor-agent'], goose: [null, 'goose'],
  antigravity: [null, 'agy'], hermes: [null, 'hermes'], droid: [null, 'droid'],
};

function install(agent, label, release, linked = true) {
  const [pkg, command] = PACKAGES[agent];
  const root = `.agents/.history/versions/${agent}/${label}`;
  if (pkg) {
    put(`${root}/node_modules/${pkg}/package.json`, { name: pkg, version: release ?? label, bin: { [command]: 'cli.js' } });
    put(`${root}/node_modules/${pkg}/cli.js`, '', 0o755);
    if (linked) {
      mkdirSync(join(home, root, 'node_modules/.bin'), { recursive: true });
      symlinkSync(`../${pkg}/cli.js`, join(home, root, 'node_modules/.bin', command));
    }
  } else {
    put(`${root}/node_modules/.bin/${command}`, '', 0o755);
  }
  mkdirSync(join(home, root, 'home'), { recursive: true });
  put(`${root}/installation.json`, { schema: 1, id: `${agent}-${label}`, agent, label, releaseVersion: release ?? label,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', history: [{ at: '2026-01-01T00:00:00.000Z' }] });
}

function build() {
  for (const dir of ['.agents', '.agents/.system']) {
    mkdirSync(join(home, dir), { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main', join(home, dir)]);
  }
  for (const dir of ['.history/runs', '.history/versions', '.cache/packages', '.cache/shims',
    '.system/commands', '.system/hooks', '.system/skills', '.system/rules', '.system/permissions', '.system/subagents']) {
    mkdirSync(join(home, '.agents', dir), { recursive: true });
  }
  chmodSync(join(home, '.agents'), 0o700);
  chmodSync(join(home, '.agents/.system'), 0o700);
  put('.agents/agents.yaml', [
    'agents:', '  claude: 2.1.100', '  codex: 0.130.0', '  goose: 1.40.0', '  copilot: 0.0.300', '  hermes: 0.12.0', '  opencode: 1.2.0',
    '  cursor: 2026.1.1', '  antigravity: 1.0.10', '  droid: 0.30.0',
    'extraRepos:', '  extra:', '    enabled: true', '    url: https://example.test/extra.git', '  off:', '    enabled: false', '    url: https://example.test/off.git',
    'isolatedAgents:', '  kimi: 0.30.0', '  hermes: 0.10.0',
    'run:', '  claude:', '    strategy: balanced', '  amp:', '    strategy: "two\\nlines"',
    '  defaults:', '    "claude:*":', '      model: example-model', '      mode: auto', '    "codex:*":', '      mode: FULL',
    '    "goose:*":', '      effort: auto',
    '    "opencode:1.2.0":', '      mode: plan', '      effort: high',
    '',
  ].join('\n'));
  install('claude', '2.1.100');
  install('claude', '2.1.99');
  install('codex', '0.130.0');
  install('codex', '0.115.0');
  install('codex', 'work', '0.140.0');
  install('opencode', '1.2.0');
  install('opencode', '0.3.0');
  install('openclaw', '2026.1.5');
  install('openclaw', '2026.2.1');
  install('copilot', '0.0.300');
  install('copilot', '0.0.400');
  rmSync(join(home, '.agents/.history/versions/copilot/0.0.300/node_modules/.bin/copilot'));
  symlinkSync('../@github/copilot/missing.js', join(home, '.agents/.history/versions/copilot/0.0.300/node_modules/.bin/copilot'));
  install('amp', '0.1.0');
  install('amp', '0.2.0', undefined, false);
  install('kimi', '0.28.0');
  install('kimi', '0.30.0');
  put('.agents/.history/versions/kimi/0.30.0/.isolated', '2026-01-01T00:00:00.000Z\n');
  install('cursor', '2026.1.1');
  install('cursor', '2026.2.0');
  install('goose', '1.40.0');
  install('goose', '1.20.0');
  install('antigravity', '1.0.10');
  install('antigravity', '1.0.20');
  install('droid', '0.30.0');
  install('hermes', '0.12.0');
  install('hermes', '0.10.0');
  install('hermes', '0.9.0');
  rmSync(join(home, '.agents/.history/versions/hermes/0.9.0/node_modules/.bin/hermes'));
  symlinkSync('missing', join(home, '.agents/.history/versions/hermes/0.9.0/node_modules/.bin/hermes'));
  put('.agents/.cache/shims/claude', '#!/bin/sh\n', 0o755);
  symlinkSync(join(home, '.agents/.cache/shims/missing'), join(home, '.agents/.cache/shims/codex'));
  symlinkSync(join(home, '.agents/.history/versions/claude/2.1.100/home'), join(home, '.claude'));
  symlinkSync('/srv/elsewhere\nsecond line', join(home, '.codex'));
  put('work/app/agents.yaml', 'agents:\n  opencode: 0.3.0\n');
  const nbsp = '\u00a0';
  put('.agents/rules/zeta.md', '---\ndescription: "  Zeta rule from frontmatter  "\n---\n# ignored\n');
  put('.agents/rules/alpha.md', '\n\n##   Alpha heading\nbody\n');
  put('.agents/rules/README.md', 'Readme counts as a rule\n');
  put('.agents/rules/Mid.yaml', 'name: mid\n');
  put('.agents/rules/.hidden.md', 'hidden\n');
  put('.agents/rules/dup.md', 'user dup\n');
  put('.agents/rules/folder/rule.md', `Folder rule${nbsp}\n`);
  put('.agents/rules/\u00e9clair.md', 'accented name\n');
  put('.agents/rules/both.md.yaml', '---\ndescription: not md\n---\nafter frontmatter\n');
  symlinkSync(join(home, 'missing.md'), join(home, '.agents/rules/broken.md'));
  put('.agents/.system/rules/dup.md', 'system dup\n');
  put('.agents/.system/rules/sys.md', '---\nname: sys\n---\n\nAfter the frontmatter\n');
  put('.agents/.system/rules/list.md', '---\n- a\n- b\n---\nlist frontmatter\n');
  put('.agents/.system/rules/num.md', '---\ndescription: 42\n---\nnumber description\n');
  put('.agents/subagents/README.md', 'skipped\n');
  put('.agents/subagents/reviewer/AGENT.md', `---\ndescription: Reviews code${nbsp}\n---\n`);
  put('.agents/subagents/helper.md', '\ufeffHelper with a byte order mark\n');
  put('.agents/subagents/agents/README.md', '# A directory named agents is kept\n');
  put('.agents-extra/rules/ext.md', 'From the extra repo\n');
  put('.agents-extra/rules/dup.md', 'extra dup\n');
  put('.agents-off/rules/off.md', 'disabled repo\n');
  put('work/app/.agents/rules/proj.md', 'Project rule\n');
  put('work/app/.agents/rules/dup.md', 'project dup\n');
  put('work/app/.agents/memory/proj-fact.md', 'A project fact\n');
  put('.agents/memory/b-fact.md', '# Title\n\n  First line here  \n');
  put('.agents/memory/A-fact.md', `${'x'.repeat(90)}\n`);
  put('.agents/memory/MEMORY.md', 'index\n');
  put('.agents/memory/empty.md', '');
  put('.agents/memory/notes.txt', 'not a fact\n');
  put('.agents/memory/front.md', '---\nname: f\n---\n');
  put('.agents/memory/upper.MD', 'upper case extension\n');
  put('.agents/memory/gemini.md', 'index\n');
  put('.agents/memory/eighty.md', `${'y'.repeat(80)}\n`);
  put('.agents/memory/eighty-one.md', `${'z'.repeat(81)}\n`);
  put('.agents/subagents/GEMINI.md', 'skipped\n');
  put('.agents/subagents/markers/README.md', 'the readme\n');
  put('.agents/subagents/markers/AGENT.md', 'the agent file\n');
  put('.agents/subagents/markers/SKILL.md', 'the skill file\n');
  put('.agents/rules/short.yml', 'name: short\n');
  put('.agents/rules/markers/README.md', 'the readme\n');
  put('.agents/rules/markers/rule.md', 'the rule file\n');
  for (const [name, space] of Object.entries({ formfeed: '\f', tab: '\v', ogham: '\u1680', quad: '\u2000', hair: '\u200a',
    line: '\u2028', paragraph: '\u2029', narrow: '\u202f', math: '\u205f', ideographic: '\u3000', zero: '\u200b', nel: '\u0085' })) {
    put(`.agents/rules/space-${name}.md`, `${space}spaced${space}\n`);
  }
  put('.agents/rules/size-limit.md', 'read'.padEnd(65536, '\n'));
  put('.agents/rules/size-over.md', 'not read'.padEnd(65537, '\n'));
  const front = '---\ndescription: found\nfill: ';
  put('.agents/rules/front-limit.md', `${front.padEnd(4092, 'x')}\n---\nafter\n`);
  put('.agents/rules/front-over.md', `${front.padEnd(4093, 'x')}\n---\nafter\n`);
  mkdirSync(join(home, '.agents/memory/dir.md'), { recursive: true });
  put('.agents/.system/memory/b-fact.md', 'system copy\n');
  put('.agents/.system/memory/c-fact.md', 'System fact\n');
  mkdirSync(join(home, 'work/app/src'), { recursive: true });
  put('.agents/skills/alpha/SKILL.md', '---\ndescription: "Reads the alpha files and reports. Triggers on alpha, beta"\n---\n');
  put('.agents/skills/long/SKILL.md', `---\ndescription: "This first sentence runs well past forty units. (Second part.) More"\n---\n${'x'.repeat(2000)}\n`);
  put('.agents/skills/short/SKILL.md', '---\ndescription: "Short one.  Next\\twords   here  use this skill WHEN asked"\n---\n');
  put('.agents/skills/nbsp/SKILL.md', `---\ndescription: "Triggers onward${nbsp}and\\nmore lines. Then"\n---\n`);
  put('.agents/skills/README.md', 'a doc, skipped\n');
  put('.agents/skills/__pycache__/x.pyc', 'cache');
  put('.agents/skills/node_modules/x/index.js', '');
  put('.agents/skills/tool.toml', 'name = "tool"\n');
  symlinkSync(join(home, '.agents/skills/alpha'), join(home, '.agents/skills/linked'));
  writeFileSync(join(home, '.agents/skills/big.json'), '');
  truncateSync(join(home, '.agents/skills/big.json'), 3 * 1024 * 1024 + 300);
  put('.agents/skills/kb.md', 'k'.repeat(10 * 1024 - 40));
  put('.agents/skills/README', 'no extension, still a doc\n');
  put('.agents/skills/a-skill-name-past-the-cap/SKILL.md', 'Long name\n');
  put('.agents/.system/commands/go.md', '---\ndescription: Go somewhere\n---\n');
  put('.agents/.system/commands/AGENTS.md', 'skipped\n');
  put('work/lone/rules/subrules/inner.md', '# Inner rule\n');
  put('work/lone/rules/subrules/README.md', 'Kept for rules\n');
  put('.agents/.system/memory/README.md', 'an index\n');
  put('.agents/.system/memory/notes.json', '{}\n');
  put('.agents-extra/commands/scout.md', 'Scouts ahead\n');
  put('work/app/.agents/commands/ship.md', 'Ships it\n');
  mkdirSync(join(home, 'work/bare/.git'), { recursive: true });
  put('work/rich/.agents/agents.yaml', ['agents:', '  claude: 2.1.100', '  codex: "0.130.0"', '  goose: 1.40.0', '  opencode: 1.2.0', 'run:', '  claude:', '    strategy: balanced', '  codex: {}',
    'hooks:', '  guard:', '    script: hooks/guard.sh', '    events: [PreToolUse, Stop]', '    matcher: Bash', '    cache: 5m-bg',
    '    matches:', '      git_dirty: true', '      prompt_contains: "a prompt fragment longer than the cut"', '      cwd_includes: [src, lib]',
    '  late:', '    script: ./hooks/late.py', '    events: SessionStart', '    matches: { tool_name: [Edit, Write] }', '    cache: { ttl: 1h }', ''].join('\n'));
  put('work/rich/.agents/hooks/guard.sh', '#!/bin/sh\n', 0o755);
  put('work/rich/.agents/hooks/late.py', 'print()\n');
  for (const n of ['h1', 'h2', 'h3']) put(`work/rich/.agents/hooks/${n}.sh`, '#!/bin/sh\n');
  put('work/rich/.agents/hooks/loose', '#!/bin/sh\n', 0o755);
  put('work/rich/.agents/hooks/notes.md', 'not a hook\n', 0o755);
  put('work/rich/.agents/hooks/tool/run.sh', '#!/bin/sh\n');
  put('work/rich/.agents/hooks/tool/README.md', 'docs\n');
  put('work/rich/.agents/plugins/kit/.claude-plugin/plugin.json', { name: 'kit', version: '1.2.0' });
  put('work/rich/.agents/plugins/kit/skills/one/SKILL.md', 'one\n');
  put('work/rich/.agents/plugins/kit/commands/c.md', 'c\n');
  put('work/rich/.agents/plugins/kit/hooks/hooks.json', { hooks: { Stop: [], PreToolUse: [] } });
  put('work/rich/.agents/plugins/kit/settings.json', { env: {} });
  put('work/rich/.agents/plugins/bare/.claude-plugin/plugin.json', { name: 'bare', version: 2 });
  put('work/rich/.agents/permissions/groups/web.yaml', 'name: web-tools\nallow: []\n');
  put('work/rich/.agents/permissions/groups/shell.yml', 'allow: []\n');
  put('work/rich/.agents/skills/s1/SKILL.md', 'Skill one\n');
  put('work/rich/.agents/clis/gh.yaml', 'name: gh\n');
  const rich = join(home, 'work/rich/.agents');
  const g = (...a) => execFileSync('git', ['-C', rich, '-c', 'user.name=t', '-c', 'user.email=t@example.test', ...a],
    { env: { ...process.env, GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z', GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z' } });
  g('init', '-q', '-b', 'main'); g('add', '-A'); g('commit', '-qm', 'first');
  g('branch', 'base'); put('work/rich/.agents/skills/s2.md', 'Skill two\n'); g('add', '-A'); g('commit', '-qm', 'a second commit whose subject runs long enough to be cut at a narrow width');
  g('remote', 'add', 'origin', 'https://example.test/rich.git'); g('config', 'branch.main.remote', '.'); g('config', 'branch.main.merge', 'refs/heads/base');
  for (const n of ['d1', 'd2', 'd3', 'd4', 'd5']) put(`work/rich/.agents/${n}.txt`, 'dirty\n');
  put('work/mcpy/.agents/mcp/server.yaml', 'command: x\n');
  put('work/lone/hooks.yaml', 'hooks: {}\n');
  put('work/lone/skills/x.md', 'x\n');
}

if (binary !== 'typescript') {
  const { version } = JSON.parse(readFileSync(join(dirname(binary), '../../package.json'), 'utf8'));
  put('.agents/.cache/startup-stamp.json', { version, at: Date.now(), healed: true });
}

const bin = mkdtempSync(join(tmpdir(), 'inspect-path-'));
for (const tool of ['node', 'bun', 'git']) {
  const found = execFileSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).trim();
  symlinkSync(found, join(bin, tool));
}
const env = (extra = {}) => ({
  PATH: `${bin}:/usr/bin:/bin`, HOME: home, AGENTS_SYNC_MACHINE_ID: 'alder', AGENTS_CLI_DISABLE_AUTO_UPDATE: '1',
  AGENTS_DISABLE_EVENT_LOG: '1', AGENTS_DISABLE_PERF: '1', COLUMNS: '120', NODE_COMPILE_CACHE: join(bin, 'compile-cache'), ...extra,
});
const TERMINAL = fileURLToPath(new URL('terminal.py', import.meta.url));
const run = (command, args, { extra, dir = '', terminal = false, typing = false } = {}) => new Promise((resolve) => {
  const [file, ...head] = command.split(' ');
  const argv = terminal ? ['python3', [TERMINAL, typing ? 'tty' : 'null', file, ...head, ...args]] : [file, [...head, ...args]];
  const ptyEnv = terminal ? { PATH: `${join(home, '.agents/.cache/shims')}:${bin}:/usr/bin:/bin`, TERM: 'xterm-256color' } : {};
  const child = spawn(argv[0], argv[1], { cwd: join(home, dir), env: env({ ...ptyEnv, ...extra }), stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (d) => { stdout += d; });
  child.stderr.setEncoding('utf8').on('data', (d) => { stderr += d; });
  child.on('close', (code, signal) => resolve([stdout, stderr, code ?? signal]));
});

async function pool(jobs, size) {
  const results = new Array(jobs.length);
  let next = 0;
  await Promise.all(Array.from({ length: size }, async () => {
    while (next < jobs.length) {
      const i = next++;
      results[i] = await jobs[i]();
    }
  }));
  return results;
}

build();
const TARGETS = ['claude', 'claude@2.1.99', 'claude@oldest', 'claude@default', 'codex', 'codex@0.115.0', 'codex@work',
  'opencode@0.3.0', 'copilot', 'copilot@0.0.300', 'copilot@0.0.400', 'cursor@2026.2.0', 'antigravity@1.0.20', 'amp@0.1.0', 'amp@latest', 'kimi', 'kimi@0.28.0', 'kimi@pinned', 'cursor',
  'goose@1.20.0', 'goose', 'antigravity', 'hermes', 'hermes@0.10.0'];
const CASES = [];
for (const target of TARGETS) {
  CASES.push({ args: ['inspect', target, '--brief', '--json'] });
  CASES.push({ args: ['inspect', target, '--brief'], extra: { FORCE_COLOR: '1', COLUMNS: '70' } });
}
CASES.push({ args: ['inspect', '--brief', 'claude'] }, { args: ['inspect', '--brief', 'codex'] });
CASES.push({ args: ['inspect', 'opencode', '--brief', '--json'], dir: 'work/app/src' });
CASES.push({ args: ['inspect', 'opencode', '--brief'], dir: 'work/app/src' });
CASES.push({ args: ['inspect', 'amp@0.2.0', '--brief', '--json'] });
for (const target of ['claude', 'codex', 'kimi']) CASES.push({ args: ['inspect', target, '--brief'], terminal: true });
CASES.push({ args: ['view', '--json'] }, { args: ['view', 'copilot', '--json'] }, { args: ['view', 'codex', '--json'] }, { args: ['view', 'hermes', '--json'] });
for (const target of ['claude', 'codex@0.115.0']) {
  for (const kind of ['rules', 'subagents', 'memory']) CASES.push({ args: ['inspect', target, `--${kind}`, '--json'] });
}
CASES.push({ args: ['inspect', 'claude', '--json', '--rules'] }, { args: ['inspect', 'kimi', '--brief', '--memory', '--json'] });
for (const kind of ['rules', 'memory']) CASES.push({ args: ['inspect', 'claude', `--${kind}`, '--json'], dir: 'work/app/src' });
const src = { dir: 'work/app/src' };
CASES.push({ args: ['inspect', 'user', '--skills'], ...src }, { args: ['inspect', 'user', '--skills'], ...src, extra: { COLUMNS: '100' } },
  { args: ['inspect', 'user', '--skills'], ...src, extra: { FORCE_COLOR: '1', COLUMNS: '70' } }, { args: ['inspect', 'user', '--skills'], ...src, extra: { COLUMNS: ' 70abc' } }, { args: ['inspect', 'user', '--skills'], ...src, terminal: true },
  { args: ['inspect', 'claude', '--rules'] }, { args: ['inspect', 'claude', '--rules'], extra: { FORCE_COLOR: '1', COLUMNS: '60' } }, { args: ['inspect', '../../rich'], ...src, extra: { FORCE_COLOR: '1', COLUMNS: '60' } }, { args: ['inspect', '../../rich'], ...src, terminal: true },
  { args: ['inspect', '..', '--commands', '--json'], ...src }, { args: ['inspect', '../../lone', '--rules', '--json'], ...src },
  { args: ['inspect', 'system', '--memory', '--json'], ...src }, { args: ['inspect', 'user', '--commands'], terminal: true, typing: true },
  { args: ['inspect', 'extra', '--commands', '--json'], ...src }, { args: ['inspect', 'project', '--commands', '--json'], ...src },
  { args: ['inspect', '~/.agents', '--skills', '--json'], ...src }, { args: ['inspect', 'system', '--brief', '--commands'], ...src });
for (const target of ['system', '../../lone', 'extra', '../../rich']) {
  CASES.push({ args: ['inspect', target], ...src }, { args: ['inspect', target, '--json'], ...src }, { args: ['inspect', target, '--brief'], ...src }, { args: ['inspect', target, '--brief', '--json'], ...src });
}
if (full) {
  for (const target of ['user', 'system', 'project', 'extra', '~/.agents', '../.agents', '../../lone', '..']) {
    for (const kind of ['commands', 'skills', 'rules', 'subagents', 'memory']) {
      if (kind === 'rules' && (target === 'user' || target === '~/.agents')) continue;
      CASES.push({ args: ['inspect', target, `--${kind}`, '--json'], ...src }, { args: ['inspect', target, `--${kind}`], ...src });
    }
  }
  for (const args of [['inspect', 'user', '--skills'], ['inspect', 'claude', '--rules'], ['inspect', 'kimi', '--memory'], ['inspect', 'system', '--brief', '--commands']]) {
    CASES.push({ args }, { args, terminal: true }, { args, extra: { FORCE_COLOR: '1', COLUMNS: '70' } }, { args, extra: { COLUMNS: '60' } }, { args, extra: { COLUMNS: '200' } });
  }
  CASES.push({ args: ['inspect', 'user', '--memory', '--json'], terminal: true, typing: true });
}
const HANDOVER = [
  { args: ['inspect', 'claude', '--rules'], terminal: true, typing: true }, { args: ['inspect', 'user', '--skills'], terminal: true, typing: true },
  { args: ['inspect', 'claude', '--rules', 'alpha', '--json'] }, { args: ['inspect', 'user', '--skills', 'alpha'] },
  { args: ['inspect', 'claude', '--skills', '--json'] }, { args: ['inspect', 'user', '--hooks', '--json'] }, { args: ['inspect', 'user', '--json'] }, { args: ['inspect', 'user'] }, { args: ['inspect', '../../mcpy'], dir: 'work/app/src' },
  { args: ['inspect', 'user', '--commands', '--json'], extra: { HOME: `${home}/` } }, { args: ['inspect', 'claude', '--brief', '--json'], extra: { HOME: `${home}/.` } },
  { args: ['inspect', 'warp', '--rules', '--json'] }, { args: ['inspect', 'missing', '--rules', '--json'] }, { args: ['inspect', 'project', '--rules', '--json'], dir: 'work/bare' }, { args: ['inspect', 'user', '--rules', '--json'] }, { args: ['inspect', '~/.agents', '--rules'] },
  { args: ['inspect', '--rules', 'claude', '--json'] }, { args: ['inspect', 'claude', '--rules', '--memory', '--json'] },
  { args: ['inspect', 'claude'] }, { args: ['inspect', 'claude', '--brief', '--skills'] }, { args: ['inspect', 'Claude', '--brief'] },
  { args: ['inspect', 'claude,codex', '--brief'] }, { args: ['inspect', 'claude@9.9.9', '--brief'] }, { args: ['inspect', 'amp', '--brief'] },
  { args: ['inspect', 'user', '--brief'] }, { args: ['inspect', 'droid', '--brief', '--json'] },
  { args: ['inspect', 'openclaw@2026.1.5', '--brief'] }, { args: ['view', 'copilot@0.0.300', '--json'] },
  { args: ['inspect', 'hermes@0.9.0', '--brief'] }, { args: ['inspect', 'hermes@0.9.0', '--brief', '--json'] }, { args: ['inspect', 'claude', '--brief', '--device', 'alder'] },
  { args: ['inspect', 'opencode', '--brief'], extra: { PATH: `${join(home, 'bin')}:${bin}:/usr/bin:/bin` } },
];

const started = Date.now();
const LISTS = CASES.filter((c) => c.args[1] === 'claude' && c.args[3] === '--json' && c.args[2] !== '--brief');
const saved = JSON.parse(readFileSync(new URL('testdata/inspect-lists.json', import.meta.url), 'utf8'));
const checkSaved = (c, [stdout]) => {
  const name = `${c.dir ? `${c.dir}: ` : ''}${c.args.join(' ')}`;
  const text = stdout.replaceAll(realpathSync(home), '~').replaceAll(home, '~');
  assert.deepEqual(JSON.parse(text), saved[name], `TypeScript no longer prints what blood/testdata/inspect-lists.json expects: ${name}`);
};
if (binary === 'typescript') {
  const lists = await pool(LISTS.map((c) => () => run(typescript, c.args, c)), 8);
  LISTS.forEach((c, i) => checkSaved(c, lists[i]));
  rmSync(bin, { recursive: true });
  console.log(`inspect: TypeScript prints the ${LISTS.length} saved lists`);
  process.exit(0);
}
const results = await pool(CASES.map((c) => async () => [c, await run(typescript, c.args, c), await run(binary, c.args, c)]), 8);
for (const [c, ts, blood] of results) {
  assert.equal(ts[2], 0, `${c.args.join(' ')}: TypeScript exited ${ts[2]}: ${ts[1]}`);
  if (LISTS.includes(c)) checkSaved(c, ts);
  assert.deepEqual(blood, ts, `${c.terminal ? 'terminal ' : ''}${c.extra ? 'narrow color ' : ''}${c.dir ? `${c.dir}: ` : ''}${c.args.join(' ')}`);
}
put('bin/opencode', '#!/bin/sh\necho 1.0.0\n', 0o755);
rmSync(join(home, '.agents/.history/versions/opencode/0.3.0/node_modules/.bin'), { recursive: true });
rmSync(join(home, '.agents/.history/versions/opencode/1.2.0/node_modules/.bin'), { recursive: true });
const handed = await pool(HANDOVER.map((c) => () => run(binary, c.args, c)), 8);
HANDOVER.forEach((c, i) => assert.deepEqual(handed[i], [`${c.args.join('|')}\n`, '', 7], `hands over: ${c.args.join(' ')}`));
rmSync(bin, { recursive: true });
console.log(`inspect${full ? ' (full)' : ''}: ${CASES.length} cases match TypeScript, ${HANDOVER.length} hand over (${((Date.now() - started) / 1000).toFixed(1)} s)`);
