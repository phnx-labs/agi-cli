# Installation and release architecture

Pinnable harness versions live in isolated homes behind stable shims. Resolution follows
project pin, user default, then a deterministic installed fallback. Isolated copies have
their own default namespace and cannot be accidentally adopted by later mutations.

Migration is one-way at installation time. Runtime consumers assume the current layout
and do not carry fallback reads for historical paths. Uninstall reverses adoption through
recoverable moves and restores the prior executable surface before removing managed data.

An ordinary agents-cli release starts with one branch push. `scripts/release.sh
<version> --apply` prepares a metadata-only commit on `release/<version>` and opens
its PR. The accepted forms are `release/x.y.z` and `release/x.y.z-pre.n`; the branch
name is the package version.

`.github/workflows/release.yml` is the only publisher. Its single GitHub-hosted job:

0. downloads the Blood binaries built on `main` for the release commit's `blood/` tree
   and checks each sha256 (see [The Blood binary](#the-blood-binary)), refusing before
   any tag or publish when the set is missing or does not match;

1. searches the full `main` ancestry for the newest retained attestation. When CLI
   executable inputs, packaged session-tracker, and impact policy are byte-identical,
   it inherits that suite result; otherwise it runs the current bounded impact plan
   across every change since the newest retained tested ancestor. Before either path,
   it rejects every diff outside `cli/**`, `apps/cli/**`, `blood/**`,
   `packages/session-tracker/**`, `scripts/ci-scope.ts`, and the root `CHANGELOG.md`
   between that attested
   commit and the release head, including any `.github/**` change;
2. runs `release-attestation-produce.sh` in inherit or impact mode, then binds the
   passing result to the exact release tree;
3. builds and packs the exact release tree, then creates annotated tag `v<version>`
   and a GitHub release carrying `release-attestation.json` plus that tarball;
4. runs `release.sh --ci-publish`, which downloads those assets, verifies the tree
   and tarball digest, installs the tarball into a clean prefix, executes its version
   command, checks the Blood binary for this runner (below), and publishes the same bytes to
   npm with provenance.

npm authentication is trusted publishing: the `npm-publish` environment job alone has
`id-token: write`, requires
npm 11.5.1 or newer, and carries no npm token. Stable versions publish on `latest`; `-pre.n`
versions publish on `next`, leaving CLI auto-update on the stable channel. The npm
package's Trusted Publisher record must name canonical repository `phnx-labs/agi-cli` and
workflow `release.yml`, scoped to environment `npm-publish`. That GitHub environment limits
deployment branches to `release/**` and has no required reviewer, so publishing needs no
manual approval (owner decision 2026-10-10).

The job verifies that remote `release/<version>` still names the event commit before
tag/release creation and immediately before npm publication. A later push of the same
version branch therefore cannot publish the superseded workflow checkout.

The ordinary path builds only the CLI and packs the Blood binaries `main` already built. Native helpers
remain content-addressed, independently released assets; no helper build, Apple signing,
persistent host, or second publisher participates.

## The Blood binary

The package carries `dist/bin/agents-macos-arm64`, `dist/bin/agents-linux-x64` and
`dist/bin/agents-linux-arm64` (1.4 to 1.7 MB each), which takes the tarball from 2.4 MB to
4.9 MB and the unpacked package from 9.1 MB to 13.8 MB. `bin` still names `dist/index.js`, so a
machine with no matching binary runs the TypeScript CLI exactly as before: Windows, Intel Macs,
and every other platform.

The tarball also ships `dist/bin/agents` itself, a small POSIX shell launcher that runs
`node dist/index.js`, so the file every link points at exists after any install, including
`--ignore-scripts`, Bun and pnpm (both skip lifecycle scripts by default) and a downgrade.

On install, `scripts/postinstall.js` picks this machine's binary, runs its `--version`, and
replaces the launcher with it only when it exits 0 and prints the package version. Otherwise it
puts the launcher back. A binary that does not start (glibc older than 2.34, macOS older than
14.4, musl) logs one warning, which npm shows only with `--foreground-scripts`. Then it points
links:

- `agents` and `ag` in npm's prefix `bin` and in Bun's `~/.bun/bin` at `dist/bin/agents`. Those
  links belong to the package manager, which rewrites them on every install, so a later install
  of another version never leaves them pointing at a missing file.
- `~/.local/bin/{agents,ag}` and the `teams` alias shim at the package manager's link
  (`<prefix>/bin/agents`), never into the package, so they follow whatever the package manager
  installs next, 1.24.0 included. With no package manager link (pnpm writes shell shims, not
  links), they name `dist/index.js`, which every version ships. When the prefix is `~/.local`
  (or `~/.local` is a symlink to it), `~/.local/bin/agents` is the package manager's link itself:
  postinstall compares real directories and never points a link at itself, so that link keeps
  naming `dist/bin/agents`.

The daemon's systemd unit or launchd plist names `node dist/index.js __daemon-run`, and harness
shims name `dist/index.js`, because those commands are TypeScript either way. A postinstall
failure (a read-only directory, a full disk) prints a warning and exits 0: the launcher and
npm's own links still run TypeScript. `AGENTS_NO_HEAL=1` skips only the daemon restart; links are
still repointed.

| How it was installed | What `agents` runs |
|---|---|
| `npm install -g` | the Blood binary, once postinstall has checked it |
| `npm install -g --ignore-scripts`, `bun add -g`, `pnpm add -g` | TypeScript, until the next upgrade |
| `agents upgrade`, the daemon's self-update | the Blood binary. Both install with `--ignore-scripts`, then run postinstall's launcher step (`refreshAliasShims`) and `ensureGlobalBinLinks`, which links `agents` and `ag` to `dist/bin/agents` |

The binary finds its package two directories above its own resolved path and becomes
`node dist/index.js` for every command it does not run itself, so a symlink to it works from
anywhere.

**If the binary stops loading after install.** Postinstall checks the binary once, on the
machine it installs on. If it later stops loading there (an OS or glibc downgrade, or a
`node_modules` copied to an older machine), `agents` fails with the loader's error, while
`node <prefix>/lib/node_modules/@phnx-labs/agents-cli/dist/index.js` keeps working. Run
`npm rebuild -g @phnx-labs/agents-cli`: postinstall probes again and, when the binary does not
start, puts the launcher back, so `agents` runs TypeScript. A reinstall does the same.

To go back to TypeScript only, create `~/.agents/.cache/typescript-only` and reinstall
(`npm install -g @phnx-labs/agents-cli`) or run `npm rebuild -g @phnx-labs/agents-cli`.
Postinstall then keeps the launcher at `dist/bin/agents`, and later upgrades keep it that way.
Delete the file and reinstall to return.

The release does not build the binary. `.github/workflows/blood-main.yml` runs when a change to
`blood/`, or to the `cli/src/` its check compares against, reaches `main`, and does nothing when binaries for that `blood/` tree (`git rev-parse
HEAD:blood`) already exist. Otherwise, on a runner of each platform, it runs the full
`blood/scripts/check.sh`, builds the target with `blood/scripts/build.sh` and checks it with
`blood/scripts/verify.sh`. A failure on any platform stops every target, so nothing is published
for a tree that fails its checks anywhere. The publish job
(the only one with `contents: write`) runs `cli/scripts/release-blood.sh publish`. That uploads
`blood-<tree>-agents-<target>` for all three targets to the rolling `main-attestations` release,
then `blood-<tree>.json`, which records each target's asset and sha256. The manifest goes last,
so a partial upload never counts as published. The binary reads its version from `package.json`
when it runs, so one build serves every release with the same `blood/` source.
`scripts/release-ci.sh` runs `release-blood.sh fetch` for the release commit's own `blood/` tree:
a missing manifest or binary, or a sha256 mismatch, stops the release with a message naming
`blood-main.yml`. It never builds and never takes another tree's binaries. If it stops, run
`blood-main.yml` from the Actions tab on `main` (`workflow_dispatch`) and retry the release.
A tree that is already published is never overwritten, and a `gh` error stops the run rather
than reading as "not published". After publishing, `release-blood.sh prune` deletes the binaries
of every other tree except those of every `main` commit from the last 30 days, every `v*` tag
and every open `release/*` branch, manifest first, so a release cut from a recent older `main`
commit still finds its binaries. It refuses to run in a shallow clone, which cannot see every
tree those refs use.

The build sets `BLOOD_CPU=generic`, so the binary needs no AVX2 or newer Arm features, and
`MACOSX_DEPLOYMENT_TARGET=14.4`, the lowest Blood accepts. The check fails unless the binary prints
the package version and hands an unported command to TypeScript with its arguments and exit
code. macOS is built on a Mac because Linux has no Apple linker or SDK. Apple's linker signs the
output ad hoc, which is enough to run a file npm or Bun wrote, since neither sets the quarantine
attribute that sends a file to Gatekeeper. The release's `scripts/build.sh` copies the three fetched
binaries from `AGENTS_BLOOD_DIR` and fails if one is missing. `scripts/release-install-smoke.sh` refuses a
tarball that lacks any of them or the launcher, runs the launcher before postinstall, then, on the release runner, runs postinstall and requires the
promoted binary to print the version and to answer `--help` exactly as TypeScript does. A change
under `blood/` is a release input and cannot inherit a suite result from an older proof.

Retry the canonical `scripts/release.sh <version> --apply` command after a partial
release. The release branch is immutable from its first push; the operator path
reruns the existing GitHub Actions job for that exact commit, and once `v<version>`
exists it additionally requires the tag and branch to match. An already-visible
npm version counts as success only when its registry sha512 integrity equals the
attested tarball.

Immediately before the first branch push, the operator path holds the repository's
release lease and re-checks current npm versions, tags, exact-shape release branches,
and canonical open PRs. A release that started or completed during local preparation
therefore invalidates the stale plan instead of racing another version onto `latest`.
A pre-release PR is closed unmerged, so its branch stays; it stops counting as in flight
once npm lists its version. A stable branch counts until its PR merges and deletes it.

Build, test, install, and release scripts are the entry points. They own stamping,
packaging, attestation, and clean-install verification; hand-rolled substitutes are
not equivalent.
