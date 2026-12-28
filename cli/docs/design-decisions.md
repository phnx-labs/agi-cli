# Design decisions

The owner's standing product and design calls for `agents`. A cleanup, a refactor,
or an automated simplification pass reads this file first and treats every entry
as a constraint, not a suggestion. A smaller or more uniform design is not a reason
to override one; changing an entry is an owner decision, recorded here in the same
PR that acts on it.

Why this exists: automated passes optimize for fewer lines and fewer concepts, and
that pressure removes things the owner chose on purpose. It has happened: the
how-to guides in this directory were deleted by an over-aggressive docs sweep on
2026-08-25 and restored on 2026-08-28.

## Kept on purpose

| Decision | What it rules out | Where it lives |
|---|---|---|
| `-D, --device <name>` is the one routing flag for running a command on another machine | Renaming it to `--host`, or adding `--host` as an alias. `--host` is rejected on purpose (`cli/src/lib/hosts/option.test.ts`); the standalone engines take `--host` | `cli/src/lib/hosts/option.ts` |
| `agents feed` stays a first-class group: `feed watch --json` is the operator stream AGI EXT and AGI Menu consume, and `feed post`/`answer` are how agents reach the owner | Folding it into `sessions`, or deleting it as "UI plumbing" | `cli/AGENTS.md` §feed, `cli/src/lib/feed/` |
| Noun-then-verb command shape, `--json` on every data command, and `examples` in help for non-trivial commands | Flattening verbs to the top level or trimming help to save lines | root `AGENTS.md` §CLI surface conventions |
| One scheduler and one executor (the daemon) for anything that acts on the fleet | Moving a timer or action loop into a UI surface | `cli/docs/specifications.md` §Scheduling & execution singularity |
| Credentials are keyed on device role; a headed box never falls back to the setup-token | A "native login expired, use the token" fallback | `cli/docs/credential-management.md` invariant 7 |
| CI and release latency bars R1-R5 | Raising a bar or adding a helper rebuild to the CLI release | root `AGENTS.md` §OWNER REQUIREMENTS |
| The comment ceiling in `scripts/comment-budget.json` only goes down | Raising it to fit a change | `scripts/comment-lines.ts` |

## Removed on purpose

Do not reintroduce these, and do not "restore" them as a cleanup.

