import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const [mode, binary] = process.argv.slice(2);
const home = process.argv[mode === '--build' ? 3 : 4];
const typescript = mode === '--check' ? process.argv[5] : undefined;
if (!['--build', '--check', '--record'].includes(mode) || !home || (mode === '--check' && !typescript)) {
  console.error('usage: lists.test.mjs --build <home> | --check <binary> <home> <typescript command> | --record <typescript command> <home>');
  process.exit(2);
}

function put(rel, text) {
  const file = join(home, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof text === 'string' ? text : `${JSON.stringify(text, null, 2)}\n`);
}

function npmAgent(agent, version, pkg, command) {
  const root = `.agents/.history/versions/${agent}/${version}`;
  put(`${root}/node_modules/${pkg}/package.json`, { name: pkg, version, bin: { [command]: 'cli.js' } });
  put(`${root}/node_modules/${pkg}/cli.js`, '');
  mkdirSync(join(home, root, 'home'), { recursive: true });
}

function plugin(dir, name, manifest) {
  put(`${dir}/${name}/.claude-plugin/plugin.json`, { name, ...manifest });
  put(`${dir}/${name}/skills/${name}-skill/SKILL.md`, `# ${name}\n`);
}

function installMarket(agent, version, config, market, name) {
  put(`.agents/.history/versions/${agent}/${version}/home/${config}/plugins/marketplaces/${market}/plugins/${name}/.claude-plugin/plugin.json`, { name, version: '1.0.0' });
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
    'agents:', '  claude: 2.1.100', '  codex: 0.130.0',
    'config:', '  interactiveHost: alder', '  summarizerEnabled: false', '  leadModel: sonnet', '  autoPool: all',
    '  defaultBrowserDevice: alder', '  updatesAuto: true', '  updatesAgentAuto.codex: false', '  menubarAutoUpdate: true',
    '  menubarMenuTabOrder: [sessions, home, projects, bogus, home]', '  menubarMenuPinnedProjects: [Rush, "Ops, west"]',
    '  menubarMenuWorkingRowsShown: 3', '  menubarStatusbarGoalCountdown: true', '  menubarMenuDefaultProject: null',
    'budget:', '  currency: USD', '  per_day: 25', '  per_run: -1', '  require_confirm_over: 5.5', '  per_agent:', '    claude: 10', '    "2": 1',
    'fleet:', '  defaults:', '    config:', '      browserTaskIdleMinutes: 30', '      tmuxEnabled: false',
    'run:', '  defaults:', '    "claude:*":', '      model: best', '      mode: auto',
    'model:', '  tiers:', '    "claude:*":', '      best: example-model-large',
    'mcp:', '  notes:', '    command: notes-server', '    transport: stdio',
    '',
  ].join('\n'));

  npmAgent('claude', '2.1.99', '@anthropic-ai/claude-code', 'claude');
  npmAgent('claude', '2.1.100', '@anthropic-ai/claude-code', 'claude');
  npmAgent('codex', '0.130.0', '@openai/codex', 'codex');
  npmAgent('opencode', '1.2.0', '@opencode/cli', 'opencode');
  npmAgent('kimi', '0.30.0', '@moonshot-ai/kimi-code', 'kimi');
  put('.local/bin/droid', '');
  mkdirSync(join(home, '.agents/.history/versions/droid/0.60.0/home'), { recursive: true });
  put('.agents/.history/versions/goose/1.40.0/node_modules/.bin/goose', '');
  mkdirSync(join(home, '.agents/.history/versions/goose/1.40.0/home'), { recursive: true });

  plugin('.agents/.system/plugins', 'swarm', { version: '2.3.0', description: 'Fan work across parallel agents' });
  plugin('.agents/.system/plugins', 'code', { version: '1.0.4', description: 'Commit, review and refactor workflows that keep the default branch clean' });
  plugin('.agents/plugins', 'design', { version: '0.9.0', description: 'Design tools', agents: ['claude', 'codex'] });
  plugin('.agents/plugins', 'Notes', { version: 3 });
  plugin('.agents/plugins', 'write', { version: '1.1.0', description: '' });
  put('.agents/plugins/broken/.claude-plugin/plugin.json', '{ "name": "broken", ');
  put('.agents/plugins/README.md', 'not a plugin\n');

  for (const v of ['2.1.99', '2.1.100']) {
    installMarket('claude', v, '.claude', 'agents-system', 'swarm');
    installMarket('claude', v, '.claude', 'agents-system', 'code');
  }
  installMarket('claude', '2.1.100', '.claude', 'agents-cli', 'design');
  installMarket('codex', '0.130.0', '.codex', 'agents-system', 'swarm');
  installMarket('droid', '0.60.0', '.factory', 'agents-system', 'swarm');
  put('.agents/.history/versions/droid/0.60.0/home/.factory/plugins/installed_plugins.json',
    { schemaVersion: 1, plugins: { 'swarm@agents-system': [{ scope: 'user', version: '2.3.0' }] } });
  put('.agents/.history/versions/opencode/1.2.0/home/.config/opencode/plugins/swarm.ts', '');
  put('.agents/.history/versions/goose/1.40.0/home/.agents/plugins/code/README.md', '');

  put('.agents/mcp/linear.yaml', 'name: linear\ntransport: http\nurl: https://mcp.example.test/linear\n');
  put('.agents/mcp/files.yaml', 'name: files\ntransport: stdio\ncommand: npx\nargs: ["-y", "@example/files-server", "/srv/data"]\nenv:\n  FILES_TOKEN: invented-token-value\n');
  put('.agents/.history/versions/claude/2.1.100/home/.claude.json',
    { mcpServers: { files: { command: 'npx', args: ['-y', '@example/files-server', '/srv/data'] }, linear: { type: 'http', url: 'https://mcp.example.test/linear' } } });
  put('.agents/.history/versions/codex/0.130.0/home/.codex/config.toml', [
    'model = "example-model"', '',
    '[mcp_servers.files]', 'command = "npx"', 'args = ["-y", "@example/files-server", "/srv/data"]', '',
    '[mcp_servers.files.env]', 'FILES_TOKEN = "invented-token-value"', '',
    '[mcp_servers.scratch]', "command = 'scratch-server'", '',
    '[mcp_servers.multi]', 'command = "xé\\n\\"q"', "args = ['lit\\n']", '',
  ].join('\n'));
  put('.agents/.history/versions/opencode/1.2.0/home/.config/opencode/opencode.jsonc',
    '{\n  // invented\n  "mcp": { "linear": { "type": "remote", "url": "https://mcp.example.test/linear" } }\n}\n');
  put('.agents/.history/versions/kimi/0.30.0/home/.kimi-code/mcp.json', { mcpServers: {} });
  put('.agents/mcp/bad-args.yaml', 'name: bad-args\ntransport: stdio\ncommand: tool\nargs: [1, 2]\n');
  put('.agents/.system/mcp/-dash.yaml', 'name: -dash\ntransport: stdio\ncommand: tool\n');
  put('.agents/mcp/notes.txt', 'ignored\n');
  put('.agents/.system/mcp/files.yml', 'name: files\ntransport: stdio\ncommand: shadowed\n');
  put('.agents/.system/mcp/search.yml', 'name: search\ntransport: http\nurl: https://search.example.test/mcp?key=invented-key\n');
  npmAgent('grok', '1.0.5', '@example/unused', 'grok');
  put('.agents/.history/versions/grok/1.0.5/home/.grok/bin/grok', 'x'.repeat(1000001));
  chmodSync(join(home, '.agents/.history/versions/grok/1.0.5/home/.grok/bin/grok'), 0o755);
  put('.agents/.history/versions/grok/1.0.5/installation.json', { schema: 1, id: 'grok-1', agent: 'grok', label: '1.0.5', releaseVersion: '1.0.5', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', history: [{ at: '2026-01-01T00:00:00.000Z' }] });
  put('.agents/.history/versions/grok/1.0.5/home/.grok/config.toml', [
    '# invented', 'timeout = 1_000', 'ratio = 0.5', '[ui]', 'theme = "dark"  # trailing comment', '',
    '[mcp_servers]', 'search = { url = "https://search.example.test/mcp?key=invented-key" }', '',
    '[mcp_servers."files"]', 'command = "npx"', 'args = [', '  "-y",', '  "@example/files-server", # the server', ']', '',
  ].join('\n'));
  put('.gemini/config/mcp_config.json', { mcpServers: { files: { command: 'npx', args: [] } } });
  npmAgent('openclaw', '2026.1.5', 'openclaw', 'openclaw');
  put('.agents/.history/versions/openclaw/2026.1.5/home/.openclaw/openclaw.json',
    { mcp: { servers: { linear: { url: 'https://mcp.example.test/linear' }, empty: {} } } });
  put('.agents/.history/versions/hermes/0.12.0/node_modules/.bin/hermes', '');
  put('.agents/.history/versions/hermes/0.12.0/home/.hermes/config.yaml',
    'model: example\nmcp_servers:\n  files:\n    command: npx\n    args: ["-y", "@example/files-server", "/srv/data"]\n');
  put('.agents/.history/versions/goose/1.40.0/home/.config/goose/config.yaml', 'extensions:\n  files:\n    cmd: npx\n');
  put('.agents/devices/alder/agents.yaml', 'projectRoot: /srv/src\nconfig:\n  maxAgents: 4\n  tmuxEnabled: true\n  notes: [rack two, "gpu: none"]\n  browserViewer: chrome\n  formFactor: laptop\n  menubarEnabled: false\n  role: worker\n');
  put('.agents/devices/birch/agents.yaml', 'config:\n  role: worker\n');
  put('.agents/daemon/services.yaml', 'logLevel: DEBUG\nservices:\n  device-probe: false\n  tmux-reap: true\n  session-title: false\n');
  put('.agents/.history/version-resources.json', { claude: { '2.1.100': { rulesPreset: 'strict', skills: [] }, '2.1.99': {} } });
  put('work/app/agents.yaml', 'budget:\n  per_project: 100\n  on_exceed: warn\n  per_agent:\n    codex: 3\n');
  put('work/app/.agents/mcp/local.yaml', 'name: local\ntransport: stdio\ncommand: ./bin/local-server\n');
  mkdirSync(join(home, 'work/app/src'), { recursive: true });
}

const env = (extra = {}) => ({
  PATH: process.env.PATH, HOME: home, AGENTS_SYNC_MACHINE_ID: 'alder', AGENTS_CLI_DISABLE_AUTO_UPDATE: '1',
  AGENTS_DISABLE_EVENT_LOG: '1', AGENTS_DISABLE_PERF: '1', COLUMNS: '120', ...extra,
});
const CASES = [
  ['plugins', 'list', '--json'], ['plugins', 'list'], ['plugins', 'ls'],
  ['mcp', 'list', '--json'], ['mcp', 'list'], ['mcp', 'ls', 'grok'], ['mcp', 'list', '-a', 'hermes', '--json'],
  ['config', 'list'], ['config', 'list', '--json'],
];
const NARROW = { COLUMNS: '70', FORCE_COLOR: '1' };
const RUNS = [];
for (const args of CASES) for (const extra of [undefined, NARROW]) RUNS.push({ args, extra, dir: '' });
for (const args of [['plugins', 'list'], ['mcp', 'list', '--json'], ['config', 'list', '--json']]) RUNS.push({ args, dir: 'work/app/src' });
const key = ({ args, extra, dir }) => `${dir ? `${dir}: ` : ''}${extra ? 'narrow ' : ''}${args.join(' ')}`;

const PTY = `import os, pty, subprocess, sys, tty
master, slave = pty.openpty()
tty.setraw(slave)
child = subprocess.Popen(sys.argv[2:], stdin=slave if sys.argv[1] == 'tty' else subprocess.DEVNULL, stdout=slave, stderr=subprocess.PIPE)
os.close(slave)
out = b''
while True:
    try:
        chunk = os.read(master, 65536)
    except OSError:
        break
    if not chunk:
        break
    out += chunk
sys.stdout.buffer.write(out)
sys.stderr.buffer.write(child.stderr.read())
sys.exit(child.wait())`;
function terminal(stdin, command, extra) {
  const pathEnv = { PATH: `${join(home, '.agents/.cache/shims')}:${process.env.PATH}`, TERM: 'xterm-256color', ...extra };
  const child = spawnSync('python3', ['-c', PTY, stdin, ...command], { cwd: home, env: env(pathEnv), encoding: 'utf8' });
  return [child.stdout, child.stderr, child.status];
}

const ZONES = ['UTC', 'America/Los_Angeles', 'Pacific/Kiritimati', 'Pacific/Pago_Pago'];
const localDay = (zone, ms) => new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));

