# agents in Blood

`agents` is moving from TypeScript to [Blood](https://github.com/anomalyco/blood) one command at a time.
This package builds one binary, `agents`. It runs the commands below itself and becomes the TypeScript CLI
(`dist/index.js` in the same npm package) for everything else, so moving a command never changes the others.

Runs here: `--version`, `projects list`, `devices list`, `config get` for user settings,
`repos list` for local repos, noninteractive `ps` lists with a compatible daemon, and `view --json`.

The npm package carries this binary for macOS arm64, Linux x86_64 and Linux arm64, and `agents` runs it on those
machines (`cli/docs/distribution.md`, "The Blood binary"). It must not be released before something does what every
TypeScript command does on the side and Blood skips: the update check, the system repo sync, the multiple-installs
notice, usage events and the performance log.

## Rules for moving a command

- Same stdout, stderr and exit code as TypeScript. `contract.mjs` compares both on your own machine;
  `view_compare.mjs "<typescript command>" <binary> [homes] [first seed]` compares `view --json` on made-up homes.
  The binary finds TypeScript two directories up, so give it as `<package>/dist/bin/agents`. One whose
  `dist/index.js` only exits 3 shows which cases it does not run itself.
- Return `UNPORTED` or fail with `store.Fatal` for anything not covered: a flag, `--help`, a mistake in the
  arguments, a file that does not load, or state that has to be written first. TypeScript then runs the command
  and prints its own error, so do this before printing anything.
- Read-only commands move first.
- Web requests go through `curl`, credentials through the `secrets` CLI, and session history through `sessions`.

## Where things are

- `main` picks the command; `handover` finds the package and becomes TypeScript.
- `projects`, `devices`, `config`, `repos`, `ps` and `view` are the commands.
  `accounts`, `identity`, `usage`, `installs`, `models` and
  `harness` are the parts of `view`: saved logins, who a home is signed in to, cached usage, installed versions,
  configured models, and the table of harnesses.
  `ps` asks for the optional `list-v1` projection of `ps.list`. The daemon shares the TypeScript
  grouping, cell definitions and JSON field selection. Blood fits cells at the caller’s width, lays out
  rows and headers, prints warnings and handles the waiting exit status. An older daemon omits the
  projection marker, so Blood hands over. Local tmux panes and text needing Ghostty tabs also hand
  over before printing. Terminal discovery belongs to the caller because the service PATH and macOS
  Automation grants can differ. The picker, callers with terminal hyperlinks and a different
  HOME still hand over. The projection uses plain labels even if the daemon has a terminal.
  Both renderers break equal-count ties with US English collation, so a launchd daemon
  without LANG can serve callers in any locale. Calendar dates stay local. Blood sends
  `home` and `tz` and hands over if either differs, including an explicit TZ on just one
  side. When both omit TZ they share the system time zone. Older daemons require the old
  environment array and safely hand over. New daemons read HOME and TZ from that array
  for older callers.
- When a socket read times out, the handover passes `AGENTS_DAEMON_TIMEOUT_PID` through
  `env` to Node. Exec preserves the PID. The TypeScript RPC client treats that daemon as unavailable
  for the current process so neither roster nor device reads spend another deadline on the socket.
  A child has a different PID and can still talk to the daemon.
  Config listing and device settings stay in TypeScript because they can migrate device files.
  Listing also resolves project budgets and reads the spend ledger.
  `repos` groups local and upstream changes by resource. TypeScript handles wide tables and fleet queries.
  `plugins list` stays in TypeScript until Blood checks marketplace installs and each harness’s plugin registry.
  `mcp list` needs the per-version TOML, JSON, JSONC and YAML readers to include unmanaged servers and show sync status.
- `store` reads `~/.agents` files, `daemon` and `secrets` talk to those programs, `proc` runs others, `term` colors
  and measures text, and `js` reproduces what JavaScript prints: number text, key order, `localeCompare`, dates.

## Things that look odd

- `gcm` opens AES-256-GCM itself because `std.crypto` takes 12-byte nonces only and Droid seals its login with 16.
  It only opens: it never seals anything.
- `secrets` starts through `sh`, because `secrets __serve` reads descriptor 3 and answers on 4, which `spawn_io`
  cannot pass. It asks which items exist and never for a value.
- `identity` returns addresses, ids and yes or no. No token leaves it.
- `identity` reads OpenCode 2 logins with the `sqlite3` program.
- `proc.find` skips the CLI's own shims, so `view` reports the real program.
- An installation without a record goes to TypeScript, which writes one.

## How it ships

- `.github/workflows/blood-main.yml` builds the binary on `main`, once per git tree of this directory, on a runner of
  each platform. It runs the full `scripts/check.sh` there first, then builds with `scripts/build.sh` and checks the
  binary with `scripts/verify.sh <binary>`. A failure on any platform stops every target before anything is published. Linux has no Apple
  linker or SDK, so a Mac build cannot be cross-linked, and building each on its own platform also runs it there.
- It uploads the binaries and a sha256 manifest, named by that tree hash, to the `main-attestations` release. A CLI
  release fetches the set for its own `blood/` tree and never builds one (`cli/scripts/release-blood.sh`).
- Everything that decides the output is inside this directory, so the tree hash names it: the build flags in
  `scripts/build.sh`, the compiler version and checksums in `scripts/toolchain.sh`, and dependencies in
  `package.lock`. Only the runner image (its linker and libc) is outside it.
- `BLOOD_CPU=generic`: Blood's default needs AVX2 on x86-64 and a Graviton2-class Arm CPU.
- `MACOSX_DEPLOYMENT_TARGET=14.4`: the default floor is macOS 15; 14.4 is the lowest Blood accepts.
- Linux builds need glibc 2.34 or newer because the runners link against Ubuntu 24.04's glibc.
- The Mac binary carries only the ad hoc signature Apple's linker adds. That is enough: npm and Bun do not set the
  quarantine attribute, so Gatekeeper never checks the file.

## Working here

```sh
blood/scripts/check.sh                          # what CI runs; downloads the pinned compiler once
B=$(blood/scripts/toolchain.sh)                 # the compiler itself
mkdir -p cli/dist/bin && (cd blood && "$B" build --release -o ../cli/dist/bin/agents)
node blood/contract.mjs "node $PWD/cli/dist/index.js" "$PWD/cli/dist/bin/agents"
node blood/contract.mjs --ps "node --no-warnings=ExperimentalWarning $PWD/cli/dist/index.js" "$PWD/cli/dist/bin/agents"
```

`cli/dist/index.js` has to be built first (`cd cli && bun run build`).


The `--ps` check starts the feed service in a disposable home and uses a package that exits 3
on handover. The required `scripts/check.sh` runs the quick cases with Bun from source and
needs `bun install --frozen-lockfile --cwd cli`. The full command above uses the built CLI.

Append `--timeout` to the full command to run the slow regression locally. It launches Blood
with the real TypeScript entry point and blocks only the disposable service’s event loop until
the command exits. The 32-second limit allows one 20-second RPC deadline and CLI startup.

The required `Tests / test` check runs `scripts/parity.sh` on every pull request that changes `cli/src/`. It runs the
TypeScript CLI from source against a copy of `testdata/home` and fails when `--version`, `projects list`,
`devices list`, `config get` or `repos list` no longer print what `testdata/` and the Blood tests expect. It needs
only Bun and `cli/node_modules` (`bun install --cwd cli`), not the Blood compiler. A change to `blood/` runs the full
`check.sh`, which starts with the same parity run, and `blood-main.yml` runs it again on macOS arm64, Linux x86_64
and Linux arm64 before it publishes that tree's binaries. The compiler and the locked package are cached by `scripts/toolchain.sh` and
`package.lock`. `view --json` has no parity case: its output depends on the harnesses installed on the machine.
