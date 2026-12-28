# PHNX-4818 sessions track: real runs

Every removed path, on this branch (`bun src/index.ts`, temporary HOME):

```
$ agents ps preview abc
error: 'agents ps preview' was removed; use 'sessions preview <id>'.
exit=1
$ agents ps migrate abc
error: 'agents ps migrate' was removed; nothing replaces it.
exit=1
$ agents ps migrations
error: 'agents ps migrations' was removed; nothing replaces it.
exit=1
$ agents ps relocate abc
error: 'agents ps relocate' was removed; nothing replaces it.
exit=1
$ agents sync status --json
error: 'agents sync status' was removed; use 'agents sync --status'.
exit=1
$ agents auth space list
error: 'agents auth space' was removed; nothing replaces it.
exit=1
```

`agents sync --status --json` (this branch) next to `agents sync status --json` (installed release), real HOME, read-only:

```
new=0
old=0
['agents', 'config', 'system', 'totals', 'user']
equal: True
$ agents sync --status
Fleet sync status
  .system repo                 up to date
  Claude@2.1.181 · claude-opus-5-5  in sync
  ...
exit=0
$ agents sync claude --status
--status reports every installed agent and repo; it takes no agent or repo.   (exit 1, test: status.test.ts)
```

`sessions preview` (the replacement), local and on a fleet peer:

```
$ sessions preview <session-a>
Codex v0.180.0 · <session-a> · gpt-6.3-astra · …
  Asked     "## Goals (1, ranked)"
  Cost      109 msgs · 63.2m tokens · exec 194
  Latest    …
  Details ▸ <session-a> · PR#… · PR#…
$ sessions preview <session-b> --host <peer>
Grok v0.2.82 · <session-b> · grok-4.7-build
```

The new peer reads and `resolveForkSource` against a real peer, with a session that exists only there (no launch):

```
digest keys: schemaVersion,firstUser,lastAssistant,filesRead,toolCalls,planFile,subAgentCount,toolTags
row: { id: "<session-a>", agent: "codex", hasCwd: true, ticketId: "PHNX-4818" }
unknown id: undefined
unknown device: undefined

resolveForkSource('<session-b>') -> { id: "<session-b>", agent: "grok", machineIsPeer: true, hasCwd: true,
  digest: [schemaVersion, firstUser, lastAssistant, filesRead, toolCalls, planFile, todos, …, toolHistogram] }
```

Checks: `npx tsc --noEmit -p .` clean. The 17 affected test files pass (226 tests). `generate-reference.sh --check` matches. Comment count is 1292, the ceiling.

`scripts/test.sh --here` reported 942 files passed and 7 failed, none of them in files this PR touches:
- `dispatch.test.ts`, `exec-launchid.test.ts` and `non-interactive.test.ts` failed because of variables inherited from the agent session that ran the suite. With `env -i`, all three pass.
- `models.configured`, `models.harness`, `config` and `run-defaults-command` read this machine's configured model even under `env -i`. That is local state on this machine, not this diff.