const offset = (zone, ms) => {
  const name = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'longOffset' }).formatToParts(new Date(ms)).find((p) => p.type === 'timeZoneName').value;
  const [, sign, hh = '0', mm = '0'] = name.match(/^GMT(?:([+-])(\d\d):(\d\d))?$/) ?? [];
  return (sign === '-' ? -1 : 1) * (Number(hh) * 60 + Number(mm));
};
const shiftedDay = (minutes, ms) => new Date(ms + minutes * 60000).toISOString().slice(0, 10);
function daylightEdge(now) {
  const year = new Date(now).getUTCFullYear();
  return Intl.supportedValuesOf('timeZone').filter((zone) => {
    if (!existsSync(`/usr/share/zoneinfo/${zone}`)) return false;
    const standard = Math.min(offset(zone, Date.UTC(year, 0, 1)), offset(zone, Date.UTC(year, 6, 1)));
    const current = offset(zone, now);
    return current !== standard && [-2, 2].every((m) => shiftedDay(current, now + m * 60000) !== shiftedDay(standard, now + m * 60000));
  }).slice(0, 1);
}

function spendToday() {
  const now = Date.now();
  const zones = [...ZONES, ...daylightEdge(now)];
  const days = new Set();
  for (const zone of zones) for (const shift of [-1, 0, 1]) days.add(localDay(zone, now + shift * 86400000));
  for (const ts of ['2026-03-08T09:30:00Z', '2026-03-08T10:30:00Z', '2026-11-01T08:30:00Z', '2026-11-01T09:30:00Z']) days.add(localDay('America/Los_Angeles', Date.parse(ts)));
  const project = join(home, 'work/app/src');
  const lines = [];
  [...days].sort().forEach((day, i) => {
    for (const [agent, costUsd] of [['claude', 0.1 * (i + 1)], ['codex', 0.2 + (i + 1) / 1000], ['grok', 0.0035]]) {
      lines.push(JSON.stringify({ runId: `run-${i}-${agent}`, agent, project: agent === 'grok' ? '/srv/elsewhere' : project, day, model: 'example-model',
        inputTok: 1200, outputTok: 300, cacheTok: 0, costUsd, source: 'run', ts: new Date(now).toISOString() }));
    }
  });
  lines.push('{"runId":"cut-off","costUsd":0.5,"day":', JSON.stringify({ day: [...days][0], costUsd: '1' }), '');
  put('.agents/.history/spend/ledger.jsonl', lines.join('\n'));
  const [file, ...head] = typescript.split(' ');
  const outputs = {};
  for (const zone of zones) {
    const [hh, mm] = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(now)).split(':').map(Number);
    if (hh * 60 + mm < 2 || hh * 60 + mm > 1437) continue;
    for (const args of [['config', 'list'], ['config', 'list', '--json']]) {
      const cwd = join(home, 'work/app/src');
      const ts = spawnSync(file, [...head, ...args], { cwd, env: env({ TZ: zone }), encoding: 'utf8' });
      const blood = spawnSync(binary, args, { cwd, env: env({ TZ: zone }), encoding: 'utf8' });
      assert.equal(ts.status, 0, `${zone} ${args.join(' ')}: ${ts.stderr}`);
      assert.deepEqual([blood.stdout, blood.stderr, blood.status], [ts.stdout, ts.stderr, ts.status], `${zone} ${args.join(' ')}`);
      outputs[`${zone} ${args.join(' ')}`] = ts.stdout;
    }
  }
  const apart = ZONES.find((zone) => localDay(zone, now) !== localDay('UTC', now));
  if (Object.keys(outputs).length > 0) {
    assert.ok(apart, 'some zone is on another calendar day than UTC');
    assert.notEqual(outputs[`${apart} config list --json`], outputs['UTC config list --json'], `${apart} spend differs from UTC spend`);
  }
}