| Removed | Replacement | Record |
|---|---|---|
| `agents hosts` | `agents devices` (`register`, `list`), `agents ps`, `agents ssh --all` | `cli/src/lib/startup/command-registry.test.ts` |
| `agents monitors` | none | PHNX-4241 |
| `agents humans`, `reminders`, `modes`, `feedback`, `restore` | the account owner path; `remove --restore` | PHNX-4267, `RETIRED_TOP_LEVEL_COMMANDS` |
| `agents artifacts` and the share Worker | the standalone `artifacts` CLI | PHNX-3992 |
| Installing `gemini` | `antigravity` | `cli/AGENTS.md` §Supported harnesses |
| `agents route` / `routes` and the `routers` resource kind | none; nothing read a router | owner decision 2026-10-11, PHNX-4227 |
| `agents registry`, `packages` (incl. `packages materialize`), `search`, `install`, and the schema-v3 agent-package materializer | `agents plugins add`, `skills add`, `mcp add` (bare `mcp add <name>` still looks the server up in the MCP registry) | owner decision 2026-10-11, PHNX-4227 |
| `agents tmux` | `agents ps focus`, `agents run auto --resume`, `agents send --channel session`; raw `tmux -S <socket>` for anything else | owner decision 2026-10-11, PHNX-4227 |
| `agents message`, `mailboxes` (`mailbox`) | `agents send --channel mailbox` or `--channel session`; `agents cloud message` for a cloud task | owner decision 2026-10-11, PHNX-4227 |
| `agents traces` and the run-exit / feed / owner-send trace auto-sync (`--no-trace-sync`, `AGENTS_NO_TRACE_SYNC`) | none | owner decision 2026-10-11, PHNX-4227 |
| `agents webhooks serve`, `daemon webhooks`, `daemon funnel`, the `webhook-receiver` daemon service and webhook handlers (`~/.agents/webhooks/*.yml`) | none; the interim `agents routines webhook` went with routines (see below) | owner decision 2026-10-11, PHNX-4227 |
| `agents logs` | `agents events logs` (run-log viewer) | owner decision 2026-10-11, PHNX-4227 |
| `agents trash` | `agents remove --restore [target]` | owner decision 2026-10-11, PHNX-4227 |
| `agents browser`, `agents computer`, `agents secrets`, `agents sessions`, with no alias, passthrough or forwarder; each exits 1 naming its replacement | the standalone `browser`, `computer`, `secrets`, `sessions` CLIs; agents-owned `sessions` verbs moved to `agents ps` (`stop`, `focus`, `detach`, `migrate`, `migrations`, `preview`, `watch`), `agents run auto --resume`, `agents send --channel session`, `agents fork`, `agents daemon index` (since folded into the daemon's own index upkeep, PHNX-4818), `agents insights resources`, `bun cli/scripts/provision-session-backup.ts` | owner decision 2026-10-12, PHNX-4227, `removedToolGroupMessage` |
| `devices.<name>.computer.host` and `agents computer --device` fleet resolution | `computer --host <address>` | owner decision 2026-10-12, PHNX-4227 |
| `agents menubar setup`, `enable`, `status`, `doctor`, and the `menubar.disabled` sentinel | automatic install on any `agents` run; `agents doctor` (`menubar` findings); `agents config set menubar.enabled <bool>`. `menubar` is hidden and keeps only `snapshot`, `update`, `restart`, `disable` for AGI Menu | owner decision 2026-10-11, PHNX-4227 |
| `heal.repairedManifests` in `agents sync --json`, and sync rewriting a plugin's `plugin.json` in a DotAgent repo | the installed copy is repaired at install, with a warning naming the plugin; sync never writes to a source repo | owner request 2026-11-27 (sync must not touch the user's setup) |
| Routines, removed in 1.23.29 because they never worked reliably: `agents routines` and its `jobs`/`cron` aliases (incl. `routines devices`, `routines webhook`), routine YAML under `~/.agents/routines/` and project `.agents/routines/`, project routine sync and per-device routine placement, the daemon `scheduler` and `catchup` services, the `scheduler.enabled` device key, `agents cloud run --on <event>` (with `--action`, `--label`, `--name`), `agents prune cleanup runs`, the fleet manifest `routines:` key (and `agents devices capture` recording it), routine owner notifications, `routine.start`/`routine.end` feed events and `agents events --module routine`, the `routines` array in `agents menubar snapshot --json`, `recentRuns` in the `agents factory` snapshot, `jobCount` in `agents daemon status`, `detachedChildren` in `agents daemon stop --json`, the `--routine`/`--routines` filters on `agents ps`, `agents ps focus` and the session browser, the `origin`/`routineName` fields on `agents ps --json` rows, resolving a session by its routine run id, the `fleet` placement kind (`--where fleet`), the `agents inspect --routines`/`--routine` drill-down, and the `[routine · name]` session origin tag | schedule with OS cron, a systemd timer, or launchd, and have it call `agents run` headlessly | owner decision 2026-10-17 |
| Workflows, removed because nothing used them (no `agents workflows` call and no workflow run in 30 days of sessions; the one scheduled caller died with routines): `agents workflows` (`list`, `add`, `remove`, `view`), `agents run <workflow-name>` dispatch of a `WORKFLOW.md` bundle (orchestrator prompt, bundled subagents/skills/plugins, `tools:`/`mcpServers:`/`allowedAgents:` scoping, `secrets:` auto-injection, `loop:` and `for_each:` frontmatter), the `workflows` capability and resource kind, workflow sync into version homes and project agent dirs, `agents sync --workflow`, `agents view --workflows`, `--resources workflows`, `agents doctor --kind workflows`, `agents inspect --workflows`/`--workflow`, and the `workflows` fields in `agents sync --json`, `agents view --json` and `agents doctor --json` | a skill, subagent or plugin for the reusable prompt; a shell loop around `agents run` for iteration; `agents teams` for fan-out | owner decision 2026-12-08, `RETIRED_TOP_LEVEL_COMMANDS` |
| Recordings, removed because nothing used them (one `agents recordings` call in 30 days of sessions; the only watcher stopped publishing in October with 69 files stuck in its queue unnoticed): `agents recordings` (`watch`, `unwatch`, `list`, `upload`), the daemon `recordings` service that watched a CleanShot export folder, transcoded settled videos with ffmpeg and published them as org-only artifacts, and the `services.recordings` toggle in `~/.agents/daemon/services.yaml` (a leftover key is ignored). The ledger under `~/.agents/.history/recordings/` and pages already published are left in place | `artifacts share` from the standalone `artifacts` CLI for a one-off publish | owner decision 2026-12-08, `RETIRED_TOP_LEVEL_COMMANDS` |
| `agents events audit` (with `list`, `verify`), `events stats`, `events rotate` | `agents events --include runs`; `agents events --limit 0 --json`; retention runs by itself once a day (`maybePruneLocked`, `cli/src/lib/feed/events.ts`) | owner decision 2026-12-28, PHNX-4818 |
| `agents ps preview`, `ps migrate` (alias `relocate`), `ps migrations` and the migration ledger, the remote-preview requester cache (`session_remote_preview_cache`), `agents sync status`, `agents auth space` (`list`, `create`, `members`, `invite`, `role`, `remove`) | the standalone `sessions preview <id>` (`--host` for another machine); nothing relocates a running session; `agents sync --status` (same `--json`, `--yes`, `--cwd`); spaces have no CLI | owner decision 2026-12-28, PHNX-4818 |
| `agents fleet` (alias of `devices`, with `fleet run`, `status`, `update`) | `agents devices`; `agents ssh --all <cmd>`; `agents devices list --health`; `agents upgrade --all` | owner decision 2026-12-28, PHNX-4818 |
| `agents devices add`, `unignore`, `ignored`, `status`, `role`, `describe`, `render` | `devices register <name> [target] [--platform]`; `devices register <name>`; `devices list --ignored`; `devices list --health`; `devices config <name> role\|description <value>`; `devices sync` writes the SSH config | owner decision 2026-12-28, PHNX-4818 |
| `agents devices run`, `update`, `harnesses`, `accounts`, `ping`, `apply` | `agents ssh --all <cmd>`; `agents upgrade --all [version]`; `agents view --device all`; `agents accounts list --fleet`; `agents doctor --devices --refresh`; `agents sync --device all` (plus `agents add <agent> --device all` for a missing agent). Not carried over from `apply`: the one-step `--plan` preview (use `agents sync <agent> --dry-run` per agent) and `--provision-secrets` (copy each account with `agents accounts sync <name> <device>`); native logins stay per box, as they already did | owner decision 2026-12-28, PHNX-4818 |
| `agents devices capture`, `snapshot`, `worktrees`, and the fleet manifest behind `apply` (`lib/fleet/{apply,capture,manifest,auth-sync}.ts`) | none; nothing called them outside their own commands | owner decision 2026-12-28, PHNX-4818 |
| `teams active/resume/doctor/remove/pr-watch`, `projects set/save/import/pull`, `repo`, `repos init/status/view/sync`, `plugins marketplaces/view`, `mcp view` | `teams list --active`, `teams message`, `doctor --teams`, `teams disband` (no PR watcher), `projects edit` (including JSON stdin), `projects add --from-linear`, `repos pull --project`, `repos add --init`, `repos list`, `inspect`, `sync`, `plugins list --marketplaces` | owner decision 2026-12-28, PHNX-4818 |
| `agents run` loops: `--loop`, `--resume-checkpoint`, `--max-iterations`, `--budget`, `--until`, `--interval` | a harness's own loop or goal command, or a shell loop around `agents run`; spend caps stay in `agents.yaml` `budget:` | owner decision 2026-12-28, PHNX-4818 |
| Rented boxes on `agents run`: `--lease`, `--box`, `--keep-box`, `--fresh`, `--reuse`, `--bare`, `--tailscale`, `--no-tailscale`; and `agents devices lease` (`list`, `prune`, `setup`, `stop`), `devices list --all`, the leased-box fallback in `agents ssh`, `lease.secretsBundle` in `agents.yaml`, `AGENTS_LEASE_SECRETS_BUNDLE` and `lib/crabbox/` | `agents devices register` for a box you rent, then `--device <name>` | owner decision 2026-12-28, PHNX-4818 |
| `agents run --cloud`, `--provider`, `--repo`, `--branch`, `--cloud-env` | `agents cloud run`, the same dispatch | owner decision 2026-12-28, PHNX-4818 |
| `agents run --where` | `--device <name>`, `--device auto`, `--local` | owner decision 2026-12-28, PHNX-4818 |
| `agents run --acp` and the Agent Client Protocol client | `agents run --json`, which prints each harness's own events rather than ACP's shared format | owner decision 2026-12-28, PHNX-4818 |
| `agents daemon status`, `daemon services` (with `list`, `enable`, `disable`, `restart`), `daemon reload`, `daemon enable`, `daemon disable`, `daemon doctor`, `daemon logs level`, and the `daemon index` group (`roots`, `optimize`, `backfill tools\|resources\|titles`) | bare `agents daemon [--json]` (status fields unchanged plus `serviceRows`); `agents config set daemon.enabled true\|false`; `agents config set daemon.services.<id> on\|off` (a running daemon reloads; a service off at boot starts on the next restart); `agents daemon restart [service]`; `agents config set daemon.logLevel <level>` (a running daemon reloads); `agents doctor` (`daemon` findings); index upkeep runs in the daemon's session-index tick with no command, and `index roots` had no reader | owner decision 2026-12-28, PHNX-4818 |
| `agents setup accounts`, `setup fleet`, `setup term`, `setup url-scheme` (`register`, `status`, `unregister`), `setup alias`, `setup beta`, `setup mine` with the white-label brand machinery (`AGENTS_BRAND`, `brands:` in `agents.yaml`, per-brand disabled commands and profile), `setup session-backup`, the `beta.enabled` key and the beta gate on `agents factory` (now hidden and ungated) | `agents accounts add <harness> [name]`; `agents devices sync`; `agents setup tools --tool term`; `agents setup` registers the agents:// scheme (in a terminal on a personal or desktop device, never over another app's handler), `agents doctor` reports a missing one on a personal or desktop device (`url-scheme`), `agents uninstall` removes it; none for alias, beta or mine (a shell alias covers the first); `bun cli/scripts/provision-session-backup.ts` for the operator Worker deploy. The `agents setup` hub runs each of these replacements as its phase | owner decision 2026-12-28, PHNX-4818 |
| `agents update`, `import`, `prune`, `rm`, `purge` | `agents add --update [target]`, `agents add --import <agent>`, `agents remove`; `agents doctor --fix [target]` for cleanup; `agents remove --restore [target]` for trash | owner decision 2026-12-28, PHNX-4818 |
| `agents prune trash empty`, `trash empty` | none; trash is retained | owner decision 2026-12-28, PHNX-4818 |
| `agents models set`, `models tier`, `config budget` | `agents config set`, `unset`, `list` with `run.<agent@version>.model`, `.mode`, `.tier.<tier>` and `budget.<cap>`; read-only `models` includes tiers | owner decision 2026-12-28, PHNX-4818 |
| `agents harness edit`, `view`, `show`, `fork`, `rename`, `harnesses` | `harness add <existing>` edits; `harness list <name>` inspects; `harness add <name> --to-host <native> --model <id>` creates a custom harness; rename is dropped | owner decision 2026-12-28, PHNX-4818 |
| `agents accounts migrate` | `agents doctor --fix accounts` previews and confirms the locked, resumable conversion; startup remains plan-only | owner decision 2026-12-28, PHNX-4818 |
| `agents commands`, `hooks`, `skills`, `rules`, `memory`, `permissions` (and `perms`), `subagents`, `clis` | edit the file under `~/.agents`, `agents sync` installs it, `agents inspect <target> --<kind> [name]` shows it. `rules switch` is `agents config set rules.<agent@version>.preset <name>` (stored as `versions.<agent>.<version>.rulesPreset`). `hooks profile` is `agents insights perf hooks`. `clis install` is `agents setup tools` (`--tool`, `--dry-run`, `--yes`, `--force`). `refresh-rules` stays hidden. Gone with no replacement: choosing resources per agent version when adding (`-a`, `--names`; `agents sync <agent@version> --<kind> <names>` still picks what one version installs) or removing from one version, importing a native settings file (`permissions add <settings.json>` with `--replace` and `--allow-broad-permissions`), `rules view --scope project`, the preset picker, `rules remove`, and the `-y` short flag of `clis install` | owner decision 2026-12-28, PHNX-4818 |

