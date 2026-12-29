- **Settings changed at the same time are all kept (PHNX-4818).** Two commands that changed `agents.yaml` at the same moment could both report success while one change was lost. This affected `config set`, default versions, resource patterns, repo aliases, rules presets and device notes. Each command now applies its change to the settings as they are once it holds the lock. Source: `cli/src/lib/state.ts`, `cli/src/commands/repo.ts`, `cli/src/lib/device-config.ts`.

- **`agents.yaml` keeps its file permissions (PHNX-4818).** Changing a setting could turn a private 0600 file into one other users on the machine can read. Source: `cli/src/lib/fs-atomic.ts`.

- **A `fleet:` section with no `devices:` no longer prints `device config migration failed` (PHNX-4818).** The migration failed again on almost every command and never finished. Source: `cli/src/lib/devices/config-migration.ts`.
