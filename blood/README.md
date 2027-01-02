# agents in Blood

`agents` is moving from TypeScript to [Blood](https://github.com/anomalyco/blood) one command at a time.
This package builds one binary, `agents`. It runs the commands below itself and becomes the TypeScript CLI
(`dist/index.js` in the same npm package) for everything else, so moving a command never changes the others.

Runs here: `--version`, `projects list`, `devices list` (including `--ignored`), piped `devices config <name>`,
`devices config <name> <key> <value>`, `--unset` and `--fleet` with a compatible daemon, `projects edit <name>` field
changes and `projects remove` with a compatible daemon, `config get` for user settings,
limited `config set` and `config unset` with a compatible daemon,
`config list` for this machine, `repos list` for local repos, noninteractive `ps` lists and `feed` reads with a compatible daemon,
`plugins list` when piped or with `--json`, `mcp list [agent]` unless it would open the picker,
`inspect <harness>[@version] --brief [--json]`, its `--rules`, `--subagents` and `--memory` lists,
`inspect <repo> --commands|--skills|--rules|--subagents|--memory` lists unless they would open the picker,
and `view --json`.

The npm package carries this binary for macOS arm64, Linux x86_64 and Linux arm64, and `agents` runs it on those
machines (`cli/docs/distribution.md`, "The Blood binary").

## Bookkeeping

Every TypeScript command also does work on the side (`cli/src/bootstrap.ts`): the update check, the
multiple-installs notice, the system repo sync, migrations, the pending account migration message and, on macOS, the
menu bar agent. Blood does none of it. It relies on a stamp instead, and writes the same records TypeScript does. Every
command Blood runs but `--version` has a `label()` entry, TypeScript's command path for it; a command without one
goes to TypeScript.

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
it was resolved for; `AGENTS_ACTOR` still wins in Blood as it does in TypeScript. A caller the stored actor was not
resolved for (another SSH client, or local after SSH) still runs here: Blood resolves the actor itself the way
`computeActor` does, with `tailscale whois` for an SSH client or `tailscale status` for a local caller (2 s limit
each, about 30 ms on a Mac) and the first `actors:` entry in `agents.yaml` whose login, key or email matches. With no
login it records `UNRESOLVED@<machine>`, as TypeScript does. Only a stale stamp, or an unhealed one on a terminal, hands
the command over.

**The records.** For a command it runs, `record.blood` appends the `command.start` and `command.end` event lines and
the `command.end` timing sample with TypeScript's fields and key order, honouring `AGENTS_DISABLE_EVENT_LOG`,
`AGENTS_EVENTS_PATH`, `AGENTS_DISABLE_PERF`, `AGENTS_PERF_SPOOL` and `AGENTS_PERF_DIR`, the 0700 directory and 0600
file modes, and `redactArgs` (checked against TypeScript's own output in `testdata/redact.json`). Both lines are
written after the command returns, so a command that goes to TypeScript writes nothing here. A command that fails
writes its start only, as a TypeScript action that throws does. The event lines take the same `<file>.lock`
directory lock as `proper-lockfile`, treat a lock older than 5 s as stale, and wait for it up to 30 s with the same
50 to 250 ms backoff as `withFileLock`, so a busy log delays the lines rather than losing them; a write that fails
never fails the command.

Blood still runs the command, but skips both event lines, when TypeScript would do more than append or Blood cannot
write the line TypeScript would: legacy event logs still to move, a prune due within ten minutes, an events file within
64 KiB of the 10 MiB rotation, a `TZ` other than the stamp's, or a working directory longer than the 500 characters
an event value may hold. Those commands leave no audit line. Pruning, rotation and the move wait for the next command
that runs in TypeScript, which on a box that only serves fleet reads can be a while; until then Blood keeps skipping
lines rather than growing the log past the rotation size. The actor is resolved only when a line is written. Two
harness session variables at once (finding the nearer one walks the process tree) skip the timing sample too.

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
- Decide whether to hand over before sending a mutation. Never replay a write after losing its reply.
- Web requests go through `curl`, credentials through the `secrets` CLI, and session history through `sessions`.

## Config writes

`config_write` handles 68 keys for both set and unset. These cover
`interactive.host`, `auto.pool`, `browser.device`, `lead.model`, `lead.voice.bundle`,
the three summarizer settings, global and per-harness update switches, the menu
preferences and this machine's `browser.profile`, `browser.viewer` and `menubar.enabled`. It also unsets `lead.account`.
Setting that key needs the caller's account registry. Other unknown keys hand over before connecting,
except keys starting with `budget.`, `run.` or `devices.`. Blood sends those to the daemon, whose key parser refuses an
impossible one such as `run.nonesuch.model`, and then hands over. With no daemon running it hands over too.
Only a running daemon that times out or fails makes Blood print "outcome unknown", even for such a key.
Checking them in Blood would need a second copy of the CLI's key grammar: agent ids, version forms,
properties and tiers.

Blood also routes budget caps, run defaults and model tiers through the same worker.
It sends the resolved working directory for these keys. The daemon requires this field
and a typed client before accepting them. For a budget unset the worker passes that
directory to the CLI's project budget resolver. A project cap affects the reported
result even when the central setting is absent. Only the central setting is removed.
Both writers sort stored selectors using English collation. This can change the order
on systems whose default collation differs, for example Turkish I and i.

Device settings use the same worker. `config set devices.<name>.<property>` goes to the daemon, which
accepts the ten properties `config set` maps to a setting, for a valid device name.
`devices config` sends `device-set` or `device-unset` with the device name, or `null` for `--fleet`,
plus `json` and `color`, because the worker prints exactly what TypeScript prints, including the
`--device auto` pool after a role change. The daemon accepts only the 20 device-scope keys there.
User settings or unknown keys named through `devices config`, other flags, reads and the interactive menu
hand over before connecting. `config_write.test.mjs` checks Blood's list of the 20 device keys against the
CLI's. A set that would create a device file goes back to TypeScript before anything is written, so the file
and its directory get the caller's umask. A write of any key while the one-time device config migration is
pending goes back the same way, because that migration writes other devices' files. An older daemon refuses
both request forms and an older binary never sends them.

`projects edit <name>` with `--repo`, `--root`, `--path`, `--description`, `--goal`, `--rm-dir` or `--add-dir`
with `--slug`, and `projects remove|rm <name> [--json]`, send `action: "project"` with the arguments, the
resolved working directory and `color`. The worker parses them with the same commander definitions as the CLI,
moves to that directory so relative paths resolve the same way, and runs the CLI's own edit or removal. Blood
prints the worker's stdout and stderr and exits with its code. Help, `--json` edits (stdin), a bare edit
(`$EDITOR`) and `--add-dir` without `--slug` (which reads the directory's Git origin, and a service PATH may
lack `git`) hand over before connecting. A parse error, an unreadable definition or a pending migration
hands over from the worker before anything is written. Both CLIs now keep an edited definition's file mode.
`add`, `link`, `status`, `prs`, `todo`, `probe` and `pull-local` stay in TypeScript: they create files, prompt,
or use the network, Git or other machines.

The request advertises `typed: true` so the daemon knows the caller can display numbers
and lists. Older clients can send arbitrary keys but understand only string and boolean
results. The daemon keeps those clients on the original four keys. A previous daemon
refuses the new keys before writing. The caller prints the parsed input even when the
stored preference is normalized, as with menu tab order.
Blood sends one `config.write` on the feed socket (0600 inside a 0700 directory). It hands
over before connecting for flags, prompts, daemon settings and callers with `AGENTS_*`,
`GIT_*`, `EMAIL` or `XDG_CONFIG_HOME`. A failed connection, an older daemon's
`METHOD_NOT_FOUND`, or an explicit refusal before queueing (including other keys or
mismatched homes) is safe to hand over. The worker runs the same TypeScript config operation
as the CLI, including the metadata lock, machine overlays, YAML serialization, Git commit and
sync. Existing metadata files retain their permission bits. New files follow the writer's umask.
The daemon runs one worker with up to four waiting. It refuses overflow, skips disconnected
callers and declines work that waited nine seconds. At eight seconds of execution it sends
SIGTERM to the worker process group, then SIGKILL after half a second.

If a write loses its reply, Blood exits 1 with an unknown outcome. The queue lives in the
daemon process. Restarting the feed service disconnects queued callers. Exiting the daemon loses pending work and a child already running may still
finish. Check the setting before retrying. Replaying an unset can claim that no value was
set even though the first request just removed it.

`scripts/check.sh` compares disposable Git homes and tests a dropped reply. After building the
CLI, run `node config_write.test.mjs <blood-binary> --built --timeout` from this directory
to include a full 20-second timeout and concurrent roster and feed reads. Replace `--timeout`
with `--private` to reverse caller and service umasks or `--failures` for the slow interruption,
queue and filesystem tests on Linux. Use `--keys` to compare every central key, and add
`--previous <path-to-previous-cli-dist>` to exercise the older daemon's explicit refusal.
For budgets and run defaults use `--built --defaults --previous <previous-dist>`
with the previous Blood binary at `<previous-dist>/bin/agents` to check both upgrade orders.
For device settings use `--built --devices --previous <previous-dist>`. It also compares the previous
TypeScript and the current TypeScript with Blood for every valid and invalid form.
For projects use `--built --projects --previous <previous-dist>`. It compares the current TypeScript with
Blood, because the previous one rewrote an edited definition with the writer's umask.

## Where things are

- `main` picks the command; `handover` finds the package and becomes TypeScript; `record` checks the stamp and
  writes the event and timing lines. `record.test.mjs` runs the built binary with both logs on.
  Every command goes to TypeScript when HOME is not a canonical absolute path (a trailing `/`, `//`, `.` or `..`),
  because TypeScript joins it with `path.join`, which normalises it.
- `projects`, `devices`, `config`, `repos`, `ps`, `feed`, `plugins`, `mcp`, `inspect` and `view` are the commands.
  `accounts`, `identity`, `usage`, `installs`, `models` and
  `harness` are the parts of `view`: saved logins, who a home is signed in to, cached usage, installed versions,
  configured models, and the table of harnesses.
  `devices.list` serves dismissal records and device config entries from the same readers as TypeScript.
  Blood formats the ages, values and source labels. Config migrations, interactive menus, edits and
  incompatible daemons go to Node. The existing `fleet.list` serves stats only. Both `--health` forms
  stay in TypeScript because they write reachability and local status and may run SSH probes.
  `ps` asks for the optional `list-v1` projection of `ps.list`. The daemon shares the TypeScript
  grouping, cell definitions and JSON field selection. Blood fits cells at the caller’s width, lays out
  rows and headers, prints warnings and handles the waiting exit status. An older daemon omits the
  projection marker, so Blood hands over. A peer answering a fleet sweep (`AGENTS_SESSIONS_LOCAL=1`) runs here
  as a local read with a 1 ms age, so the daemon scans afresh instead of serving its snapshot, as the sweep requires. Local tmux panes and text needing Ghostty tabs also hand
  over before printing. Terminal discovery belongs to the caller because the service PATH and macOS
  Automation grants can differ. The picker, callers with terminal hyperlinks and a different
  HOME still hand over. The projection uses plain labels even if the daemon has a terminal.
  Both renderers break equal-count ties with US English collation, so a launchd daemon
  without LANG can serve callers in any locale. Calendar dates stay local. Blood sends
  `home` and `tz` and hands over if either differs, including an explicit TZ on just one
  side. When both omit TZ they share the system time zone. Older daemons require the old
  environment array and safely hand over. New daemons read HOME and TZ from that array
  for older callers.
  `config list` gathers run defaults, user settings, this machine's device settings, the daemon's services file,
  rule presets and spend caps, including those in `agents.yaml` files above the working directory.
  `repos` groups local and upstream changes by resource. TypeScript handles wide tables and fleet queries.
  `plugins` finds plugins in the system, user, extra and project repos and checks each harness's plugin directory
  and Droid's registry. A terminal on both stdin and stdout gets TypeScript's picker.
  `mcp` reads the central server files, `agents.yaml` and each installed version's own config: JSON, JSONC, YAML
  and TOML. A terminal on both stdin and stdout gets TypeScript's picker.
- `feed` uses `feed.list` for the same ranked blocks, stall policy and activity as TypeScript.
  The caller renders ages, colors, masthead spacing, hints and warnings. Plain reads include
  peer blocks. The warm fan-out has no peer status posts, so nonlocal `--filter updates`
  and grouped `--filter all` text stay in TypeScript for SSH with the caller’s environment.
  For nonlocal flat combined text Blood sends `acceptPeerUpdates: false`. The daemon
  checks the same blocks without applying stall policy first. If no matching local block
  is guaranteed to remain, it declines before answering anything, even if a peer might
  have a block. This keeps the suppression digest with the caller that prints it.
  Older daemons reject the extra parameter before gathering. Combined JSON contains only blocks.
  Local reads can show both lanes. Caller-only environment overrides, an incompatible daemon,
  explicit devices, dispatch, controls and subcommands hand over before output.
- Each daemon call names its deadline, after which TypeScript answers without the daemon. `devices.list` reads
  local files and waits 1 s. `ps.list` and `feed.list` gather and wait 5 s: on a worker with a real session history
  a healthy local `feed.list` took 0.9 to 1.6 s and a fleet one up to 1.8 s (2027-01-02), so a stall costs 5 s instead
  of 20. `fleet.list` waits 9 s because the daemon may probe stale peers inline for up to 8 s and TypeScript would
  probe them all again. `config.write` keeps TypeScript's 20 s so a write is never abandoned half-way.
- When a socket read times out, the handover passes `AGENTS_DAEMON_TIMEOUT_PID` through
  `env` to Node. Exec preserves the PID. The TypeScript RPC client treats that daemon as unavailable
  for the current process so roster, feed and device reads avoid spending another deadline on the socket.
  A child has a different PID and can still talk to the daemon.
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
- `store.prepared` sends a command to TypeScript when `~/.agents` lacks a directory TypeScript creates on every
  config read, or `~/.agents` or `.system` is not mode 700, because TypeScript would create or chmod it first.
- `installs.versions` asks a shared binary for its version only for `view`. `plugins list` never does, so with no
  link or default it picks the newest label, as TypeScript does when nothing has asked the binary yet.
- `mcp_toml` reads the TOML that Codex and Grok write and sends anything else to TypeScript: arrays of tables,
  multi-line strings, dates, and every file `smol-toml` refuses, such as a key set twice. A file TypeScript cannot
  parse lists no servers, so guessing there would print servers TypeScript does not.
- `mcp` sends a JSON config that starts with `{` but does not parse to TypeScript, and treats any other text as
  no servers, which is what `JSON.parse` leads TypeScript to. Goose's YAML config always lands in that second case.
- `mcp` goes to TypeScript when one server directory holds two skipped files or two files naming the same
  server. TypeScript takes files in the order `readdir` returns, which depends on the file system, while
  `std.sys.Fs.list` sorts by name, so either case could print the warnings or pick the server in another order.
- `term` paints the way chalk does: a style closes before every line break (`\n` or `\r\n`) and opens after it,
  and a close code already inside the text reopens the style. Every command colors through it, so a value with
  a newline, such as an MCP command, prints what TypeScript prints.
- `mcp` and `plugins` send numeric, non-ASCII and `Object.prototype` names to TypeScript: JavaScript orders the
  first, `localeCompare` orders the second, and the third find a server on every object.
- `config list` goes to TypeScript whenever TypeScript would first move device settings to their new homes:
  an `auto-launch.json` or `ignored.json`, a device doc with `agents`, `isolatedAgents`, `defaultBrowserProfile`
  or an empty `config`, a `config` under `fleet.devices`, `fleet.discovery`, `fleet.ignored`, `hosts`, or an
  account scoped to a device. It also goes there with `--device`, which reads another machine's settings.
- `config list` sums today's spend from the ledger. Each line stores the local day it was written on, so only
  today needs a time zone: `std.time.local` asks the system for it, and the command goes to TypeScript when `TZ`
  names no zone file under `/usr/share/zoneinfo` or `/etc/localtime` is missing, because Node would then guess.
  `lists.test.mjs` compares the sum under zones on both sides of UTC's date and, when one exists at that moment,
  a zone whose date would change if daylight saving time were ignored. That last zone exists only for a few
  hours a day, so a daylight saving mistake fails the test only in those hours.
- `harness` copies TypeScript's harness facts: commands, packages, paths, credential files, login and worker
  hints, modes, capability limits and providers, plus the capability, mode and effort names in `inspect` and
  `models`. `scripts/harness-parity.ts` reads both and fails `parity.sh` on any difference, so a change to the
  TypeScript table alone fails CI. Which harnesses keep their binary outside the version directory (Droid,
  Muse, Warp) is code in TypeScript, not a table, so it is not compared.
- `installs.exists` follows symlinks, as `fs.existsSync` does, so a broken shim or `.bin` link counts as missing.
  Where TypeScript reads a link on purpose, the `~/.<harness>` config link in `inspect` and `view`, Blood reads it
  with `read_link` too.
- `inspect --brief` reads the capability and mode table in `harness`. `inspect.test.mjs` checks it against the
  live TypeScript on both sides of every version limit of each harness Blood runs; Droid's limits are not
  covered because Droid goes to TypeScript. It goes to TypeScript in four cases.
  - A harness with no managed binary but a program of that name on `PATH`: TypeScript runs its `--version` and
    caches the answer.
  - Several versions with a binary and no default: TypeScript takes the first one `readdir` returns.
  - Droid, Muse, Warp and Grok, whose binaries live outside the version directory.
  - Any target that is not an exact lowercase harness id with `latest`, `oldest`, `default`, `pinned` or an
    installed version. Those go through fuzzy names, repo aliases and paths.
  Every other form of `inspect` (the full view, `--json` without `--brief`, the other resource lists, and
  details) still runs in TypeScript. TypeScript also refreshes the models cache when it prints the text view; Blood
  reads the cache as `view` does and writes nothing.
- Node, which runs the published CLI, lists a directory sorted by bytes: libuv sorts what `scandir` returns.
  Bun does not, so under `bun cli/src/index.ts` the same TypeScript lists in file-system order.
  `std.sys.Fs.list` sorts by bytes too, so `inspect.test.mjs` runs TypeScript as a Node bundle that
  `check.sh` builds with `bun build`. The older notes here that hand over on "`readdir` order" were written
  against Bun and could follow Node instead.
- `inspect --rules`, `--subagents` and `--memory` with `--json` read the same layers as TypeScript's
  `listResources` and `listMemoryFacts`: the project `.agents`, `~/.agents`, `~/.agents/.system`, then enabled
  extra repos (not for memory). They go to TypeScript when a resource profile is active, when a frontmatter
  block does not parse in Blood's YAML reader, for a memory name outside ASCII (TypeScript sorts those by
  locale) and for a memory line outside ASCII longer than 80 bytes (TypeScript cuts it by UTF-16 unit).
  Descriptions trim the way JavaScript's `trim` does, including no-break spaces and a byte order mark.
- `inspect <repo>` lists read one directory, as TypeScript's `readResourceDir` does, for `user`, `system`,
  `project`, an enabled extra repo, or a path to a `.agents` directory or a DotAgents root. Repo rules read
  `rules/subrules` when it exists. A repo list goes to TypeScript for a name outside ASCII and for two entries
  with the same name, which TypeScript keeps in directory order. Without `--json`, a list goes to TypeScript
  when both stdin and stdout are terminals and it has items, because TypeScript opens a picker there.
  `check.sh` compares one case per behaviour, because each case starts TypeScript. Add `--full` to
  `node inspect.test.mjs <binary> <home> <typescript>` to compare every repo target with every kind, in JSON
  and text, at 60, 70 and 200 columns and under a terminal.
- `plugins` sends a project `.agents` that has its own `.git` to TypeScript, which runs Git to see whether it is
  a checkout of the user or system repo.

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
node blood/contract.mjs --ps "node --no-warnings=ExperimentalWarning $PWD/cli/dist/index.js" "$PWD/cli/dist/bin/agents"
node blood/contract.mjs --feed "node --no-warnings=ExperimentalWarning $PWD/cli/dist/index.js" "$PWD/cli/dist/bin/agents"
```

`cli/dist/index.js` has to be built first (`cd cli && bun run build`).


The `--ps` and `--feed` checks each start the feed service in a disposable home and use a package that exits 3
on handover. The required `scripts/check.sh` runs the quick cases with Bun from source and
needs `bun install --frozen-lockfile --cwd cli`. Each full command above uses the built CLI.

Append `--coverage` to the full `--feed` command for a multi-machine exit-3 matrix.
It prints each handover with its arguments and expected reason and fails on unexpected exits.

Terminal cases run through `terminal.py`. It closes its own end of the terminal only after the last read, because macOS
drops unread output about 0.5 seconds after every writer has closed.

Append `--timeout` to either full command to run the slow regression locally. It launches Blood
with the real TypeScript entry point and blocks only the disposable service’s event loop until
the command exits. It expects TypeScript's answer after the 5-second gather deadline and within 20 seconds.

The required `Tests / test` check runs `scripts/parity.sh` on every pull request that changes `cli/src/`. It runs the
TypeScript CLI from source against a copy of `testdata/home` and fails when `--version`, `projects list`,
`devices list`, `devices config`, `config get`, `repos list` or `inspect claude --rules|--subagents|--memory --json` no
longer print what `testdata/` and the Blood tests expect. It needs Node, Bun and `cli/node_modules`
(`bun install --cwd cli`), not the Blood compiler. A change to `blood/` runs the full
`check.sh`, which starts with the same parity run, and runs it again on an arm64 Mac after the change reaches `main`
(`.github/workflows/blood-macos.yml`). The compiler and the locked package are cached by `scripts/toolchain.sh` and
`package.lock`. `view --json` has no parity case: its output depends on the harnesses installed on the machine.