## Decided, not yet removed

These are owner decisions whose code still exists. Carrying them out is a planned
change with its own PR, never a side effect of a cleanup.

| Decision | Current state | Record |
|---|---|---|
| `trace` stops being a top-level noun | still registered (`traces` was removed, PHNX-4227) | `cli/docs/surface-census.md` (2026-09-06) |
| 23 visible command groups: `run`, `ps`, `fork`, `send`, `feed`, `teams`, `projects`, `devices`, `ssh`, `accounts`, `add`, `remove`, `use`, `view`, `upgrade`, `sync`, `inspect`, `doctor`, `config`, `repos`, `plugins`, `mcp`, `setup`. `lead`, `daemon`, `events`, `harness`, `auth`, `models`, `uninstall`, `insights`, `trace` and the commands AGI Menu calls (`menubar`, `cloud message`, `setup browser\|computer\|secrets`) stay but are hidden | `help.test.ts` pins the 23; the other `cloud` commands, the 11 `insights` commands and `trace` stay until their replacements exist | owner decision 2026-12-28, PHNX-4818 |
| `agents` moves from TypeScript to Blood one command at a time, read-only commands first. The Blood binary runs what has moved and becomes `dist/index.js` for the rest, so both print the same | `blood/` runs `--version`, `projects list`, `devices list` and `view --json`; the npm package does not include it yet | owner decision 2026-12-28, PHNX-4818 |
| Every removed command exits 1 and names its replacement on stderr, from one table | the table exists (`REMOVED_COMMANDS`, `cli/src/lib/startup/removed-commands.ts`); each removal adds its rows | owner decision 2026-12-28, PHNX-4818 |

## What an automated simplification pass may change

Allowed without asking, one small PR at a time, behavior preserved and the generated
command reference unchanged (`cli/scripts/generate-reference.sh --check` exits 0):

- delete a file or export that has no production caller (check runtime registration,
  dynamic `import()`, `cli/scripts/` and `packages/` before calling it dead);
- fold a duplicate helper into the owner that already exists for it;
- replace hand-written code with a Node built-in or a dependency already in
  `cli/package.json`, when behavior is equivalent;
- move per-harness branches into the registry that already models that capability.

Never without an owner decision recorded here first:

- remove or rename a command, subcommand, flag, alias, config key or `--json` field;
- change user-visible text, defaults or output format;
- remove a feature because it looks unused, small, or awkward;
- retire a migration or compatibility path.

Those go to the owner as a proposal, not a PR. [`cli/HEALTH.md`](../HEALTH.md) separates
the two kinds: its "Owner decisions" table is not a work queue.