if (mode === '--build') {
  build();
} else if (mode === '--record') {
  build();
  const [file, ...head] = binary.split(' ');
  const out = {};
  for (const run of RUNS) {
    const child = spawnSync(file, [...head, ...run.args], { cwd: join(home, run.dir), env: env(run.extra), encoding: 'utf8' });
    out[key(run)] = [child.stdout.replaceAll(home, '<home>'), child.stderr.replaceAll(home, '<home>'), child.status];
  }
  console.log(JSON.stringify(out, null, 1));
} else {
  build();
  const expected = JSON.parse(readFileSync(new URL('./testdata/lists-output.json', import.meta.url)));
  for (const run of RUNS) {
    const child = spawnSync(binary, run.args, { cwd: join(home, run.dir), env: env(run.extra), encoding: 'utf8' });
    const [stdout, stderr, status] = expected[key(run)];
    assert.deepEqual([child.stdout, child.stderr, child.status], [stdout.replaceAll('<home>', home), stderr.replaceAll('<home>', home), status], key(run));
  }
  const [file, ...head] = typescript.split(' ');
  for (const args of [['plugins', 'list'], ['mcp', 'list']]) {
    const [stdout, , status] = terminal('null', [file, ...head, ...args]);
    const stderr = expected[args.join(' ')][1].replaceAll('<home>', home);
    assert.deepEqual(terminal('null', [binary, ...args]), [stdout, stderr, status], `terminal stdout ${args.join(' ')}`);
    assert.deepEqual(terminal('tty', [binary, ...args]), [`${args.join('|')}\n`, '', 7], `terminal stdin and stdout ${args.join(' ')}`);
  }
  spendToday();
  const handoff = (args, extra) => {
    const child = spawnSync(binary, args, { cwd: home, env: env(extra), encoding: 'utf8' });
    assert.equal(child.status, 7, args.join(' '));
    assert.equal(child.stdout, `${args.join('|')}\n`);
  };
  handoff(['plugins', 'list', '--marketplaces']);
  handoff(['mcp', 'list', 'claude@latest']);
  handoff(['mcp', 'list', 'Claude']);
  handoff(['config', 'list', '--device', 'alder']);
  put('.agents/.history/devices/auto-launch.json', { devices: {} });
  handoff(['config', 'list']);
  rmSync(join(home, '.agents/.history/devices/auto-launch.json'));
  put('.agents/.history/spend/ledger.jsonl', '{"costUsd":0.5,"day":"2026-01-01"}\n');
  handoff(['config', 'list', '--json'], { TZ: 'Bogus/Zone' });
  put('.agents/mcp/-twin.yaml', 'name: -twin\ntransport: stdio\ncommand: tool\n');
  handoff(['mcp', 'list']);
  rmSync(join(home, '.agents/mcp/-twin.yaml'));
  put('.agents/mcp/linear-copy.yml', 'name: linear\ntransport: http\nurl: https://mcp.example.test/other\n');
  handoff(['mcp', 'list', '--json']);
  rmSync(join(home, '.agents/mcp/linear-copy.yml'));
  put('.agents/.history/versions/codex/0.130.0/home/.codex/config.toml', '[[profiles]]\nname = "a"\n');
  handoff(['mcp', 'list', '--json']);
  chmodSync(join(home, '.agents'), 0o755);
  handoff(['plugins', 'list', '--json']);
}
