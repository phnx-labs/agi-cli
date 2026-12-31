# agents in Blood

`agents` is moving from TypeScript to [Blood](https://github.com/anomalyco/blood) one command at a time.
This package builds one binary, `agents`. It runs the commands below itself and becomes the TypeScript CLI
(`dist/index.js` in the same npm package) for everything else, so moving a command never changes the others.

Runs here: `--version`, `projects list`, `devices list`, and `view --json`.

The npm package does not include this binary yet.

## Bookkeeping

Every TypeScript command also does work on the side (`cli/src/bootstrap.ts`): the update check, the
multiple-installs notice, the system repo sync, migrations, the pending account migration message and, on macOS, the
menu bar agent. Blood does none of it. It relies on a stamp instead, and writes the same records TypeScript does.

**The stamp.** `~/.agents/.cache/startup-stamp.json`, written by `cli/src/lib/startup/stamp.ts` once a command's
action has finished, when its startup work ran and left nothing to tell the user: no help or version request, no
read-only preview, neither `AGENTS_SKIP_MIGRATION=1` nor `AGENTS_CLI_DISABLE_AUTO_UPDATE`, no upgrade waiting to be
offered, no migration this run, no pending account migration message and no failure in that block. A dev build sets
both variables, so it never stamps. `at` is when startup began. Blood runs a command only when the stamp names the
version in its own `package.json` and `at` is under an hour ago; otherwise it hands the command over and TypeScript
does the work and stamps again. The file is replaced atomically, mode 0600, and costs nothing extra because the
provenance it copies is already cached by then.

The stamp also carries what Blood cannot get cheaply for the event lines: the OS user name (`getpwuid`), the IANA
zone name (ICU) for the `TZ` it was written under, and the actor, which TypeScript resolves with `tailscale whois`
or `tailscale status` (up to 2 s each). The actor is stored only when this process resolved it, with the SSH client
it was resolved for; `AGENTS_ACTOR` still wins in Blood as it does in TypeScript. A different `TZ` or SSH client hands
the command over, and the next stamp covers it.

**The records.** For a command it runs, `record.blood` appends the `command.start` and `command.end` event lines and
the `command.end` timing sample with TypeScript's fields and key order, honouring `AGENTS_DISABLE_EVENT_LOG`,
`AGENTS_EVENTS_PATH`, `AGENTS_DISABLE_PERF`, `AGENTS_PERF_SPOOL` and `AGENTS_PERF_DIR`, the 0700 directory and 0600
file modes, and `redactArgs` (checked against TypeScript's own output in `testdata/redact.json`). Both lines are
written after the command returns, so a command that goes to TypeScript writes nothing here. A command that fails
writes its start only, as a TypeScript action that throws does. The event lines take the same `<file>.lock`
directory lock as `proper-lockfile`, treat a lock older than 5 s as stale, and wait for it up to 30 s with the same
50 to 250 ms backoff as `withFileLock`, so a busy log delays the lines rather than losing them; a write that fails
never fails the command.

Blood hands the command over, before printing, when TypeScript would do more than append: legacy event logs still
to move, a prune due within ten minutes, an events file within 64 KiB of the 10 MiB rotation, two harness session
variables at once (finding the nearer one walks the process tree), or a working directory longer than the 500
characters an event value may hold.

TypeScript runs the interactive shim self-heal only when stdin and stdout are terminals, and the stamp records whether
it ran (`healed`). On a terminal Blood needs a stamp with `healed: true`, so the first terminal command after a
scripted one goes to TypeScript, heals and stamps again; a script runs in Blood under either stamp.

The system repo sync TypeScript starts in the background at most every five minutes runs only when TypeScript does,
so while Blood serves every command it runs about once an hour, when the stamp expires.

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

- `main` picks the command; `handover` finds the package and becomes TypeScript; `record` checks the stamp and
  writes the event and timing lines.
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

## Working here

```sh
blood/scripts/check.sh                          # what CI runs; downloads the pinned compiler once
B=$(blood/scripts/toolchain.sh)                 # the compiler itself
mkdir -p cli/dist/bin && (cd blood && "$B" build --release -o ../cli/dist/bin/agents)
node blood/contract.mjs "node $PWD/cli/dist/index.js" "$PWD/cli/dist/bin/agents"
```

`cli/dist/index.js` has to be built first (`cd cli && bun run build`).
