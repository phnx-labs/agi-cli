import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { QUIET, stamp } from './stamp.mjs';

const [binary, home, mode] = process.argv.slice(2);
const user = join(home, '.agents');
const system = join(user, '.system');
const env = { PATH: process.env.PATH, HOME: home, COLUMNS: '80', FORCE_COLOR: '00', AGENTS_CLI_DISABLE_AUTO_UPDATE: '1', ...QUIET };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: {
  ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Fixture', GIT_COMMITTER_NAME: 'Fixture',
  GIT_AUTHOR_EMAIL: '', GIT_COMMITTER_EMAIL: '',
} }).toString().trim();
function commit(dir, file) {
  writeFileSync(join(dir, file), 'sample\n');
  git(dir, 'add', file);
  git(dir, 'commit', '-qm', 'fixture');
}
for (const dir of [user, system]) {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, '.gitignore'), '.system/\n.cache/\n.history/\n');
  git(dir, 'add', '.gitignore');
  git(dir, 'commit', '-qm', 'fixture');
  git(dir, 'branch', 'peer');
  git(dir, 'branch', '--set-upstream-to=peer');
}
commit(user, 'hooks.yaml');
git(system, 'switch', '-q', 'peer');
commit(system, 'guide.md');
git(system, 'switch', '-q', 'main');
mkdirSync(join(user, 'skills', 'one'), { recursive: true });
writeFileSync(join(user, 'skills', 'one', 'SKILL.md'), 'one');
writeFileSync(join(user, 'hooks.yaml'), 'changed\n');

if (mode !== 'typescript') stamp(home, binary);
const expected = JSON.parse(readFileSync(new URL('./testdata/repos-output.json', import.meta.url)));
function check(state) {
  for (const json of [false, true]) {
    const args = ['repos', 'list', ...(json ? ['--json'] : [])];
    const child = spawnSync(binary, args, { cwd: home, env, encoding: 'utf8' });
    assert.equal(child.status, 0);
    assert.equal(child.stderr, '');
    const key = state + (json ? 'Json' : '');
    const captured = expected[key].replaceAll('<system>', git(system, 'rev-parse', 'HEAD').slice(0, 8))
      .replaceAll('<user>', git(user, 'rev-parse', 'HEAD').slice(0, 8));
    assert.equal(child.stdout, captured);
  }
}
check('split');
commit(system, 'hooks.yaml');
commit(system, 'notes.md');
check('diverged');
function handoff(overrides) {
  const child = spawnSync(binary, ['repos', 'list'], { cwd: home, env: { ...env, ...overrides }, encoding: 'utf8' });
  assert.equal(child.status, 7);
  assert.equal(child.stdout, 'repos|list\n');
}
if (mode !== 'typescript') {
  handoff({ NO_COLOR: '1' });
  git(user, 'remote', 'add', 'origin', '../space here');
  handoff({});
}
