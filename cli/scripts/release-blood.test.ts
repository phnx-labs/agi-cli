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
[[ "$1" == release ]] || { echo "unhandled gh: $*" >&2; exit 1; }
verb="$2"; tag="$3"; shift 3
dir=""; pattern=""; files=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --dir) dir="$2"; shift 2;;
    --pattern) pattern="$2"; shift 2;;
    --repo) shift 2;;
    --clobber) shift;;
    *) files+=("$1"); shift;;
  esac
done
assets="$GH_STORE/$tag"
mkdir -p "$assets"
case "$verb" in
  upload) for f in "\${files[@]}"; do cp "$f" "$assets/"; done ;;
  download)
    [[ -f "$assets/$pattern" ]] || { echo "no assets match $pattern" >&2; exit 1; }
    mkdir -p "$dir"; cp "$assets/$pattern" "$dir/" ;;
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
  const blood = (...args: string[]) => {
    const r = spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf-8', env });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  };
  const assets = path.join(store, 'main-attestations');
  return { root, store, built, tree, blood, assets };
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
    expect(fx.blood('published', 'o/r', fx.tree).status).not.toBe(0);

    const pub = fx.blood('publish', 'o/r', fx.tree, 'c'.repeat(40), fx.built);
    expect(pub.status, pub.out).toBe(0);
    const uploads = fs.readFileSync(path.join(fx.store, 'gh.log'), 'utf-8').trim().split('\n')
      .filter((line) => line.startsWith('release upload'));
    expect(uploads).toHaveLength(4);
    expect(uploads.at(-1)).toContain(`blood-${fx.tree}.json`);
    expect(fx.blood('published', 'o/r', fx.tree).status).toBe(0);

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
    expect(fs.readFileSync(path.join(fx.store, 'gh.log'), 'utf-8')).toBe('');
  });

  it('treats binaries without their manifest as unpublished and refuses to fetch them', () => {
    const fx = setup();
    expect(fx.blood('publish', 'o/r', fx.tree, 'c'.repeat(40), fx.built).status).toBe(0);
    fs.rmSync(path.join(fx.assets, `blood-${fx.tree}.json`));
    expect(fx.blood('published', 'o/r', fx.tree).status).not.toBe(0);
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
});
