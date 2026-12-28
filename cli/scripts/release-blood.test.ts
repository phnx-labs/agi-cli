import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SCRIPT = path.join(__dirname, 'release-blood.sh');
const TARGETS = ['macos-arm64', 'linux-x64', 'linux-arm64'];
const roots: string[] = [];
const describeUnix = process.platform === 'win32' ? describe.skip : describe;

const FAKE_GH = `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "$GH_STORE/gh.log"
[[ -z "\${GH_FAIL:-}" ]] || { echo "HTTP 502: Bad Gateway" >&2; exit 1; }
[[ "$1" == release ]] || { echo "unhandled gh: $*" >&2; exit 1; }
verb="$2"; tag="$3"; shift 3
dir=""; pattern=""; clobber=""; files=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --dir) dir="$2"; shift 2;;
    --pattern) pattern="$2"; shift 2;;
    --repo|--json|--jq) shift 2;;
    --clobber) clobber=1; shift;;
    --yes) shift;;
    *) files+=("$1"); shift;;
  esac
done
assets="$GH_STORE/$tag"
mkdir -p "$assets"
case "$verb" in
  view) ls "$assets" ;;
  upload)
    for f in "\${files[@]}"; do
      [[ -n "$clobber" || ! -e "$assets/$(basename "$f")" ]] || { echo "asset already exists" >&2; exit 1; }
      cp "$f" "$assets/"
    done ;;
  download)
    [[ -f "$assets/$pattern" ]] || { echo "no assets match $pattern" >&2; exit 1; }
    mkdir -p "$dir"; cp "$assets/$pattern" "$dir/" ;;
  delete-asset) rm "$assets/\${files[0]}" ;;
  *) echo "unhandled gh: release $verb" >&2; exit 1 ;;
esac
`;

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-blood-'));
  roots.push(root);
  const bin = path.join(root, 'bin');
  const store = path.join(root, 'store');
  const built = path.join(root, 'built');
  for (const dir of [bin, store, built]) fs.mkdirSync(dir);
  fs.writeFileSync(path.join(store, 'gh.log'), '');
  fs.writeFileSync(path.join(bin, 'gh'), FAKE_GH, { mode: 0o755 });
  for (const target of TARGETS) {
    fs.writeFileSync(path.join(built, `agents-${target}`), `binary for ${target}\n`);
  }
  const tree = 'b'.repeat(40);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, GH_STORE: store };
  const extraEnv: Record<string, string> = {};
  const blood = (...args: string[]) => {
    const r = spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf-8', env: { ...env, ...extraEnv } });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  };
  const assets = path.join(store, 'main-attestations');
  return { root, store, built, tree, blood, assets, extraEnv };
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describeUnix('release-blood.sh', () => {
  it('names the blood/ tree of a commit', () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'release-blood-repo-'));
    roots.push(repo);
    const git = (...args: string[]) => spawnSync('git', args, { cwd: repo, encoding: 'utf-8' }).stdout.trim();
    git('init', '-q');
    fs.mkdirSync(path.join(repo, 'blood'));
    fs.writeFileSync(path.join(repo, 'blood/main.blood'), 'x\n');
    git('add', '-A');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'x');
    const r = spawnSync('bash', [SCRIPT, 'tree', repo, 'HEAD'], { encoding: 'utf-8' });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.trim()).toBe(git('rev-parse', 'HEAD:blood'));
  });

  it('publishes every binary, then the manifest, and fetches the same bytes back', () => {
    const fx = setup();
    expect(fx.blood('published', 'o/r', fx.tree).out.trim()).toBe('no');

    const pub = fx.blood('publish', 'o/r', fx.tree, 'c'.repeat(40), fx.built);
    expect(pub.status, pub.out).toBe(0);
    const uploads = fs.readFileSync(path.join(fx.store, 'gh.log'), 'utf-8').trim().split('\n')
      .filter((line) => line.startsWith('release upload'));
    expect(uploads.at(-1)).not.toContain('--clobber');
    expect(uploads).toHaveLength(4);
    expect(uploads.at(-1)).toContain(`blood-${fx.tree}.json`);
    expect(fx.blood('published', 'o/r', fx.tree).out.trim()).toBe('yes');

    const manifest = JSON.parse(fs.readFileSync(path.join(fx.assets, `blood-${fx.tree}.json`), 'utf-8'));
    expect(manifest.bloodTree).toBe(fx.tree);
    expect(manifest.binaries.map((b: { target: string }) => b.target)).toEqual(TARGETS);

    const out = path.join(fx.root, 'out');
    const fetched = fx.blood('fetch', 'o/r', fx.tree, out);
    expect(fetched.status, fetched.out).toBe(0);
    for (const target of TARGETS) {
      expect(fs.readFileSync(path.join(out, `agents-${target}`), 'utf-8')).toBe(`binary for ${target}\n`);
      expect(fs.statSync(path.join(out, `agents-${target}`)).mode & 0o111).not.toBe(0);
    }
  });

  it('refuses to publish a partial set and uploads nothing', () => {
    const fx = setup();
    fs.rmSync(path.join(fx.built, 'agents-linux-arm64'));
    const pub = fx.blood('publish', 'o/r', fx.tree, 'c'.repeat(40), fx.built);
    expect(pub.status).not.toBe(0);
    expect(pub.out).toContain('no agents-linux-arm64');
    expect(fs.readFileSync(path.join(fx.store, 'gh.log'), 'utf-8')).not.toContain('release upload');
  });

  it('treats binaries without their manifest as unpublished and refuses to fetch them', () => {
    const fx = setup();
    expect(fx.blood('publish', 'o/r', fx.tree, 'c'.repeat(40), fx.built).status).toBe(0);
    fs.rmSync(path.join(fx.assets, `blood-${fx.tree}.json`));
    expect(fx.blood('published', 'o/r', fx.tree).out.trim()).toBe('no');
    const fetched = fx.blood('fetch', 'o/r', fx.tree, path.join(fx.root, 'out'));
    expect(fetched.status).not.toBe(0);
    expect(fetched.out).toContain(`no Blood binaries for blood/ tree ${fx.tree}`);
    expect(fetched.out).toContain('.github/workflows/blood-main.yml');
  });

  it('refuses a binary whose bytes do not match the manifest', () => {
    const fx = setup();
    expect(fx.blood('publish', 'o/r', fx.tree, 'c'.repeat(40), fx.built).status).toBe(0);
    const asset = path.join(fx.assets, `blood-${fx.tree}-agents-linux-x64`);
    fs.appendFileSync(asset, 'tampered');
    const fetched = fx.blood('fetch', 'o/r', fx.tree, path.join(fx.root, 'out'));
    expect(fetched.status).not.toBe(0);
    const sha = createHash('sha256').update(fs.readFileSync(asset)).digest('hex');
    expect(fetched.out).toContain(`blood-${fx.tree}-agents-linux-x64 has sha256 ${sha}`);
  });

  it('never serves another tree', () => {
    const fx = setup();
    expect(fx.blood('publish', 'o/r', fx.tree, 'c'.repeat(40), fx.built).status).toBe(0);
    const other = 'd'.repeat(40);
    const fetched = fx.blood('fetch', 'o/r', other, path.join(fx.root, 'out'));
    expect(fetched.status).not.toBe(0);
    expect(fetched.out).toContain(`no Blood binaries for blood/ tree ${other}`);
  });

  it('reports a gh failure as an error, never as unpublished', () => {
    const fx = setup();
    fx.extraEnv.GH_FAIL = '1';
    for (const args of [['published', 'o/r', fx.tree], ['fetch', 'o/r', fx.tree, path.join(fx.root, 'out')],
      ['publish', 'o/r', fx.tree, 'c'.repeat(40), fx.built]]) {
      const r = fx.blood(...args);
      expect(r.status).not.toBe(0);
      expect(r.out).toContain('could not list the assets of the main-attestations release on o/r');
      expect(r.out).not.toContain('no Blood binaries');
    }
  });

  it('never overwrites a published tree', () => {
    const fx = setup();
    expect(fx.blood('publish', 'o/r', fx.tree, 'c'.repeat(40), fx.built).status).toBe(0);
    const before = fs.readFileSync(path.join(fx.assets, `blood-${fx.tree}-agents-linux-x64`));
    fs.writeFileSync(path.join(fx.built, 'agents-linux-x64'), 'rebuilt\n');
    const again = fx.blood('publish', 'o/r', fx.tree, 'd'.repeat(40), fx.built);
    expect(again.status).not.toBe(0);
    expect(again.out).toContain(`blood/ tree ${fx.tree} is already published on main-attestations; refusing to overwrite it`);
    expect(fs.readFileSync(path.join(fx.assets, `blood-${fx.tree}-agents-linux-x64`))).toEqual(before);
  });

  it('prunes only trees that neither recent main, a release tag, a release branch nor the caller keeps, manifest first', () => {
    const fx = setup();
    const repo = path.join(fx.root, 'repo');
    fs.mkdirSync(path.join(repo, 'blood'), { recursive: true });
    let date = '';
    const git = (...args: string[]) => {
      const env = { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
      const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: repo, encoding: 'utf-8', env });
      expect(r.status, r.stderr).toBe(0);
      return r.stdout.trim();
    };
    git('init', '-q');
    const trees: Record<string, string> = {};
    const daysAgo = { tagged: 90, releasing: 80, kept: 70, stale: 60, recent: 10, main: 0 };
    for (const [name, days] of Object.entries(daysAgo)) {
      date = new Date(Date.now() - days * 86_400_000).toISOString();
      fs.writeFileSync(path.join(repo, 'blood/main.blood'), `${name}\n`);
      git('add', '-A');
      git('commit', '-qm', name);
      trees[name] = git('rev-parse', 'HEAD:blood');
      if (name === 'tagged') git('tag', '-a', 'v1.0.0', '-m', 'v1.0.0');
      if (name === 'releasing') git('update-ref', 'refs/remotes/origin/release/1.0.1', 'HEAD');
    }
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    for (const name of Object.keys(trees)) {
      const r = fx.blood('publish', 'o/r', trees[name], 'c'.repeat(40), fx.built);
      expect(r.status, r.out).toBe(0);
    }
    fs.writeFileSync(path.join(fx.store, 'gh.log'), '');

    const pruned = fx.blood('prune', 'o/r', repo, trees.kept);
    expect(pruned.status, pruned.out).toBe(0);
    expect(pruned.out.trim()).toBe(`Pruned the Blood binaries for blood/ tree ${trees.stale} from main-attestations`);
    const left = fs.readdirSync(fx.assets);
    for (const name of ['tagged', 'releasing', 'kept', 'recent', 'main']) expect(left).toContain(`blood-${trees[name]}.json`);
    expect(left.filter((asset) => asset.includes(trees.stale))).toEqual([]);
    const deletes = fs.readFileSync(path.join(fx.store, 'gh.log'), 'utf-8').trim().split('\n')
      .filter((line) => line.startsWith('release delete-asset'));
    expect(deletes).toHaveLength(4);
    expect(deletes[0]).toContain(`blood-${trees.stale}.json`);
  });

  it('refuses to prune when it cannot tell which tree main uses', () => {
    const fx = setup();
    const repo = path.join(fx.root, 'empty');
    fs.mkdirSync(repo);
    spawnSync('git', ['init', '-q'], { cwd: repo });
    expect(fx.blood('publish', 'o/r', fx.tree, 'c'.repeat(40), fx.built).status).toBe(0);
    const r = fx.blood('prune', 'o/r', repo);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('refusing to prune');
    expect(fs.readdirSync(fx.assets)).toHaveLength(4);
  });

  it('refuses to prune from a shallow clone, which cannot see every tree a release may use', () => {
    const fx = setup();
    const origin = path.join(fx.root, 'origin');
    fs.mkdirSync(path.join(origin, 'blood'), { recursive: true });
    const git = (cwd: string, ...args: string[]) => {
      const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf-8' });
      expect(r.status, r.stderr).toBe(0);
      return r.stdout.trim();
    };
    git(origin, 'init', '-q', '-b', 'main');
    for (const name of ['old', 'new']) {
      fs.writeFileSync(path.join(origin, 'blood/main.blood'), `${name}\n`);
      git(origin, 'add', '-A');
      git(origin, 'commit', '-qm', name);
    }
    const clone = path.join(fx.root, 'shallow');
    git(fx.root, 'clone', '-q', '--depth', '1', `file://${origin}`, clone);
    expect(git(clone, 'rev-parse', '--is-shallow-repository')).toBe('true');
    expect(fx.blood('publish', 'o/r', fx.tree, 'c'.repeat(40), fx.built).status).toBe(0);
    fs.writeFileSync(path.join(fx.store, 'gh.log'), '');

    const r = fx.blood('prune', 'o/r', clone);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain('is a shallow clone');
    expect(fs.readFileSync(path.join(fx.store, 'gh.log'), 'utf-8')).toBe('');
    expect(fs.readdirSync(fx.assets)).toHaveLength(4);
  });
});
