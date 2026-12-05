- **A guard whose script is missing now names a command that exists.** The
  fail-closed refusal and every generated shim's header said to run
  `agents hooks sync`, which was removed; they now say
  `agents sync <agent> --hook <name>`. The retired-verbs note in
  `docs/resource-sync.md` names the real flags (`--hook`, `--skill`, `--command`).
  Source: `cli/src/lib/hooks/cache.ts`.
