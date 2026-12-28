# agents in Blood

`agents` is moving from TypeScript to [Blood](https://github.com/anomalyco/blood) one command at a time.
This package builds one binary, `agents`. It runs the commands below itself and becomes the TypeScript CLI
(`dist/index.js` in the same npm package) for everything else, so moving a command never changes the others.

Runs here: `--version`, `projects list`, `devices list`, `config get` for user settings,
`repos list` for local repos, and `view --json`.

The npm package does not include this binary yet.

Before it does, something has to do what every TypeScript command does on the side and Blood skips: the update
check, the system repo sync, the multiple-installs notice, usage events and the performance log.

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
- `projects`, `devices`, `config`, `repos` and `view` are the commands.
  `accounts`, `identity`, `usage`, `installs`, `models` and
  `harness` are the parts of `view`: saved logins, who a home is signed in to, cached usage, installed versions,
  configured models, and the table of harnesses.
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

## Working here

```sh
blood/scripts/check.sh                          # what CI runs; downloads the pinned compiler once
B=$(blood/scripts/toolchain.sh)                 # the compiler itself
mkdir -p cli/dist/bin && (cd blood && "$B" build --release -o ../cli/dist/bin/agents)
node blood/contract.mjs "node $PWD/cli/dist/index.js" "$PWD/cli/dist/bin/agents"
```

`cli/dist/index.js` has to be built first (`cd cli && bun run build`).

The required `Tests / test` check runs `scripts/parity.sh` on every pull request that changes `cli/src/`. It runs the
TypeScript CLI from source against a copy of `testdata/home` and fails when `--version`, `projects list`,
`devices list`, `config get` or `repos list` no longer print what `testdata/` and the Blood tests expect. It needs
only Bun and `cli/node_modules` (`bun install --cwd cli`), not the Blood compiler. A change to `blood/` runs the full
`check.sh`, which starts with the same parity run, and runs it again on an arm64 Mac after the change reaches `main`
(`.github/workflows/blood-macos.yml`). The compiler and the locked package are cached by `scripts/toolchain.sh` and
`package.lock`. `view --json` has no parity case: its output depends on the harnesses installed on the machine.
