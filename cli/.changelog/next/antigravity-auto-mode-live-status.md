- **Antigravity runs in its own auto mode and shows live status in `agents ps` (PHNX-4750).**
  `--mode auto` now passes `agy --mode auto` (added in agy 1.3.5) instead of
  falling back to accept-edits. A running Antigravity session now reads idle or
  working with its model, where `agents ps` showed `unknown`, because the bundled
  sessions reader (0.8.14) reads the conversation from agy's transcript rather
  than only its tool steps. Source: `cli/src/lib/exec.ts`,
  `cli/src/lib/agent-spec/agents.ts`, `cli/package.json`.
