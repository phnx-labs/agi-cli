# Sessions and session history

A session is a harness-native conversation. agents-cli does not replace the harness's
transcript format; it discovers those transcripts and builds a normalized, searchable
history across harnesses and devices. The transcript remains durable truth. SQLite,
live-process state, summaries, and UI streams are derived views that can be rebuilt.

> **Where the reader lives (PHNX-4118).** The pure parse→render→analyze pipeline —
> the parsers, the normalized event/step/meta types, and every rendered/redacted view
> (`--json`, `--markdown`, `trace`, `timeline`, `insights`, share HTML) — is imported
> from the published [`@phnx-labs/sessions-cli/reader`](https://www.npmjs.com/package/@phnx-labs/sessions-cli)
> package (the same code the standalone `sessions` bin runs), not kept as an in-repo
> copy. It is imported **in-process** (a normal node_modules import, never a subprocess),
> so the indexer, the eval loop, and live-state parse transcripts without shelling out.
> The CLI still owns the writer/indexer (SQLite, tool index, timelines), the live pid
> registry, and the discovery/sync/remote code under `cli/src/lib/session/`.

> **Who reads transcripts (PHNX-4227).** `agents sessions` was removed with no alias.
> Listing, search, reading, `tail`, `trace` as text, export, import, render, share, and
> bookmarks are the standalone `sessions` CLI (`sessions --help`). agents-cli keeps the
> index writer, live identity (`agents ps`), resume and recovery, and the fleet peer
> protocol described below. A moved verb typed under the old group exits 1 with one line
> naming its new home, for example `agents sessions stop` → `agents ps stop`
> (`removedToolGroupMessage` in `src/lib/startup/command-registry.ts`).

```mermaid
flowchart LR
  H1[Claude transcript] --> D[Discovery and parsers]
  H2[Codex transcript] --> D
  H3[Other harness transcripts] --> D
  D --> E[Normalized events]
  E --> I[(Session index)]
  E --> V[Rendered/redacted view]
  I --> Q[Search and filters]
  I --> W[Versioned watch stream]
  L[Live pid registry] --> W
  W --> UI[CLI, AGI EXT, menu bar]
```

## Live roster: `agents ps`

`agents ps` lists the sessions running right now on this machine and every reachable
device. It is the home of the verbs that act on a session: `ps stop`, `ps focus`,
`ps detach`, `ps topic` (file a live session under a topic you choose; the
title job never changes it back), and `ps watch --json` (the session-only NDJSON stream; the operator
stream is `agents feed watch --json`). Typing into a running agent is
`agents send --channel session --to <id> --text <text>` (or `--pane <%id> [--socket <path>]`
for a known tmux pane, with `--no-enter` and `--combined`). Resuming an ended one is
`agents run auto --resume <id>` (auto resumes in the session's own harness), or
`agents run <agent> --resume` with no id for the picker. Forking a session into a new
sibling is `agents fork <session>`. One session's detail card without the picker is the
standalone `sessions preview <id>` (`--host <device>` for another machine).

| Flag | Effect |
|---|---|
| `--json` | One row per live session |
| `--local` | This machine only; no SSH fan-out |
| `-D, --device <name...>` | Only these devices. Peers answer `agents ps --local --json`, so each peer needs agents 1.22.121 or newer |
| `--status <state...>` | `working`, `idle`, `waiting`, `orphaned`, `crashed`, `closed`, `abandoned`, `queued`, `unknown`; `waiting` exits 1 when any session waits |
| `--bookmarks` | Only bookmarked sessions (bookmark one with `sessions bookmark <id>`) |
| `--no-interactive` | Print instead of opening the picker on a TTY |

On a TTY with no `--status`, `ps` opens the session picker seeded running-only; `r`
toggles that filter. The roster renderer lives in `src/commands/ps-roster.ts`
(`renderActiveSessions`, `runLiveRoster`); the fleet sweep behind it is
`gatherActiveSessions` in `src/lib/session/active.ts`.

### Warm reads from the daemon

`agents ps`, `agents feed` and `agents devices list` read the rest of the fleet from the
daemon when it is running, so a repeated read costs a socket round trip instead of an
SSH sweep that waits out the 12 s timeout of every peer that is down. This machine's
own sessions and feed blocks are still read fresh on every call, from the snapshot the
`session-state` service publishes and the block files.

The daemon answers on the feed stream's socket (`<cache>/helpers/feed/feed-stream.sock`,
mode 0600; a named pipe on Windows): a client sends one JSON-RPC 2.0 request line
instead of the `{"v":1,"scope":…}` stream handshake and gets one reply line, then the
socket closes.

```
→ {"jsonrpc":"2.0","id":1,"method":"fleet.fanout","params":{"args":["ps","--local","--json"],"noFanoutEnv":"AGENTS_SESSIONS_LOCAL"}}
← {"jsonrpc":"2.0","id":1,"result":{"targets":[…],"discoveryFailed":false,"captures":{"yosemite-m2":{"code":0,"stdout":"[…]"}}}}
← {"jsonrpc":"2.0","id":1,"error":{"code":"INVALID_PARAMS","message":"the daemon does not hold \"projects list --json|…\""}}
```

| Method | Params | Answers | CLI reader |
|---|---|---|---|
| `fleet.fanout` | `args`, `noFanoutEnv`, `maxAgeMs` | each registered peer's captured answer to `agents ps --local --json` or `agents feed --json` (the only two it holds), with its `capturedAt` | `gatherRemoteAgentsJson` (`src/lib/remote-agents-json.ts`), so `ps`, the session picker, `menubar snapshot` and `feed` |
| `fleet.list` | `devices` (names) | per-device stats as `loadFleetStats` returns them | `agents devices list` without `--refresh` or `--live` |

Error codes: `METHOD_NOT_FOUND`, `INVALID_PARAMS`, `METHOD_FAILED`. The daemon holds
each peer's capture on its own (`src/lib/daemon/warm-reads.ts`), keyed by the SSH
target it dials, so a changed address starts a new hold. A peer that answered is served
from the hold for 15 s (or the caller's shorter `--max-age`), the live-status bound
above, and a fleet snapshot written from held captures is stamped with the oldest
one's time; a peer that did not answer, and device stats, for 30 s, since they carry
no live status. An older hold waits for that one peer's capture. For 5 minutes after
its last reader, a once-a-second check starts a recapture early enough that it lands
before the hold goes stale (it allows for how long the last capture took), so a polled
read does not wait on a peer whose capture takes under about 7 s, or on a dead one: a
peer that answers in 1 s is recaptured about every 13 s, a dead one (12 s timeout)
about every 17 s; nobody reading means no SSH. A caller's shorter `--max-age` applies
to its own read only, never to the background recapture. `ps stop`, `focus`,
`detach` and `topic` always dial live. Parsing, merging, enrichment and the
`<peer>: unreachable … skipped` lines stay in the CLI, so the output is the same either
way. When no daemon answers, or the running one predates these methods, the CLI
captures in-process as before. `-D`/`--device` hosts, `--max-age 0`,
`AGENTS_SESSIONS_FORCE_REFRESH=1`, `devices list --refresh`, lookups that stop at the
first match, and every other fan-out still capture in-process.

Measured on yosemite-s1 against the real fleet (18 devices, 7 of 14 dialable peers
answering): `fleet.fanout` for `ps` 10.2 s cold, 13.0 ms warm (P50 of 20); for `feed`
10.0 s cold, 10.1 ms warm; `fleet.list` 8.0 s cold, 0.4 ms warm. Reading in-process,
the installed 1.23.119 took 11.1 s for `ps`, 12.3 s for `feed` and 5-11 s for
`devices list`; the local part alone is 0.3 s for `ps --local` and 1.7 s for `feed`.

The local snapshot the daemon publishes (`publishLocalActiveSessions`) stamps every
row with this machine's id. A row without `machine` fails `isRunningLiveSession`, so
before this the roster read empty whenever the newest snapshot came from the daemon,
which on a box with a running daemon was nearly always.

## Two identities with different lifetimes

The durable session identifier belongs to the harness transcript. The live identity
maps a currently running process to the session it owns. Live identity is ephemeral and
machine-local; it disappears when the process exits. Harnesses reveal conversation IDs
at different points, so the launch ID is the cross-harness correlation seam during
startup rather than a fabricated universal session ID.

Two writers may contribute live identity: launch-time process registration and harness
hooks that learn the native ID. Readers reconcile them into one view. They must tolerate
arrival order without overwriting richer identity with an earlier partial record.

## History pipeline

Discovery locates harness-native transcripts and records their origin device, harness,
version, project, timestamps, and format. Parsers emit a shared event model for messages,
tool calls, results, usage, and lifecycle signals. The index stores searchable text and
metadata, not a second authoritative transcript.

Incremental scans append or enrich known sessions. Enrichment may fill missing actor,
lineage, cost, or resource-usage fields, but must not erase previously known provenance.
Schema migrations preserve the stable machine-readable envelope described in the
[normative session specification](specifications.md#sessions).

```mermaid
sequenceDiagram
  participant Harness
  participant Scanner
  participant Index
  participant Consumer
  Harness->>Harness: append native transcript
  Scanner->>Harness: discover changed content
  Scanner->>Index: upsert normalized events and metadata
  Index-->>Consumer: reset snapshot with stream version
  Index-->>Consumer: monotonic increments
  Note over Consumer: replace on reset; apply newer increments only
```

## Progress and attention

Session state describes progress, not merely whether a PID exists. Running work is
healthy. Waiting for explicit input, idle unfinished work, crashes, and orphaned remote
work require different recovery actions. Finished work is terminal and must remain
distinct from idle work; otherwise a quiet completed session and silently abandoned work
become indistinguishable.

The live registry contributes liveness, while transcript tails, execution records, and
explicit completion markers contribute progress. A reader that lacks one signal reports
degraded or unknown rather than manufacturing certainty.

Orphaned work — a live agent nobody is driving — is derived, not asserted, and centrally
folded (`foldHostLink` over the pure classifier in `host-link.ts`). An idle or
input-waiting session with no client attached becomes `orphaned` on any client loss. A
still-`running` agent is treated more conservatively: zero tmux clients is the normal
steady state for a detached remote pane (`agents run --device` wraps every remote
interactive run in a detached tmux session), so that alone never flags it. The one signal
that promotes a running agent is a LOST WINDOW — its owning IDE window stopped
republishing its heartbeat, so the host died uncleanly and the agent outlived it. That is
the genuinely-stranded case (a remote agent still alive after its laptop rebooted), and
`hostWindowLost` is the predicate that names it. Mere absence of a client is not a running
orphan; only a window that was there and is now gone.

## Cross-device history

Each transcript has an origin device. Fleet search unions indexed metadata without
pretending remote files are local. Detail reads, resume, migration, and export route to
the owning device through explicit transport. Migration transfers the conversation and
its provenance, then records the new origin; it does not create two independent owners.

Routing a read to the owner depends on the row naming the device the agent actually
runs on, and the box that *launched* a dispatched session is the one that gets this
wrong: it keeps a live shim process carrying the session's id, so the session looks
local there even though the conversation is on a peer. Process locality is not
transcript locality. A read therefore only stays local when this box can genuinely
answer for it — the transcript is on this disk, or the row names another device
outright. Otherwise the owner is recovered from the fleet's own view of who is
running what, and the read follows it. A session that is readable locally never
takes a needless hop, and an owner that cannot be reached is an error rather than an
empty local card.

Transcript reads are the standalone `sessions` CLI. agents-cli execs its bin only for
its own surfaces: `agents events logs -f <id>` runs `sessions tail <id>`, and the
session picker opens a peer's transcript with `sessions <id> --markdown --host
ssh://<peer>`. The bin is resolved by `resolveSessionsBin` (`src/lib/sessions-client.ts`):
a non-empty `$SESSIONS_BIN` wins, otherwise the `@phnx-labs/sessions-cli` dependency this
CLI installs, otherwise a `sessions` on `PATH` (an empty `$SESSIONS_BIN` skips the
dependency). With none resolving, the command fails with an error naming
`npm i -g @phnx-labs/sessions-cli`; there is no in-process read.

Remote reads are the standalone's too: `sessions <query> --host <target>` reads one
box's index over SSH. agents-cli no longer resolves a `--device` name for a read.

Tool-call search is `sessions --include tools --query 'program:git input:merge'
[--count] [--host <target>] --json`. It reads the tool index agents-cli writes; the
daemon's session-index service fills it for historical transcripts a bounded batch per
tick (`runDeferredToolIndex`, `lib/daemon-ticks.ts`).

### Peer protocol

Fleet features that need another box's live or indexed state ask that box's agents-cli
over SSH with `--local`, so the peer answers from its own state without fanning out again:

| Question | Peer argv |
|---|---|
| Live roster | `agents ps --local --json` |
| Live session stream | `agents ps watch --json --local` |
| Detail card (picker, `agents fork`) | the peer's standalone `sessions preview <id> --local --json` |
| Session row (`agents fork`) | the peer's standalone `sessions <id> --json --local` |
| Stop or detach a session | `agents ps stop <id> --local`, `agents ps detach <id> --local` |
| Selector resolution (hidden) | `agents ps resolve <selector> --json --local` |
| Launch-id lookup (hidden) | `agents ps resolve --launch-id <id> --json --local` |
| History pool for the picker | the peer's standalone `sessions --all --json --local …` |

A peer on a release older than PHNX-4227 answers the `agents ps` forms with an unknown-command error, which the caller reads as unreachable. There
is no fallback to the old `agents sessions` spellings.

## Off-box backup

`sessions export --to-r2` and `sessions import --from-r2` are
on-demand backup and restore operations. They do not enable the retired background
R2/CRDT sync cycle.

A signed-in Phoenix user gets the managed backend by default:

```bash
sessions export --since 30d --to-r2
sessions import --from-r2 --dry-run
sessions import --from-r2
```

No personal Cloudflare bucket or `r2.backups` bundle is required. The CLI encrypts
every transcript body locally with AES-256-GCM under a per-account data-encryption
key, and the managed Worker stores only encrypted bundle objects. The key is cached
locally with mode `0600` and escrowed in the account's bearer-protected namespace so
a fresh device signed in to the same Phoenix account can recover it.

That escrow defines the trust boundary: managed backup is confidential against a
raw R2/Cloudflare bucket read, but it is not zero-knowledge against Phoenix because
Phoenix-operated infrastructure can recover the escrowed key. Users who require a
key Phoenix cannot access can force their own bucket:

```bash
sessions export --since 30d --to-r2 --byo
sessions import --from-r2 --byo
```

The BYO path requires the `r2.backups` secrets bundle. Its `R2_SYNC_ENC_KEY` is the
shared restore key across the user's devices, and the existing
`sessions/<machine>/<agent>/<session>` object layout is unchanged.

The managed endpoint itself (`sessions.agents-cli.sh` — the Worker + R2 bucket) is
provisioned once, by an operator, from a checkout of this repo with
`bun cli/scripts/provision-session-backup.ts` (it was `agents setup session-backup`, and before that
`agents sessions backup-setup`; Cloudflare credentials come from the `cloudflare`
secrets bundle, e.g. `secrets exec cloudflare -- bun cli/scripts/provision-session-backup.ts`). It is
idempotent: re-running redeploys the current Worker template in place. This is not a
per-user step. A signed-in user backs up with zero setup, and the BYO path never
touches the endpoint.

## Derived capabilities

- Search and ranking operate over normalized messages and metadata. A keyword
  content query unions FTS5 hits with the listing page so an indexed transcript
  is returned even when it missed the default cwd/limit window. `--project`
  and `--agent` still filter that union — a content hit in another
  project does not leak back in. The index covers both sides of the
  conversation: user prompts (`content`) and the agent's own answers
  (`assistant`, weighted lower in ranking), so a phrase that only ever
  appeared in what the agent said is still findable, not just what was asked.
  A `--json` content-search hit carries a short highlighted `snippet` excerpt
  from whichever column matched. `CONTENT_INDEX_VERSION` (`lib/session/db.ts`)
  gates re-extraction independently of file mtime/size, so a future content
  extractor improvement can backfill every already-indexed session on its next
  scan without a destructive reset.
- Each indexed session carries the genuine **full first user turn** as
  `firstUserMessage` — the verbatim originating request, captured at scan time
  and skipping harness-injected scaffolding. It is distinct from `topic` (a
  one-line distillation), `label` / an agent title, and the live row's cleaned
  `userPromptClean`, and it is emitted on `sessions --json` and on the
  `agents ps watch --json` / `agents feed watch --json` streams. Grok
  recovers it via a bounded prefix read of `chat_history.jsonl` so the cheap
  summary-only scan does not open the full log. Its sibling **`lastUserMessage`**
  (schema v48) carries the LATEST genuine turn, which is the operative request of
  a `/continue`d, redirected, or interrupted-and-restated session — and is what
  the row title and the sidebar's Request card are derived from (PHNX-3939).
- Every session row also carries **`request`**, **`timeline`** and **`files`**
  (PHNX-3939). `request` is the latest genuine turn tidied but never rewritten —
  the user's prose joined verbatim, with screenshot / `host:/path` clip
  references and `@dir` mentions split into `attachments`, pasted terminal echo
  counted as `pastedLines`, and a `/name <id>` invocation kept as `command`.
  `timeline` is the narration-anchored step list: one step per line the agent
  SAID, with the tool calls under it folded into per-verb counts plus `failed`
  and `blocked`, and milestones (`worktree created`, `PR opened`); the last 8
  steps ride the row with an `earlier` counter for the rest. `files` is what the
  session created / modified / deleted, from the harness's own ledger where one
  exists. All three are computed by the daemon's reader-gated tick and cached in
  `session_timelines` — never on the request path. `agents trace <id>
  --steps` prints the same fold as text, redacted by default like every other
  derived-label surface. A tool the operator cut short with Ctrl-C counts as
  `blocked`, not `failed`, alongside one a permission rule or hook denied.
  Every string the timeline ships is scrubbed where it is projected — secrets
  redacted (only `--no-redact` opts out) and terminal escapes always stripped —
  because the row is also published into the git-tracked fleet mirror
  (SES-54a).
- A session's **`label` has one resolver**, `resolveSessionName`
  (`lib/session/title.ts`, PHNX-4387): a user rename (Claude's live
  `nameSource: "user"` name, then the transcript's `custom-title`), then
  Claude's other current name for the running process
  (`<config>/sessions/<pid>.json`, read from every config home), then the label
  already stored in the index, then the `agents run --name` launch name (passed
  to Claude as `claude --name` on a new launch), then Claude's `ai-title`. The
  index and the live roster both call it, so `agents ps`, the extension's tab,
  sidebar card and status bar show the same name. Live rows also carry
  `startedAs`: the first prompt the session was started with, `/goal` and
  harness-injected turns stripped (SES-14d).
- A live Claude row carries **`recap`**, `{ text, at }`: the newest recap
  Claude Code wrote into the transcript (`{"type":"system","subtype":"away_summary"}`),
  with its trailing "(disable recaps in /config)" hint removed, and `at` the
  entry's ISO timestamp. The index scan keeps it in the resumable parse state and
  `applySessionNames` puts it on the row, so it rides `agents ps --json`,
  `agents ps watch --json` and `agents feed watch --json`. A session with no recap
  has no field; durable history rows do not carry it.
- A live row carries **`doneVerdict`**, `{ state, gaps, at }`, when the Stop hook
  judged the session's last turn: `state` is `done`, `open` or `unchecked`, `gaps`
  the hook's reasons it is not done (`open-pr`, `keep-moving`, `delivery`,
  `live-team`, `self-audit`), `at` an ISO time. The hook merges it as
  `verdict: { state, gaps, at: <epoch ms> }` into the session's turn record
  `~/.agents/.cache/state/turns/<session_id>.json` (`session_record.merge_turn` in the
  companion `.agents` repo), keyed on the session id, so it outlives the process: a
  resume, reload or crash keeps it. Each stop replaces it, and the row takes it while no
  message of yours is newer than its `at` (`readSessionVerdicts`,
  `src/lib/session/hook-sessions.ts`); once you write, a new turn has begun. It rides
  `agents ps --json`, `agents ps watch --json`, `agents feed watch --json` and remote
  rows; no field when there is no verdict.
- A live row carries **`updates`**, a list of `{ title, detail, atMs, level }` oldest
  first: the session's newest 20 `agents feed post`s, read from the tail of its activity
  log (`ACTIVITY_TAIL_BYTES`, the same cached read the feed uses; `foldUpdates`,
  `src/lib/session/active.ts`). The last entry is the latest update. `level` is the
  post's broadcast level, `milestone` or `important`, or `blocked` for `--blocked`. A
  post written before levels existed reads as `milestone`. It rides `agents ps --json`,
  `agents ps watch --json`, `agents feed watch --json` and remote rows; no field when
  the session has posted nothing in that tail.
- A live Claude row carries **`turnVerdict`**, `{ kind, quote, choices, atMs }`: whose
  move it is after the last turn, from the Stop hook's model judge
  (`stop/08-stop-judge.py` in the companion `.agents` repo), read from the same turn
  record under the same rule. `kind` is `asks`, `not_done`, `waiting`, `done` or `unjudged`.
  While nothing has happened since `atMs` and the agent is not working, `asks` and
  `not_done` open a `question` attention item keyed `v<atMs>` (`not_done` headed
  "Not done"), with the agent's sentence and offered choices; it closes on the next
  event, never on a clock. Once a session has a `turnVerdict`, its prose question is
  not read from the transcript's last line; a session without one (another harness, or a
  machine whose hook does not judge yet) keeps that reading.
- `turnVerdict.goal`, when present, is the same judge's read of the session's goal (the
  latest `/goal` condition, else the first request): `{ state, statement, left, proof }`,
  `state` one of `met`, `partly`, `not_met` or `unclear`, with at most three items each in
  `left` (empty when met) and `proof`. The hook carries the statement and proof from stop to
  stop, so an unjudged stop keeps the last read. A goal of unknown shape is dropped.
- A live row carries **`delivery`**, `{ id, sessionId, text, enter, at }`, while text
  waits for the AGI EXT window that binds the session's editor tab to type it
  (`src/lib/feed/tab-delivery.ts`). `agents feed answer` and `agents send --channel
  session` write it for a session in an editor tab, or one whose terminal this machine
  cannot address (no host recorded), and wait up to 15 seconds for the transcript to
  take the text (or, for a picker key, a tool result) appended after the hand-off as the
  receipt; then the record is removed either way, so nothing types it later. When nothing
  reached the transcript the answer's claim is released, so it can be sent again. The `codium --open-url …/inject` rail is gone. Each hand-off writes `tab.delivery` lines to the event log: `phase: sent` when the record is written, then `received` (with `ms`) or `no_receipt` (with `ms` and `touched`), or a single `refused` when the session has no transcript; each carries `toSession`, `deliveryId`, `enter` and `chars`, never the text, and the event's `transport` (`local` or `ssh`) says whether the CLI that typed it ran under SSH: an answer forwarded from another machine always does, and so does a local answer sent from a shell that is itself an SSH login. Count them with `agents events --event tab.delivery --json`.
- A live Claude row carries what the session **acted on but did not create**,
  newest first, the last action per item winning, at most 50 of each, and no
  field when there are none:
  - **`touchedPrs`**, `[{ url, number, repo, action }]`, `action` one of
    `merged | reviewed | commented | checked out | edited | closed`, from
    `gh pr merge|review|comment|checkout|edit|close` and
    `agents projects prs merge|review|comment --repo R --number N`.
  - **`touchedTickets`**, `[{ id, action }]`, from `linear update <ID>...`:
    `done` (`--done`), `started` (`--pickup`), `moved to Todo` (`--todo`),
    `moved to <state>` (`--status`), else `commented` (`--comment`/`--proof`),
    else `updated`. `linear tasks <ID>` is a read and does not count.

  A Bash call counts when its `tool_result` came back without `is_error`, and
  only for a command whose exit status is the call's: every operator after it
  is `&&`. One behind `| tail`, `|| true` or a later `;` command counts only on
  its own evidence, which today is a merge whose output says so
  (`"merged": true` or "merged pull request"). A mention in prose, a
  `run_in_background` call (its result is the launch, not the command),
  `gh pr merge --auto` or `--disable-auto`, `echo "gh pr merge 5"` and a
  heredoc body do not count. The command is split at top-level `&&`, `||`, `|`,
  `;`, `&` and newlines (quotes, `$(…)` and heredoc bodies kept whole), and each
  part is tokenized with sessions-cli's `tokenizeBash`; `VAR=1 gh …` drops the
  assignment, and a `cd <dir>` part moves the directory for the parts after it.
  Value flags are per verb, so `gh pr merge -m 12` is `--merge`, not a milestone.
  The repo is `--repo`/`-R`/`--repo=`, or the owner/repo of a PR URL argument.
  For a bare number with neither, it is the `remote.origin.url` of the directory
  the call ran in (after any `cd`, else the transcript line's `cwd`), read with
  one `git config` per directory at scan time and cached for 1024 directories.
  When that directory no longer exists (a removed worktree, a transcript synced
  from another device), has no GitHub remote, or is not a repo, the entry is
  dropped. A PR in the session's own `prUrls` and a ticket in `createdTickets`
  are left out. The scan keeps both lists in the resumable Claude parse state
  (`v: 7`; a `v: 6` checkpoint re-parses its transcript from the start on its
  next change) and `applySessionNames` puts them on the row beside `recap`.
  Codex sessions do not carry them yet: their newer rollouts run commands
  inside `exec` scripts the index scan does not read.
- A live row carries **`sharedLinks`**, `[{ url, atMs }]`, the shared pages
  its agent's replies link, newest first, at most 50, and no field when there
  are none. This holds for every indexed harness (PHNX-4775): Claude, Codex,
  Kimi and Grok record them in their own resumable parse; Antigravity,
  OpenCode, OpenClaw, Rush, Hermes, Droid, Cursor and Muse through
  `replyMentionsFromEvents` over the reader's events when the session is indexed.
  Either way the list rides `scan_ledger.parser_state.sharedLinks` to the row.
  A link is a Rush artifact (`https://share.getrush.ai/<owner>/<slug>`) or a
  Claude artifact (`claude.ai/artifact/…`, `claude.ai/code/artifact/…`,
  `claude.ai/public/artifacts/…`). `atMs` is the reply that last linked it,
  so a republished page moves back to the front; links in one reply keep
  their reading order. Only the agent's own reply text is read, never a user
  turn, reasoning or tool output, so a link the user pasted counts only once
  the agent repeats it, and a link inside a code block counts like any other.
  A trailing `.`, `,`, `_` or `-` is not part of the link. Grok's
  `chat_history.jsonl` records no times, so its replies are read from the
  timed `agent_message_chunk` updates in `updates.jsonl`, a reply's chunks
  joined before matching. A Grok session is rescanned when either
  `summary.json` or `updates.jsonl` changes, and a file that ends inside a
  reply records that reply's finished links at once. Cursor's transcript records no reply time, so a
  Cursor link carries the transcript's last write.
- The daemon's **`page-comments`** service (`src/lib/daemon/page-comments-service.ts`,
  PHNX-4836) reads `sharedLinks` to hear comments on a session's own pages. For each
  share.getrush.ai link on a live row whose owner listing (`/<user>?format=json&scope=mine`,
  read as the artifacts-cli login) names that same session as the page's publisher, it
  follows the page's `/__collab/events` stream. The owner's comments that end a thread (after
  its last answer) and mention no one are typed into the session through the `agents send`
  session delivery once the row is `idle` (or `orphaned` with activity `idle`, at its prompt
  with no terminal attached), on one line that ends with the `artifacts comments reply`
  command for that thread. A comment that mentions this session (`<agent>+<session id>`, which
  Rush offers the owner as the page's agent) is claimed first: the daemon replies in the thread
  as the session's agent, "Queued for your session on <host>.", so Rush starts no cloud run for it
  (Rush waits 20 s for that reply), and then types it the same way. A mention more than 8 s old,
  or whose claim is refused, is left to Rush and not typed; a claim with no answer (a timeout or a
  5xx) is typed, since it may have landed. When Rush answers a mention of the session instead
  (Rush, author `rush`, is the first agent to reply after the mention, and the session's agent
  never answers it), the session is told once at its next prompt, through the same delivery, with
  the page, the mention and the run link from that reply, so it neither redoes nor contradicts
  that answer. This covers a daemon that was down when the mention and Rush's reply both arrived,
  for mentions up to a day old. A Rush reply with no run link (it could not start one, or it sent
  the mention to the run it already has in that thread) sends nothing. The claim is told apart from an answer by its text. The
  events stream sends `x-share-session` and `x-share-agent`, so the page shows the session as open
  ("On <host>" with a green dot). A comment by anyone else, a comment that mentions someone else (an
  `@Rush` mention starts a Rush Cloud run instead), a comment the agent answered while busy,
  a resolved thread, and a comment made after the session started its own
  `artifacts comments <page> --wait` (a wait on a file counts when the session follows one
  page) type nothing. A teammate's reply does not count as an answer. The row is re-read
  live just before typing, so a session that left its prompt gets nothing. Text the terminal took without confirming is not typed again; an unreachable
  session is retried with backoff. A session that only mentioned a page another session
  published is not followed, and another user's page (listing 403) is skipped.
  `~/.agents/.cache/state/page-comments/` keeps each page's cursor and delivered comment ids,
  so a restart re-sends nothing and a comment that arrived mid-turn is still delivered. A box
  with no artifacts-cli login follows nothing. Turn it off with
  `agents config set daemon.services.page-comments off`.
- A live row's **`artifacts`** also lists the files its agent named in a reply,
  not only the ones it wrote with Write/Edit: an agent that renders
  `~/Desktop/reel.mp4` with ffmpeg in a shell call and says where it is gets
  that file on its row, with `kind: "video"`. The same per-harness scan that
  records `sharedLinks` records `namedPaths`, `[{ path, atMs }]`, newest first,
  at most 50 (`recordReplyMentions`, `src/lib/session/touched.ts`), in
  `scan_ledger.parser_state.namedPaths`. `applySessionNames` resolves them with
  the reader's `resolveNamedOutputs`, the rule `extractProducedArtifacts` uses:
  the 12 most recently named paths that exist under this machine's home and
  have a viewable extension, outside a git checkout unless under an agent
  output folder, a named folder listed one level deep, `editedAtMs` the file's
  mtime. Only a row whose session runs on this machine resolves them, so a
  peer's paths are never checked against this disk. `withProducedArtifacts`
  then sets each entry's `kind` and orders the list newest first. Adding the
  field moved the resumable parse states to Claude v9, Codex v7, Kimi v5 and
  Grok v2, and the content index to v12, so each transcript is read again once.
- On `agents feed watch --json`, a row carries **`prFacts`**, one fact per PR it
  opened (`pr`, `prs`) or touched (`touchedPrs`), opened first, deduplicated by
  URL, at most 50, and no field until one is read (`src/lib/feed/pr-facts.ts`):
  `{ url, number, repo, title, state, isDraft, commits, updatedAtMs, mergedAtMs?,
  author, headSha?, checks?, checkItems?, mergeable?, reviewDecision?, created }`.
  `state` is `open | merged | closed`; `commits` is the PR's total commit count;
  `author` is the GitHub login (`[bot]` appended for a bot). `checks`,
  `checkItems`, `mergeable` and `reviewDecision` have the same values as the row's
  `pr` fields. `url` and `repo` are the ones the session recorded, so a PR in a
  renamed repository keeps its recorded name. `created` is true only for a PR the
  session's own record says it opened. It is never inferred from `author`, since
  every agent shares one GitHub identity. The facts are read off the stream: rows go
  out first, and an `agent.upsert` follows once facts arrive. One GraphQL query
  reads up to 10 PRs, aliased across repositories, asking only for what a fact
  reads (`PR_HEAD_FIELDS`, the part of `PR_NODE_FIELDS` the two share, plus the
  author login, `mergedAt`, `reviewDecision` and the commit count), sharing the
  12-query limit of `agents projects prs`. One refresh pass sends at most 30 PRs
  (3 queries): live rows first, then the most recently active, and the rest wait for
  a later pass. Facts are cached by lowercased URL: an open PR for
  `PR_STATUS_TTL_MS` (45 s), a merged or closed one for 6 hours. A PR GitHub cannot
  resolve (missing, or a repository this token cannot read) has no fact and is not
  asked about again for 6 hours, while the rest of its query still lands; a PR that
  had a fact keeps it through one such miss and loses it on the second. A query that
  fails outright (network, rate limit) keeps the last facts and backs those PRs off
  45 s, doubling to 15 minutes, reset by the next successful read. The query runs
  with `gh api -i`, so on a rate limit (or a response leaving no points) no fact
  query runs until GitHub's `Retry-After` or `X-RateLimit-Reset`.
- A row's **`title` is its one display name**, drawn verbatim by AGI EXT. It is
  never Claude's `<folder>-<n>` placeholder ("agents-92", "agents-1f", matched
  against the row's own cwd so "RUSH-2058" stays) nor the `[host/<device>]`
  fallback (`isPlaceholderSessionName`), never an injected envelope, another
  session's note, a sub-agent hand-back or a bare slash command
  (`cleanDisplayTitle`), and it falls through every rung (label, fork source,
  generated title, request, topic, `startedAs`) before it is left empty. A
  session started by `agents fork` carries **`forkOf`**, the source session id
  read back from the recap `buildForkRecap` wrote (`forkSourceOf`,
  `lib/session/fork.ts`); until the fork has a name of its own its `title` is
  the source's name, and an unnamed fork is no longer launched with
  `--name "fork of …"`, so Claude's own title takes over when it writes one.
- Every session row's **headline is a user-anchored name, never the agent's latest
  message** (PHNX-3797). One ladder decides it everywhere — `label` →
  `generatedTitle` → the first-prompt `topic` — implemented once in
  `deriveSessionRecap` (`lib/session/active.ts`) for live and history stream rows and
  `sessionHeadline` (`lib/session/title.ts`) for indexed rows, so the CLI list,
  the picker, `agents ps watch --json`, and AGI EXT can never disagree about a
  session's name. `generatedTitle` is a short, descriptive **action + object
  headline** ("Triage the AGI board", not just "Triage") produced by the daemon's
  `session-title` service through a swappable `SessionTitleProvider` — the shipped
  default is the cheap cloud model (`--model cheap`, read-only plan mode), and a
  local model backend can be dropped in later without touching the tick. It is
  generated **once** per session and persisted in the index against a hash of the
  user text it came from — so a titled session costs no further model calls, and
  it regenerates only when that first user message changes. Until it runs, the row honestly
  shows the user's own first message. The same call names each session's **`workstream`** — 1 to 3
  words for the larger effort ("Rush Mac"), reusing a name this box already uses —
  for up to 12 sessions at a time in one model call; rows carry it as
  `workstream` and AGI EXT groups by it. `agents ps topic <id> <topic>` sets it by
  hand for a live session, on the box that owns it, and the title job never changes a topic
  set that way. The agent's rolling last line stays where a
  live status belongs: `lastAgentLine` / the preview pane. Each box titles its own
  sessions and publishes them on the fleet session mirror, so a peer's rows carry
  the same headline with no per-row SSH.
- Beside the headline, a live row carries a ranked **secondary line**
  (`importantMessage`): the single most important recent agent message — a pending
  question, then a needs-you block (plan review / permission / input-required),
  then the current activity. It rides the same watch/mirror feed as the title, so
  a client renders a bold title over a dim secondary line without a second query.
- Rendering and sharing redact credential-shaped values and local identity by default.
- Export/import preserves provenance and stable IDs while treating indexes as rebuildable.
- Off-box backup (`sessions export --to-r2` / `import --from-r2`) is **managed-first**:
  a signed-in user backs up to the managed Phoenix store with no bucket to provision,
  every transcript body sealed under a mandatory per-account key that is escrowed for
  zero-setup cross-device recovery but is NOT hidden from Phoenix. `--byo` keeps the
  own-bucket, zero-knowledge path. It is a pure on-demand backup, never a background
  sync (SES-50, SES-51, SES-52).
- Insights and resource-usage analysis are projections; they never mutate transcripts.
- Execution records link to sessions when a conversation exists, but remain independently
queryable when a run failed before session creation.

Raw transcripts are private machine state and are never committed as documentation or
attached directly to public work.


### Remote stream ownership

Fleet `agents ps watch --json` and `agents feed watch --json` publish one row per exact
session id, harness and execution device. `sourceDevice` and `machine` identify
the execution owner. The worker's state and preview win over the origin launcher,
even when that launcher is newer or has more fields. Observer-local terminal ids,
viewing information and reply provenance live in `observerTerminals`; they do not
replace the worker's execution metadata. A run dispatched from another desktop's
tab (`agents run --device`) also lists that tab: the launcher forwards
`AGENTS_ORIGIN_DEVICE` with `AGENTS_ORIGIN_TERMINAL_ID`, the worker stores both as
the row's `originTerminal`, and the projection adds
`{device, terminalId, launchId}` for the origin desktop when it differs from the
owner. This works for every harness, including those with no pre-minted session
id (Codex, Grok). A `live-terminals.json` entry may omit `sessionId` (or carry
`""`); it is keyed by `terminalId` alone, so a reloaded window does not duplicate
it. A sessionless agent tab yields a terminal row with no session id. It is never
joined to a transcript by cwd. A non-agent tab (`kind: "shell"`) yields no row
unless a recorded agent with a session id runs under it. Disconnect retains the last owner state;
reconnect resets it. Once an owner has answered, stale launcher/history copies
cannot resurrect a session that the owner removed. `--local` remains the raw
observation stream used by the fleet coordinator.

### Process namespace ownership

On Linux, PID-keyed session state belongs to the recorded boot, PID namespace and
init process start time. The init stamp distinguishes recycled namespace inodes.
A foreign observer reads the existing host snapshot without gathering, pruning,
or replacing it. An invisible process is not evidence that it died; each record's
kernel start time also protects against PID reuse.

Legacy migration and reboot recovery require the initial host namespace or a
live canonical daemon verified through kernel socket credentials. A fresh private
HOME can enroll its own namespace. Automatic reuse of a private-container HOME
across namespaces is unsupported, including after the prior namespace exits.
CLI writers are refused with a diagnostic; hooks withhold PID writes and retain
their session-context output. Run in the owning namespace or use a fresh HOME.
There is no automatic namespace takeover or container lifecycle helper.
