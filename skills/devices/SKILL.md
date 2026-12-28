---
name: devices
description: "Register and connect to your machines over SSH with agents-cli. Use this skill to sync devices from the tailnet, list them, open a shell on another machine, run a command or an upgrade on every machine, or see agent sessions running across your whole fleet."
argument-hint: "[sync|list|show|register|config|ssh|upgrade]"
allowed-tools: Bash(agents devices*), Bash(agents ssh*), Bash(agents ps*), Bash(agents run*), Bash(agents upgrade*), Bash(agents view*), Bash(agents doctor*), Bash(agents events*)
user-invocable: true
---

# Devices Skill

Manage a registry of SSH device profiles and reach your other machines. The
registry self-populates from `tailscale status --json`, so on a tailnet you
rarely hand-enter a host. This skill teaches `agents devices`, `agents ssh`,
the fleet-wide `--all` / `--device all` forms, and the fleet-wide `agents ps`
view.

## Register devices

```bash
# Ingest the tailnet into device profiles and write ~/.ssh/config.d/agents.
# In a terminal this opens a checkbox to register/unregister nodes;
# --yes registers every non-ignored one.
agents devices sync
agents devices sync --yes

# Register a discovered node by name, or any machine by address.
agents devices register <name>
agents devices register <name> user@host --platform linux

agents devices ignore <name>      # never suggest it again
agents devices register <name>    # undo an ignore
agents devices list --ignored     # what is dismissed, when, and by which box

agents devices remove <name>      # drop it from the registry
```

`devices sync` writes the `Host` stanzas to `~/.ssh/config.d/agents`, so plain
`ssh <name>` works once `~/.ssh/config` has `Include config.d/agents`; sync
prints the line to add when it is missing.

## Inspect

```bash
agents devices list               # platform, spec, load, role, description
agents devices list --json        # registry as a JSON array (for scripts/hooks)
agents devices list --health      # online/offline rollup + what needs attention
agents devices show <name>        # full profile for one device
```

`list` marks the machine you are on with `▸ <name>  ← this machine`.

## Configure a device

```bash
agents devices config <name> role worker           # where --device auto may place agents
agents devices config <name> role personal         # your laptop: never auto-placed
agents devices config <name> description "gpu box"
agents devices config <name> ssh.user <user>
agents devices config <name> ssh.auth password     # password auth…
agents devices config <name> ssh.bundle <bundle>   # …from this secrets bundle
agents devices disable <name>                      # leave the auto-placement pool
agents devices enable <name>                       # rejoin it
```

Auth is either `key` (system ssh agent / on-disk keys) or `password` (pulled
from a secrets bundle, never stored on disk).

## Connect

```bash
# Open a shell (preflights reachability, picks the shell, authenticates).
agents ssh <name>

# Run a one-off command and return.
agents ssh <name> uname -a
```

## Across the fleet

```bash
# Roll out the latest agents-cli to every online registered device.
agents upgrade --all
agents upgrade --all 1.20.62      # pin a version / dist-tag

# Run a command on every online device; offline ones are skipped.
agents ssh --all uname -a
agents ssh --all --argv '["printf","%s","a b"]'   # exact tokens, no shell

agents view --device all          # per box: harnesses, versions, ready accounts
agents doctor --devices --refresh # live sign-in check for every account on every box
agents sync --device all          # resync resources on every box
```

`ssh --all` and `upgrade --all` print a per-device result table
(`ok` / `failed` / `skipped`). Upgrade the whole fleet together: a box on an
older agents-cli reports "older agents-cli on <box>; run 'agents upgrade'
there" rather than the newer health and sign-in data.

## Fleet-wide active sessions

`agents ps` groups running agent sessions by machine, pins the
local box first (`▸ <name> ← this machine`), and folds in sessions from your
registered, online devices over SSH:

```bash
agents ps           # this machine + every online device
agents ps --local   # this machine only (no SSH fan-out)
agents ps --device box-a --device box-b   # specific machines
agents ps --json    # merged, machine-tagged, for scripts
```

Unreachable or CLI-less hosts are skipped with a note, never fatal. If no
devices are registered, it prints a tip pointing you at `agents devices sync`.

## Dispatch a run to a machine

Offload `agents run` itself to a registered device over SSH. It follows live by
default; `--no-follow` detaches and returns immediately.

```bash
agents run claude "profile this build" --device gpu-box   # run there, follow live
agents run claude "..." --device gpu-box --no-follow        # detach
agents run claude "..." --device auto                       # least-loaded worker

agents events logs             # list dispatched runs and their status
agents ps stop <id>            # terminate a hung/detached run
agents events logs --device gpu-box   # pick a run on that device
agents events logs <id> -f        # follow a dispatched run's log
```

`agents events logs <id>` shows a dispatched run's output or a local session by id,
filters with `--device`/`--agent`/`--version`, and `-f` follows a live one;
`agents events` is the timeline.
`agents ps stop <id>` SIGTERMs a dispatched run's remote process group from this machine and
keeps the log for later inspection.

Password-auth devices are listed but can't carry a dispatch (BatchMode ssh);
switch them with `agents devices config <name> ssh.auth key`. Devices also work
as cloud task targets (`agents cloud run "…" --device <device>`).

## Tips

- Reachability in `list` is a snapshot; `agents devices list --health --refresh`
  measures it again.
- iOS/tablet nodes can't run the CLI and are skipped by the fleet fan-outs.
- A device with password auth needs a bundle:
  `agents devices config <name> ssh.bundle <bundle>`.
