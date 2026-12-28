# agents in Blood

`agents` is moving from TypeScript to [Blood](https://github.com/anomalyco/blood) one command at a time.
This package builds one binary, `agents`. It runs the commands below itself and becomes the TypeScript CLI
(`dist/index.js` in the same npm package) for everything else, so moving a command never changes the others.

Runs here: `--version`, `projects list`, `devices list`, and `view --json`.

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
- `projects`, `devices` and `view` are the commands. `accounts`, `identity`, `usage`, `installs`, `models` and
  `harness` are the parts of `view`: saved logins, who a home is signed in to, cached usage, installed versions,
  configured models, and the table of harnesses.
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
  each platform with `scripts/build.sh`, and checks it there with `scripts/verify.sh <binary>`. Linux has no Apple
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
```

`cli/dist/index.js` has to be built first (`cd cli && bun run build`).
