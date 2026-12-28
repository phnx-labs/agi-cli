<!-- guide -->
# Credential management — the fleet auth model

Status: design (target state). Companion to
[`secrets-trust-boundaries.md`](secrets-trust-boundaries.md).

## The problem

Every agent harness authenticates with a **rotating, interactive OAuth login**
stored on disk (Claude Code's `.claude/.credentials.json`, `.codex/auth.json`,
`.grok/auth.json`, `.kimi-code/…`, antigravity's Google token, droid's encrypted
blob). Measured on a live box, all of them are the same shape: a short-lived access
token plus a **single-use refresh token that rotates server-side on every refresh**.

Two failures follow from treating that login as fleet state:

1. **Fleet-wide logout.** `agents fleet apply` copies the login file across machines
   (`FLEET_AUTH_FILES`). When one box refreshes, the server rotates the refresh
   token and invalidates every other copy — the whole fleet drops to "run /login"
   (the codebase already documents this: `fleet/auth-sync.ts`
   `SINGLE_USE_ROTATING_REFRESH_AGENTS` — "droid/WorkOS collapsed 10 boxes → 1
   overnight").
2. **Touch ID storm.** On macOS the login lives in the login Keychain, ACL-bound to
   the harness (Claude Code, etc.). agents-cli isn't on that ACL, so every time it
   reads the token — to draw `ag view` usage bars, to select an account — macOS
   pops a Touch ID sheet.

Both come from the same mistake: **agents-cli touching the interactive login.**

## The invariants (non-negotiable)

1. **The daemon holds no token.** No fallback, no injected, no per-account token. It
   never reuses a live/interactive token, never refreshes or rotates one, never logs
   in for the user. A scheduled job runs the *exact same* `agents run` process a user
   runs directly. (Shipped: PR #1583.)

2. **The interactive/rotating login is untouchable.** agents-cli never reads,
   stores, syncs, or references a harness's interactive OAuth login. Not for usage,
   not for fleet sync, not for account selection. It is never written to the keychain
   by us and never copied across devices. It stays on the box that minted it and
   refreshes itself there. Enforced on the transfer path too (RUSH-2527):
   `agents run --lease` never serializes a native login (Claude OAuth +
   codex/grok/gemini `auth.json`) to another device — it **refuses** and steers to a
   portable provider account through the `isNativeOAuthRuntime` predicate
   (`src/lib/crabbox/runtimes.ts` → `buildCredentialScript`; SING-1b). The former
   `run --copy-creds` refusal flag was removed (PHNX-4818). Portable account bundles still cross the
   fleet through the explicit `agents accounts sync` path.

3. **The only credential agents-cli manages is a deliberate, durable credential.** A
   long-lived, **non-rotating** OAuth setup-token / API key / bearer token
   (`claude setup-token`, `OPENAI_API_KEY`, `XAI_API_KEY`, `FACTORY_API_KEY`, …).
   Valid until explicitly revoked → **safe to reuse on many devices, no repeated
   logouts, no revocation cascade.** That safety property is the whole reason it, and
   only it, is shareable.

4. **Shipped (RUSH-2470): each provider account is its own named `secrets`
   bundle.** `agents accounts add <name> --provider <p>
   --auth <type>` creates a bundle named after the account, with secrets policy
   `never` set unconditionally — never the OS keychain's biometry ACL, so reading
   it raises no Touch ID prompt. A user can
   hold as many named provider accounts as they need, and only the accounts they explicitly
   `agents accounts sync <name> <device>` cross the fleet.
   **Reserved names are the exception (PHNX-3940):** a harness's durable *worker*
   credential lives in a per-harness reserved store `__<harness>__`
   (`RESERVED_STORES`), and `auth` is the reserved legacy alias for `__claude__`
   (the claude setup-token store). A user-created bundle can never take a
   `__`-prefixed or `auth` name — the secrets layer refuses it. See
   [§Slots and reserved stores](#slots-and-reserved-stores-phnx-3940). That sync (and
   every `secrets` transport that moves credential bytes) rides a hardened
   SSH posture (RUSH-2527): the destination is verified against the CLI-managed
   known_hosts store — a **changed** host key is refused — and the credential
   connection is never multiplexed, so it leaves no reusable authenticated control
   master behind. Secret bytes cross on ssh **stdin** (push) / **stdout** (resolve),
   never on argv.

5. **Usage probes read the setup-token**, not the interactive login — and never
   a prompting keychain read. Caveat (RUSH-2392): Anthropic's
   `claude setup-token` is scoped `user:inference` only; the usage endpoint
   requires `user:profile`, so a setup-token cannot populate bars through that
   endpoint. Interactive Claude sessions populate the same per-account cache
   without exposing a credential: Claude Code sends its native five-hour and
   seven-day rate limits to the managed status-line command after responses.
   `agents view` reads those snapshots. A headless account that has not produced
   a native snapshot still renders `usage unavailable (headless)`.

   **Claude is event-fed, not polled.** The managed Claude settings command is
   `agents __claude-statusline`. Resource sync merges that command into each
   version home's existing `settings.json`, preserving every other setting and
   delegating a prior custom status-line command. Claude Code invokes it with
   `rate_limits` only after a real inference response; launching Claude without
   receiving a response can therefore show host/account/model while leaving quota
   unchanged. The account part is the registered account name for that home's
   identity when one exists, else the email from its `.claude.json`
   (`readClaudeIdentity`, the one read per render the usage ingest shares) — file
   reads only; it never touches the credential. The five-hour and seven-day fields may arrive independently, so
   ingestion merges each window into the last snapshot instead of replacing the
   other one. `agents view claude` always reserves both `S` and `W` slots: a
   provider-omitted window is a filled red `unavailable` slot, distinct from a real
   zero-percent window. Do not restore `/api/oauth/usage` polling from a worker,
   and do not read the ACL keychain, to fill these bars. The one sanctioned
   unattended poller is a headed box reading its file-based native rotating
   blob (`nativeFileLogin` in `usage-refresh.ts` — EXEC-2b W3 exception):
   setup-token 403s on that endpoint (RUSH-2392), and workers consume the
   published snapshot.

6. **Zero Touch ID** — `ag view`, agent launch, usage, any op — across **every
   harness**, including the hard ones (Droid, Kimi). Solution decided per credential
   *type*, not per agent name.

7. **Device role decides the credential source, and the two roles never cross
   (owner rule — do not regress).** This is an explicit, standing requirement from
   the fleet owner; treat it as non-negotiable and never "optimize" it away.

   - **Personal / desktop devices (headed — e.g. `zion`) authenticate with the
     harness's NORMAL interactive OAuth login (the native login), minted on that
     device.** A headed device MUST NOT authenticate from the injected long-term
     setup-token. Two reasons: (a) the setup-token is identity-blind — it surfaces
     no email / account, so a machine a human works on must carry a real,
     inspectable native login; (b) the personal device is the machine that *mints*
     the durable token (below), so it is the one place the interactive login must
     live. This is the headed-device branch in
     `src/lib/harness/adapters/claude.ts` (`isHeadedDeviceRole`): it defers to the
     native login and drops an inherited copy of *that account's* setup-token
     (matched by value; the broader "strip any inherited token" is the still-open
     RUSH-2360 follow-up) (RUSH-2395).

   - **Worker devices authenticate with the durable long-term setup-token**,
     synced from the account bundle. Workers hold no interactive login.

   - **Minting flow (must be automatic).** The durable `claude setup-token` is
     obtained by running the setup-token flow ON a personal device (`zion`); the
     minted token must be saved into the account store automatically and propagated
     to worker devices via `agents accounts sync` / the reserved `auth` bundle — it
     must NOT require the owner to hand-copy the token through 1Password and have an
     agent re-inject it. `agents accounts add claude <name>` is the one-shot that
     logs in, mints, and seeds; `agents accounts login claude#<name>` re-mints.

   - **A dead login on a headed device is fixed by re-running the native OAuth
     flow on that device — NEVER by falling back to the injected setup-token.** Any
     change that makes a personal/desktop device consume the long-term token
     (including a well-meant "the native login expired, so use the token instead"
     fallback) is a REGRESSION of this rule and must not be added. The correct
     remedy for a logged-out personal home is `agents accounts login claude#<name>`
     (or `claude` → `/login`), which restores a real identity-bearing native login.

### Slots and reserved stores (PHNX-3940)

An account is a credential slot, not an installation. The binary lives in the
one managed harness install; each account materializes as a HOME-shaped dir at
`~/.agents/.history/accounts/<harness>/<accountId>/` with no binary in it.
`DeviceAccountSlot` records (`accountId`, `slotDir`, `authMode`, `verdict`) live
in the **device doc** (`deviceAccounts.slots`) and never the fleet-synced
central file — a slot path is local, and a native OAuth/session file never
leaves the device that minted it.

Durable worker credentials live in one reserved store per harness, named
`__<harness>__` from a hard-coded table (`RESERVED_STORES`, derived from
`AGENT_IDS`; `lib/reserved-stores.ts`). Each store is a real **file-backed,
policy-`never` bundle** — the same shape as the legacy `auth` bundle — because the
only transport to a worker is the ordinary bundle push (`pushBundleToHost`), which
reads the store as a bundle and imports it remotely as one; the standalone accepts
the `__<name>__` shape from secrets-cli 0.1.1. The push leaves the remote state
root unset unless the caller names one (`remoteSecretsHome`), so the receiving
`secrets` writes its own default root (`~/.agents/.secrets`, secrets-cli ≥ 0.2.0),
which is the root the worker's agents-cli and daemon read now that agents-cli no
longer forces `SECRETS_HOME`. A user-created bundle whose name
starts with `__` — or the reserved `auth` alias — is refused (`isReservedStoreName`).
A key written by 1.22.84–1.22.89 as a bare file item (no bundle record) is adopted
into its bundle by the next `auth-sync` tick (`adoptLegacyReservedStoreItems`);
the item name is unchanged, so workers that already hold it are unaffected.
The store accepts only a **setup-token** or an **API key** at write time; a
rotating OAuth/session file is rejected with a harness-specific reason (the
RUSH-1958 class: a refresh-bearing session reused on two devices logs the owner
out). The legacy `auth` bundle remains a readable alias for `__claude__`; this
track does not migrate data.

### Owner-notify device tokens (PHNX-4267)

A worker has to reach the owner (a blocked agent) without
holding the owner's Phoenix session, which is an interactive login that never
leaves the box that minted it (invariant 2). A signed-in **headed** box mints a
**device token** per `role=worker` peer from Phoenix ID (`POST
/api/v1/auth/tokens {device, scopes: ["notify"]}`): durable, non-rotating,
revocable per device, and usable only for `GET /auth/me` and the three rush/api
owner-notify routes, so a leaked worker exposes nothing else (invariant 3). It is
stored in that worker's own reserved store `__notify-<worker>__` and pushed by the
ordinary bundle push to that one worker. One bundle per worker because the push
moves a whole bundle; a shared store would give every worker every other
worker's token. It never reaches a headed peer (invariant 7): a headed box reaches
the owner with its own session.

Minting for a device replaces that device's previous token server-side, so the
`auth-sync` tick (`syncOwnerNotifyTokens`, `lib/owner-notify-tokens.ts`) has a
single executor: the first signed-in headed box by name, from the
`ownerNotify.signedIn` each box publishes in its daemon-state envelope. A headed
peer counts only while its report is fresh (`receivedAt` within
`OWNER_NOTIFY_PEER_FRESH_MS`, three 15-minute exchange intervals), so a dead box
cannot stay elected. The worker's own `ownerNotify.deviceToken` verdict is what
decides: `true` means it holds a token rush/api has not rejected (a 401 on that
token marks it rejected on the worker). On `false` the minter re-pushes the token
only when it holds the live one (its memo names the server's token id and its
store still has the value); otherwise it revokes the server's token and mints a
replacement, so a lost memo or a replaced minting box never strands a worker. The
minter also revokes every `notify` token whose device is no longer a `role=worker`
peer (left the fleet, or turned headed), and `agents auth logout` revokes the
tokens that box minted before clearing its session. A peer on an older CLI
publishes no `ownerNotify` and is skipped, fail closed.

## Provisioning model — the canonical, non-reversible flow (owner requirement)

This is how every harness account is set up across the fleet. It is a standing
owner requirement: **do not redesign or reverse it.** It follows directly from
invariant 7 (device role decides the credential) and the per-harness capability
map below.

**Headed devices (`personal` and `desktop`) each authenticate with their own
native interactive OAuth login** (invariant 7) — minted by a human, in a browser,
on that box; never a copied token. The **`personal` laptop is additionally the
canonical origin where durable tokens are minted for DISTRIBUTION** to workers
(step 1 below) — it is the interactive seat the owner works at. **`worker` boxes
NEVER run an interactive login flow;** they authenticate only from a distributed
durable credential.

From that one origin, a harness is provisioned to the rest of the fleet by exactly
one of two paths, chosen by whether the harness exposes a **portable long-term
credential** (see the per-harness map):

1. **Token-bearing harnesses → add-once-on-laptop, daemon provisions workers.**
   For a harness that has a durable, non-rotating credential — `claude`
   (`setup-token`, 1yr), `codex`/`grok`/`cursor`/`opencode` (provider API key),
   `droid` (`FACTORY_API_KEY`) — run `agents accounts add <harness> [name]` on
   the laptop (`accounts login <harness>#<name>` re-mints). That command logs
   in natively in a new slot, registers the fleet-wide row, and stores the
   worker credential in the reserved `__<harness>__` store under
   `<ENV>_<accountId>` (never a rotating OAuth/session file). The daemon's
   auth-sync tick then pushes **that key** to `role=worker` peers and
   materializes a slot on each; headed peers receive the row, never the key
   (invariant 7). `agents accounts sync` remains the manual reconcile. A
   separately named provider account (`accounts add <name> --provider`) is
   still a policy-`never` user bundle, not a reserved store.

2. **Token-less harnesses → log in per box (cannot be copied).** `kimi` (no env
   auth, `config.toml` only) and `antigravity` (opaque keychain login, no working
   portable key) expose no shareable credential, so each box that runs them must
   hold its own login — sign in on that box itself (`agents run <harness> --device
   <box>`, then the harness's native login: kimi `/login` in its TUI, antigravity
   on launch), which writes the credential locally and never transports it. This
   is a harness limitation, not a bug, and it is why the fleet holds e.g. two
   separate antigravity subs on two boxes rather than one copied everywhere.

3. **Subscription seats of dual-path harnesses → device-code login per box.**
   `codex` and `grok` have a portable API key (path 1) but that key bills API
   credits, not the subscription the account pays for (ChatGPT plan,
   SuperGrok, X Premium+). To run the seat itself on a worker, register the
   account on the laptop with `agents accounts add <harness> <name>
   --per-device` (no key stored), then on each worker run `agents accounts
   login <harness>#<name> --per-device`. That drives the harness's
   device-code flow (`codex login --device-auth`, `grok login --device-auth`)
   into the account's slot on that box: the worker only prints a URL and a
   code, and the owner approves it in their own browser on the headed device.
   The session it writes is that box's own; nothing is copied between devices
   and nothing enters a reserved store.

**Forbidden (the reverse of the above):** running an interactive OAuth flow on a
worker, other than the path-3 device-code login, which runs no browser on the
worker and is approved by the owner on the headed device; treating a copied long-term token as a headed device's own runtime
credential; or copying a rotating native OAuth session between devices
(invariant 2). Any of these is a regression.

### How the daemon reconciles it — per key, per role (PHNX-3940 T6)

Step 1's "propagate + auto-inject" is the daemon's `auth-sync` tick, generalized
from the single legacy `auth` bundle to every portable account:

- **The plan is per ACCOUNT and per KEY, not per bundle.** Each portable account
  resolves to one reserved-store key `<ENV>_<accountId>` (a claude row predating
  T1 falls back to the legacy `auth` bundle keyed by email). The elected single
  publisher pushes a reserved store to a peer whenever that peer is missing **any**
  of its keys — so a newly-added account propagates within one tick, instead of
  being hidden behind a bundle-coarse "already has the bundle" verdict.
  (`planReservedStoreSync` / `reservedSyncTargets`, `lib/secrets-policy.ts`.)
- **Presence is first-hand AND rotation-aware — `present = verdict ∧ fingerprint`
  (PHNX-4116 PR 5).** Each device's account-state daemon publishes a per-account
  verdict row into `accounts.rows`, and the usage-sync SSH exchange stores each
  peer's reply at `devices/<peer>/daemon-state.json` stamped `receivedAt`.
  `auth-sync` plans per peer off that reply, and a reserved key counts as present
  on a peer only when **both** conditions hold (`peerPresentKeys`, keyed by
  `(harness, accountId)`):
    1. **verdict** — the peer's own reply reports a NON-`missing` verdict for the
       account (it has a working credential; its slot materialized). A `missing`
       verdict, or no row for the account, means it does not, so the key is
       (re)pushed. This is first-hand and self-correcting: a key removed on the
       worker out of band flips its next verdict to `missing` and the push resumes
       — which a publisher-side record alone could never see.
    2. **fingerprint** — the fingerprint (`workerCredential.mintedAt`, `'legacy'`
       for a pre-T1 claude row) that the publisher last delivered to that peer
       matches the account's CURRENT fingerprint. `agents accounts login
       <harness>#<name>` re-mints the reserved key and bumps `mintedAt` while the
       peer's OLD token keeps authenticating, so its verdict stays non-`missing`;
       verdict alone would read present forever and the rotated key would never
       reach the worker. The publisher keeps a minimal LOCAL rotation cursor per
       `(peer, bundle, key) → fingerprint` (`reserved-sync-delivered.json`, never
       synced); a never-delivered key (no entry) never matches, so a newly-added
       account still pushes on the first tick. **A re-mint therefore propagates
       within one tick.**

  A peer that has never replied (no file) is skipped this tick and logged at INFO,
  not WARN — a brand-new or never-dialed worker legitimately has none early on. A
  peer whose reply carries no `accounts.rows` field at all (an older CLI, or a
  partial state) is skipped **fail-closed** (INFO), rather than being read as
  "holds nothing" and pushed every key blindly; an EMPTY `accounts.rows` (a fresh
  worker with no accounts) is a valid first-hand "holds nothing" and is provisioned
  normally. The push is idempotent, so a stale reply is safe (a stale "has key" is
  harmless, a stale "missing" costs one redundant push), which is why the per-peer
  `receivedAt` replaced the old global marker (`readLastSuccessfulExchangeMs`, now
  removed) that skipped **every** push when the newest exchange across the fleet
  went stale.
- **The publisher is a ready HEADED device.** `electPublisher` ranks every device
  reporting `auth: ready` (the verdict now rides the SSH reply, not Git) headed-first
  (`personal`/`desktop`, where tokens are minted and the copy of record lives), then
  by name to break ties, so every box elects the same one. A worker is elected only
  when no headed device is ready.
  Sorting by name alone (the pre-fix rule) elected `mac-mini` — a worker holding a
  six-day-old copy of `auth` — over `zion`, and zion then skipped every peer as
  "another ready device is the elected publisher".
- **Pushes target `role=worker` devices only.** A headed (`personal`/`desktop`)
  peer receives the account **row** through the normal repo sync, but **never a
  durable key** — it authenticates from its own native login (invariant 7). The
  filter is `isHeadedDeviceRole` on the peer's synced role.
- **After a key lands on a worker, the daemon materializes a slot for it — for
  every registered account, T1 or legacy.** `reconcileLocalWorkerSlots` walks
  `reservedSyncTargets` (the same resolver the push plan uses), so a T1 row keys
  its reserved `__<harness>__` store and a claude row predating T1 keys the legacy
  `auth` bundle by email; whichever key is on the box, `provisionWorkerSlot` runs
  `ensureSlot` (T1) and writes the credential the way the pre-slot Claude worker
  home was provisioned — for `claude`, the setup-token → `.oauth_token` (0600) plus
  a seeded `.claude.json`: the identity email (the read-side join then completes
  the account/org uuids from the registry row) and `hasCompletedOnboarding`, because
  a worker has no human to answer Claude Code's first-run theme picker. A durable
  claude slot missing either (provisioned before onboarding was seeded) is
  provisioned again on the next tick; an API-key harness gets a `durable` slot with
  **no** file (the key is injected at spawn); a token-less harness (`kimi`,
  `antigravity`) gets a `per-device` slot and no push. A row whose key has not
  reached the box is reported `durable key not synced yet` and retried next tick.
  Slot reconciliation runs only on a non-headed device, and it runs **first** in
  the tick: it reads only local state, so nothing a peer does on the SSH
  exchange can postpone it. (Before this, legacy
  rows were skipped on the assumption that "a legacy worker resolves its token at
  spawn" — true only for `agents run claude#<name>`, never for the interactive
  picker, which enumerates slots and version homes and therefore showed the 8
  registered accounts as logged out on a worker whose `auth` bundle held all 8
  tokens.)
- **Invariant 1 (transport, retain nothing).** The daemon moves a durable key over
  the existing encrypted SSH bundle push (the process client's
  `pushBundleToHostAsync`, `lib/secrets-client.ts`) and retains
  nothing beyond its own store; slot materialization writes only locally on the box
  where the key landed. A native OAuth/session file is never transported
  (`fleet/auth-sync.ts` `isCredentialSafeToPropagate` stays `false`).

## One account namespace: provider credentials and named native logins (RUSH-2527)

An **account** is one authorization identity, and it comes in two kinds that share
a single name namespace (`meta.accounts`):

- **Provider credential accounts** — a durable API key, setup token, or bearer
  token the CLI stores as a policy-`never` secrets bundle (invariant 4 above).
  Created with `agents accounts add`; portable, so `accounts sync` copies it.
- **Native account records** — a durable *name* for a harness's own signed-in
  login. `agents accounts add <harness> [name]` drives the native login in a
  fresh per-account slot (a HOME-shaped dir under `.history/accounts/<harness>/<id>/`,
  not a second installation) and records **metadata only** — a stable
  id, the harness, the identity key, and a friendly label — in `meta.accounts.native`.
  The harness-owned OAuth/session credential is **never copied**, so a native
  account cannot be `sync`ed. A native lookup reads only `meta`, never the provider
  bundle store or the keychain.

**Only a safely-identifiable native login is nameable/attachable.**
`account-capabilities.ts` is the canonical table, and it is deliberately
conservative — a `NativeAccount` stores no device-id discriminator, so a login
whose identity can't be proven unique across synced metadata is marked
**unsupported** rather than falsely supported:

| Harness | Native account naming |
|---|---|
| Claude, Codex, Grok, Cursor | **supported** — version-scoped, strong account key; `accounts add <harness> [name]` drives the login |
| Kimi | **supported** for naming (version-scoped, stable opaque id, no email), but `add` cannot drive its login (in-TUI `/login` only) — it logs in per box (run `kimi` on that device and `/login` in its TUI) |
| Muse | **conditional** — version-scoped, email-only; nameable only when the login exposes an email |
| Antigravity, Droid, OpenCode | **unsupported** — device-scoped but opaque/singleton; the identity can't be proven distinct across devices (Droid exposes no account key; Antigravity/OpenCode can alias two credentials as one) |
| everything else | **unsupported** / discovery-only |

`accounts add`/`login` (and the hidden `name`/`attach`) refuse an unsupported
harness with a named
reason (for example, `kimi has no finite login command — kimi has no portable
credential — it logs in per box (run \`agents run kimi --device <box>\` on the
worker and complete its native login).`). That gate
applies only to native naming/attachment. Provider `accounts add <name>
--provider <p>` stays unrestricted.

The commands read like the task, object first:

| Command | Behavior |
|---|---|
| `agents accounts list [<harness>] [--fleet] [--json]` | One row per named harness account — a native login or a provider credential that authenticates that harness — rendered per account **per box as FACTS, never a word that means "we did not look" (PHNX-4116)**. The row carries the account **name**, its **usage** (bar + percent per blocking window, `*` stale; a synced reading names its origin, `(from zion)`, so a number from another box is not mistaken for a local capture), and two facts stated with their evidence: the **token** on disk (`sk-ant-oat01 (Sep 16)` = the slot's `.claude/.oauth_token` scheme prefix + file date, or `api key (present)`, or `no token`) and what happened when it was last **used** (`last used ok 12m ago` / `last auth failure 401 Sep 20 14:02` / `rate-limited until 15:00` / `not used on this box yet`). The auth fact is recorded from real run outcomes — a success at statusline ingest and a clean headless exit — into the auth-health cache with `source: 'run'`, and read back by `formatAuthFact`. A signed-out account (no credential) trails `signed out`; partial fleet coverage trails `usable on 3 of 5 boxes`; then `fix: <exact repair command>`. **There is no `unverified`/`live`/`no_evidence` verdict WORD on the row** — those became facts. `no_evidence` (credential present, nothing probed or run here yet) is the honest internal verdict a worker's account carries: the worker never probes and never publishes a probe row, so its facts come from token presence + run outcomes. The identity behind an account is `agents accounts view <name>`, per-device state is `--fleet`, the full record is `--json`. Honesty is unchanged: `rate_limited` is the usage snapshot (`deriveUsageStatusFromSnapshot`/`applyUsageHonesty`), never a probe 429 — a throttled probe keeps the previous verdict within 20 min, otherwise `unverified` with detail `probe throttled (HTTP 429)`; and a SYNCED usage snapshot no longer derives a `live` auth verdict (`verdictFromFreshUsage` refuses `freshness.source === 'sync'`) — a fresh file from another box's poller proves the shared token works somewhere, not that THIS box can authenticate. A harness filter emits only that harness's group; empty groups are omitted. A provider credential no harness uses is listed under Other accounts. `--json` is the version 2 account schema (see below), extended with per-account `token` and `lastAuth` fact strings for the emitting box. `--fleet` pivots native accounts as rows and devices as columns, and names devices whose daemon-state carries no account verdicts (older release) rather than leaving a blank column. Reserved credential stores are not shown here. |
| `agents view <harness>` | Uses the same account-row renderer as `accounts list`, so state, device coverage, usage, and repair guidance cannot disagree — including the one-line legend, which both surfaces take from `ACCOUNT_LISTING_LEGEND`. Use the installation diagnostics view only for release/home details. |
| `agents accounts add <harness> [name]` | The onboarding verb: one managed install (reused) + a fresh credential SLOT (HOME-shaped, no binary) + native login in the slot + fleet-wide row + durable worker credential (claude: `setup-token` driven in the slot; codex/grok/cursor/opencode: `--api-key` or a prompt; codex/grok `--per-device` for a subscription seat (ChatGPT plan, SuperGrok, X Premium+); kimi/antigravity log in per box). **Headed devices only** — on a worker it refuses before any slot, install, or browser; workers are provisioned automatically from the minted credential. Idempotent: an already-registered name or identity points at `accounts login`. |
| `agents accounts add <name> --provider <p> --auth <t>` | Provider form (first arg NOT a harness id): store a durable provider credential account. Mixing the two forms (harness id + `--provider`) fails loud as ambiguous. |
| `agents accounts login <harness>#<name>` | Re-auth into the SAME slot (never a new home); fails closed on a different identity; re-mints + re-syncs the worker credential. On a per-device harness any box may run it — that is how that box logs in. `--per-device` (codex, grok) runs the device-code login on any box, workers included, and stores no key (provisioning path 3). |
| `agents accounts default <harness> [name]` | The one write path for the fleet-wide per-harness default (picker with no name, `--json` to list or report). The deleted `set-default`/`switch` verbs used to share it. |
| `agents accounts view <account>` (alias `inspect`) | Show one account — kind, custody, and its attachments. Target may be `<harness>#<name>` when the same name exists for several harnesses; an ambiguous bare name is refused, never guessed. |
| `agents accounts rename <old> <new>` / `remove <name>` | Rename or remove either kind. Target may be `<harness>#<name>` when the same name exists for several harnesses; an ambiguous bare name is refused, never guessed. `remove` refuses while a binding, a per-harness default, or a harness profile still references the account |
| `agents accounts sync <account> <device>` | Copy a provider account bundle to a worker (native records have no bytes to copy) |
| `agents accounts usage [harness] [--weeks n] [--target f] [--json]` | Weekly usage history per named native account and a seat-count recommendation. Each cell is the highest weekly-limit percent seen in the window that started that calendar week (UTC), from the union of this box's `usage-history.json` ledger, the weekly windows in its usage cache, and every peer ledger and peer usage row stored by the usage-sync exchange; `this week` shows the reading so far and, once a day of the window has passed, the pace projected to the full week. `demand` sums a column in account-weeks; the advice keeps `ceil(max demand ÷ target)` accounts (target 0.8), +1 when any account reached 100%. With fewer than 75% of active accounts measured there is no count (`confidence: none`, the reason names the accounts without a reading). Names to pause (least summed usage, never the default) or resume appear only when every active account has readings in 3 of the last 4 weeks (`confidence: high`); otherwise the count alone. Pure engine: `adviseAccounts` in `lib/accounting/advise.ts` |
| `agents accounts pause <harness>#<name>` / `resume <harness>#<name>` | Sets / clears `pausedAt` on every row of that identity in `agents.yaml` (fleet-wide). Balanced and available rotation never pick a paused account (`isRotationEligible`); `<harness>#<name>` and resuming its sessions still work; `accounts list` shows `paused` and suggests no repair. Credentials are untouched |
| deleted: `connect`, `name`, `label`, `mint`, `attach`, `detach`, `switch`, `set-default` | Use `add` / `login` / `default` / `run <harness>#<name>` instead. |

`--json` (`agents accounts --json`, `accounts list --json`) is the version 2
account schema: `{ version: 2, accounts: AccountListEntryJson[] }`. Each entry
keeps a scalar `harness` (`AgentId | null`) plus `kind`, `id`, `name`,
`identityLabel`, `isDefault`, `provisioning`, `verdict`, `checkedAt`, `devices`,
`usage`, and `fix`. A native entry also carries `plan` (`"Max"`, `"Pro"`,
`"Team"`, `"SuperGrok"`, or `null` when nothing names one): the usage snapshot's
plan when it has one (Grok's comes from the billing line its own sessions log),
else the plan the login itself reports (`getAccountInfo`). An account in its own slot reads its snapshot from the usage cache the daemon's refresh fills, which polls every account slot as well as every version home (`buildLocalUsageAccounts`). For a harness with no live
probe (grok, codex) a successful `agents run` is the one proof of a working
login: the daemon probe still writes its own `unverified` and time (so its
freshness cache holds), carries the run's time as `runOkAt`, and readers
(`provenAuthHealth`) show the device `live` for 24 hours after it
(`RUN_PROOF_MAX_AGE_MS`). Any verdict other than `unverified` drops the proof. A provider credential that authenticates several harnesses
(an OpenRouter key for claude, codex, and opencode) is **one JSON entry per
harness** it authenticates — same `id`, `kind: "provider"`, each with its own
`harness` — so a consumer filtering `harness === "codex"` sees it. A credential
no harness authenticates is one `harness: null` entry. A harness filter
(`accounts list claude --json`) emits only that harness's entry. The rest of the
v2 shape is unchanged.

Account registration is uncapped. (The plan-tier cap that briefly shipped in
1.22.42-1.22.43 read the billing tier from the Rush/Prix backend; it was removed
with the rest of that coupling pending the Phoenix-backed account layer,
RUSH-2581.)

`default` / `clear-default` are the per-harness-default spelling and are
consulted after an exact `agent@version` or device-scoped binding.
`agents accounts default <harness>` (optional `[name]`, `--json`) is the one
write path (picker with no name): it lists named accounts with usage / headroom /
signed-out state and writes the default. The deleted `set-default` and `switch`
verbs used to share that path. No extra persistent state.
`resolveAccountSelection` orders resolution: explicit `--account` → exact target
binding → device-scoped binding → per-harness default. Runtime injection of the
resolved account (live-fingerprint validation for native, env for provider) and
the fleet inventory labels are wired by the runtime/fleet-auth track; fleet
credential transport is owned by the credential-transport track.

## What is "held" and shared (the ingredients)

| ingredient | where | shared across fleet? | why safe |
|---|---|---|---|
| Interactive OAuth login | the box that minted it, in that account's slot / the harness's own keychain item | **No — never touched by us** | rotates/revokes on cross-use; leaving it alone is the fix |
| Setup-token / API key (durable worker credential) | reserved store `__<harness>__`, key `<ENV>_<accountId>` (legacy `auth` alias for `__claude__`) | **Yes — daemon, per key, workers only** | non-rotating, revoke-only; reuse never invalidates another holder |
| Named provider account (API key / setup-token / bearer) | a user-named `secrets` bundle, policy `never` | **Yes — explicit `accounts sync`** | same safety property; a different namespace from reserved stores |
| Owner-notify device token (PHNX-4267) | reserved store `__notify-<worker>__`, key `PHOENIX_DEVICE_TOKEN`, one bundle per worker | **Yes — daemon, that worker only** | minted by Phoenix ID with scope `notify`; can call only the three owner-notify routes; revoke-only, re-minting for a device replaces it |
| daemon / CLI | — | — | hold nothing |

Nothing rotating is ever copied. A native account's worker credential crosses
to workers through the daemon's per-key reserved-store push; a provider account
crosses only when the user runs `agents accounts sync <name> <device>`.

## How each surface changes

- **`agents fleet apply`** does not copy login files. `FLEET_AUTH_FILES` is inventory
  metadata only; fleet apply has no native-login materialization path. Per
  agent per box `apply` surfaces: "logged in" / "log in on this box" (interactively,
  by running the harness on that box and completing its native login) / "add or
  sync a provider account (`agents accounts add` / `sync`)" — driven by whether the
  box has its own login or a declared account bundle, never by agent identity.
- **Per-box native login** — for a token-less harness, sign in on the box itself
  (`agents run <harness> --device <box>`, then the harness's native login), which
  writes the credential on that box and never transports it. Onboarding a new
  device syncs the needed provider account bundle (`agents accounts sync`) instead
  of copying logins.
- **`ag view` / usage** (`usage.ts`) reads the shared per-account usage cache.
  Interactive Claude sessions feed that cache through Claude Code's native
  status-line payload; explicit network probes read the setup-token from its
  named account bundle. Neither path reads the harness's ACL-bound keychain login.
  No no-ACL cache of the interactive token is needed because the interactive
  token is never read.
  A headed daemon publishes those non-secret rows to its per-device
  `daemon-state.json` (untracked) and pushes that envelope to every dialable
  peer over SSH each usage-sync tick (`agents __usage-ingest --reply`,
  PHNX-4116); a worker merges the rows newest-wins as they arrive and answers
  with its own envelope. Only usage rows, verdicts, session digests and weekly
  usage peaks move — never a credential (invariant 7) — and the worker still
  never polls the usage endpoint itself (invariant 5). Every box, worker
  included, publishes its own weekly-peak ledger (`usageHistory`, the last 90
  days of `usage-history.json` plus the weekly windows in its usage cache), because a worker's status line records the rate
  limits of the accounts it runs first-hand; the headed box unions them for
  `agents accounts usage`. Peaks max-merge, so exchange order never matters.
  Claude's human row ends with one unlabeled last-active timestamp. Auth-health
  remains available in `--json` for machine consumers; it is not rendered as a
  second timestamp beside usage because that probe age is neither activity age
  nor usage-capture age.
  When Anthropic returns 403 `user:profile` on that token, the probe sets
  `reason: 'usage_scope'` so auth-health stays `unverified` (not `revoked`) and
  the row shows `usage unavailable (headless)` (RUSH-2392).
- **`agents run`** (including one launched by cron) authenticates via the box's own login (interactive) or
  the setup-token the user placed; the daemon injects nothing.

## Per-harness credential map (evidence-based, verified)

macOS keychain-ACL (→ Touch ID when we read it) is **claude + antigravity only**
(`KEYCHAIN_BOUND_ON_MAC`, `fleet/auth-sync.ts`). Every other harness reads its login from a plain file and
**never triggers Touch ID** (`usage.ts` per-provider reads). Setup-token env vars
are already mapped in `profiles.ts:365-367` for BYOK profiles.

| harness | macOS login store | setup-token / API-key env var | wired in agents-cli? |
|---|---|---|---|
| claude | **keychain-ACL** | `CLAUDE_CODE_OAUTH_TOKEN` (`claude setup-token`, 1yr) / `ANTHROPIC_API_KEY` | daemon-inject removed (PR1); `ANTHROPIC_AUTH_TOKEN` via profiles; Linux shim reads `.oauth_token` |
| codex | file (`.codex/auth.json`) | `OPENAI_API_KEY` | yes (`profiles.ts:365`) |
| grok | file | `XAI_API_KEY` (API credits); subscription seat via per-box `grok login --device-auth` | yes (`profiles.ts:366`); `accounts login grok#<name> --per-device` |
| opencode | file | `OPENCODE_API_KEY` | yes (`profiles.ts:367`) |
| droid | file (locally-decrypted, no keychain) | `FACTORY_API_KEY` (`fk-…`) | **no** — unwired anywhere |
| kimi | file (`.kimi-code/…`) | **none** — Kimi reads only `config.toml`, not env | **no** (not possible via env) |
| antigravity | **keychain-ACL** | `ANTIGRAVITY_API_KEY` (agents-cli claims; upstream issue #78 says unsupported — unresolved) | preset only |

Resolved open items:
- **Touch ID is Claude-only in practice.** Only claude routes usage/probe through
  the ACL keychain (`accounting/usage.ts`, `loadClaudeOauth`→`getKeychainTokenSync`).
  Antigravity is keychain-bound but has NO usage read, so it doesn't hit the `ag
  view` storm. Droid & Kimi are already file-based → **no Touch ID to fix**.
- **Kimi has no env-var auth** (config.toml only) — a real limitation; its
  file-based OAuth login stays per-box, no shareable token.
- **Droid**: `FACTORY_API_KEY` is real but agents-cli wires nothing — a gap to
  close if we want droid selectable as an `agents accounts` provider.

## Which credential a run injects — keyed on DEVICE ROLE, not run mode (PHNX-3502)

The map above says which credential *types* exist. This says which one a given
`agents run` actually authenticates with — the rule that governs
`buildExecEnv` → the harness adapter's `applyExecConfigEnv`
([`harness/adapters/claude.ts`](../src/lib/harness/adapters/claude.ts)).

**A harness has two credentials, and a box carries at most one of them:**

- **Native interactive login** (`.claude/.credentials.json`, scope `user:profile`,
  behind Claude Code's Touch-ID/keychain-ACL item). A **headed** box holds this —
  `personal`/`desktop` (`isHeadedDeviceRole`, `device-config.ts`), the seat a human
  actually logged in at (e.g. `zion`). It is untouchable per the invariants above.
- **Setup-token** (the `auth` bundle → `.oauth_token` → `CLAUDE_CODE_OAUTH_TOKEN`,
  scope `user:inference`). This is the **worker** credential — a non-interactive,
  non-rotating, 1-year OAuth token for runs with **no human present**. A worker
  device carries this and no native login.

**The routing rule is one predicate — `isHeadedDeviceRole(ctx.deviceRole)`, NOT
`ctx.interactive`:**

| run | worker device | headed (`personal`/`desktop`) |
|---|---|---|
| interactive TUI | **inject setup-token** | defer to native login |
| headless one-shot | inject setup-token | defer to native login |

"Interactive" means "this opens a TUI," **not** "a human with a keychain login is
present." An interactive run on a worker is a *remotely dispatched* TUI
(`agents run claude --interactive --device <worker>`), not someone sitting at that
box — so it authenticates with the same setup-token headless runs use. Symmetrically,
a *headless* one-shot on the user's own `personal` laptop (`agents run claude "fix
the bug"`) MUST use that box's native login, never the setup-token (RUSH-2395 — gating
on `ctx.interactive` alone hijacked the laptop's login onto the setup-token).

**Two bugs this rule closes, one on each side of the diagonal:**

- **PHNX-3502** — the old `if (ctx.interactive || headedDevice)` deferred *any*
  interactive run to the native login. On a keychain-less worker there is no
  `.credentials.json` to defer to **and** the setup-token it does hold was never
  injected, so `agents run claude --interactive --device <worker>` landed on Claude
  Code's login/theme-picker screen with a perfectly good credential sitting unused.
- **RUSH-2395** — the mirror image: keying on run mode sent a *headless* laptop run
  onto the setup-token and took the human's hand-driven sessions off their login.

Keying on device role — not run mode — is the single fix for both.

**A MISSING worker credential fails loud, it does not fall to the login screen
(PHNX-3502 sibling).** The routing above assumes the worker's setup-token exists.
When the account a run *selected* has **no** setup-token on this box — an
`unverified`/never-minted account, or one whose reserved key has not yet synced —
`applyExecConfigEnv` strips the ambient token (never authenticate as the shared
rotating one — RUSH-2360) and the harness launches with no credential. A
**headless** run then fails loud with a 401. An **interactive** dispatched TUI,
though, would drop to Claude Code's own "Select login method" screen — an
interactive OAuth on a headless box that the worker path never reads and never
syncs, so Anthropic re-prompts every run (the operator-visible re-login loop).
`claudeLoginTrapPreflight`
([`harness/adapters/claude.ts`](../src/lib/harness/adapters/claude.ts), called from
`spawnAgentLeased` beside `codexSandboxPreflight`) refuses that interactive run
**before spawn** with the real fix — pin a live account (`agents run claude#<name>`),
set the default (`agents accounts default claude <name>`), or mint the token on a
headed box (`agents accounts login claude#<name>`) — never "log in here." An explicit `--env CLAUDE_CODE_OAUTH_TOKEN=…` still authenticates the run (it
merges last in `buildExecEnv`, so the gate treats it as a present credential and
does not refuse it). On a worker it is interactive-only (the headless 401 is already loud) and
fires ONLY on an **explicit `role: worker`** box: the owner rule guarantees a worker holds no native login, so
no-token there is genuinely the login screen with nothing behind it. A headed box
uses its own native login and is refused only when this session cannot open its
keychain (next paragraph), and an **UNMARKED** box is deliberately spared — it never
receives a synced setup-token (`auth-sync` pushes only to `role=worker` peers, above),
so it is typically an ordinary machine authenticating from a native login the operator
never marked; gating it would false-refuse every such laptop. `--device auto` restricts
to explicit workers only **once any worker is marked in the fleet** (`filterAutoPool`),
which is the primary dispatched trap; a directly-named `--device <unmarked-box>` is
**not** covered by this gate — unprotected exactly as on `main` today, a
bootstrap-window residual of the original PHNX-3502 surface, not a regression.
Naming *which* account was selected at dispatch (the `accounts=balanced` banner) is
tracked under PHNX-3940.

**A headed Mac's native login is unreachable from an SSH session.** Claude keeps a
macOS native login in the login keychain, and a process descended from an SSH login
(`agents ssh <mac> …`, or a Lead host an SSH caller started) cannot open it:
`security show-keychain-info` answers "User interaction is not allowed". Claude then
reads the blank `.credentials.json` beside the keychain item and reports `Failed to
authenticate: OAuth session expired and could not be refreshed`, for a login that
signs in fine from the desktop session (zion, 2026-12-28: `trp`, `work`, `icloud` and
`gmail` failed over SSH and answered `ok` from a `gui/<uid>` launchd job). The same
preflight refuses such a run before spawn on a headed box, headless included, unless a
credential that never touches the keychain reaches the child (`CLAUDE_CODE_OAUTH_TOKEN`,
`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_USE_BEDROCK`/`_VERTEX`, or an
`apiKeyHelper` in the config dir's `settings.json`: `claudeCredentialBypassesKeychain`).
It names the fixes: run from the desktop session, `security unlock-keychain` in that
shell, or pin a `--auth setup-token` provider account. In that session rotation also
counts the box's native accounts as not signed in (`collectRunCandidates`), so a balanced
run lands on a registered provider account when one exists and otherwise stops with the
no-healthy-account error. Neither path swaps a native account for its own setup-token
(invariant 7): a provider account is a separate credential the owner registered, which
rotation already offers on every box, and the native login it passes over cannot sign in
from that session anyway. A Lead whose resume is refused this way starts a fresh session
in the same turn.

**A run's sign-in result is the account's verdict on this box.** `spawnAgent` reads a
headless run's own output (`claudeRunSignInFailed`): the final `result` event with
`is_error` and a sign-in answer (`Failed to authenticate…`, `Not logged in…`, `Invalid
API key…`, `OAuth … expired/revoked`), or in text mode that answer as the whole output on
exit 1. A mid-stream `api_retry`, a successful result, tool output, stderr and free text
never count. Such a run exits non-zero and is recorded `revoked` with `source: run` for its
native account and version (a profile, provider-account or env credential is never
recorded against the native key), so rotation skips it for `AUTH_PROBE_MAX_AGE_MS`; a probe that
proves nothing (`unverified`) does not erase it in that window, one that proves the token
live does. Only a run that exits 0 without that failure is recorded `live`. A refused preflight records nothing:
a locked keychain says nothing about the account.

**Account → slot at spawn (PHNX-3940 T5).** The role rule still chooses *which
kind* of credential is injected. The slot chooses *whose* credential. When a run
resolves a native account (`#name`, `--account`, a binding, or the per-harness
default), `execHome` is that account's slot on this device (`readSlots`). The
binary still comes from the one managed install. Two slots in one install never
share a config-dir env: adapters pin `CLAUDE_CONFIG_DIR` / `CODEX_HOME` /
`GROK_HOME` / `OPENCODE_CONFIG_DIR` / XDG at the slot, and the strip list
removes every other pin so a parent agent's dir cannot leak. The spawn also
stamps the slot in `AGENTS_EXEC_HOME` so the shim's own config-dir pin (bare
shim and `<agent>@<version>` alias; claude, grok, opencode, kimi, muse, copilot
— `slotAwareConfigEnvBash`) yields to it. Every one of those shims used to
re-export the version home over the slot, so a worker run picked as one account
onboarded and kept its history in the shared version home; the shim consumes
the marker before `exec`, so a nested launch never inherits its parent's slot.
Codex (a caller-provided `CODEX_HOME` wins) and cursor (its HOME swap yields to
a spawner-chosen HOME) already behaved this way. A headed device
still authenticates only with the native login in that slot; a worker still
injects only the durable credential for that account. Native OAuth files never
leave the device that minted them.

`agents run claude#work --device worker-1` forwards `#work` on the remote argv;
the worker resolves *its* slot (or provisions one from the reserved store) and
never receives the laptop's `.credentials.json`.

### Establishing the worker credential (non-interactive login)

The setup-token is not a file you hand-copy; a worker gets one because the laptop
**minted** it — the worker-credential step of `agents accounts add claude <name>`
(re-run by `agents accounts login claude#<name>`) drives `claude setup-token` through its
device-code OAuth flow and seeds the result as a named account (`driveSetupTokenMint`, [`auth-mint.ts`](../src/lib/auth-mint.ts), PHNX-2364).
The *authorize* step still needs a browser pointed at the right account: the fleet's
logins accumulate in **browser profiles** (`browser profiles logins`), so
minting for a specific account means authorizing in the profile signed into that
account — the profile-switch friction is real and lives here, at mint time, not at
run time. Once minted and synced (`agents accounts sync <name> <worker>`),
every run on that worker authenticates from it with zero Touch ID and no human.

## The Touch ID fix (concrete)

Only the **token-acquisition step** changes — no endpoint/header change (the usage
endpoint takes any `sk-ant-oat01-` bearer, `accounting/usage.ts`):

- In `loadClaudeOauth` (and its callers `probeClaudeStatus` / `getClaudeUsageInfo`,
  `accounting/usage.ts`), **resolve `CLAUDE_CODE_OAUTH_TOKEN` from the named account
  bundle (or env) BEFORE the keychain-ACL read**. If a
  setup-token is present → use it as the bearer and skip `getKeychainToken`
  entirely → no ACL-gated `/usr/bin/security` call → no Touch ID.
- Same for the daemon's every-3-min `probeLocalFleetAuth` (`auth-health.ts`)
  — the real storm source — so its warm loop reads the account bundle's
  setup-token, never the ACL-bound keychain login.
- The setup-token lives in a bundle written by `agents accounts add`, which
  always sets secrets policy `never` — a no-biometry-ACL item (keychain on
  macOS, the platform default elsewhere), never the harness's own ACL'd login.
  Populated by the user OR **self-minted** by the agent (`claude setup-token`
  via `term` + computer-use).

## Migration (priority order — Touch ID first, it's the live pain)

1. Daemon holds nothing (done, #1583).
2. **Claude usage/probe read the account bundle's setup-token, not the ACL'd
   keychain login** → kills the Touch ID storm. Self-mint + store the setup-token
   per account. **Enforcement landed:** `loadClaudeOauth`'s `accessTokenCache`
   path (`usage.ts`) now returns `null` when no setup-token is provisioned
   instead of falling through to the interactive keychain / `.credentials.json`
   — so the daemon's usage (~60s) and auth-health (~3min) warms can never read
   or transmit the interactive OAuth login (the transitional fallback + its
   no-ACL cache are removed). An unprovisioned account reads as `unconfigured`
   for the probe; a normal interactive response can still populate its usage
   snapshot through the native status line. Rush Cloud dispatch does not read a Claude credential at all
   and sends no account manifest: it calls the developer API with a Rush API key,
   whose runs use the key creator's own accounts. The leftover
   `readClaudeCredentialsBlob` helper that still read Keychain / `.credentials.json`
   — the #1767 shape — is deleted (RUSH-2359). `--lease` SING-1b detection reads
   the wrapped rotating blob itself and rejects anything that is not
   `{ claudeAiOauth.accessToken }`.
3. `apply` stops copying rotating login files (Gap B).
4. **Shipped (RUSH-2470):** `agents accounts add <name>` creates a named,
   policy-`never` bundle per account; `agents accounts sync <name>
   <device>` copies it explicitly to a worker device (encrypted file backend on
   Linux, Credential Manager on Windows). Each provider **account** the user
   creates is independently named and synced; a harness's durable worker
   credential instead lands in the reserved per-harness store (`__<harness>__`,
   with `auth` the legacy claude alias — PHNX-3940).
5. Fleet upgrade + verify **zero Touch ID** on a real macOS box (the proof).
