- **`agents update opencode` moves to OpenCode 2.x.** OpenCode 2 is published as
  `@opencode/cli`; releases below 2.0.0 stay on `opencode-ai`, so
  `agents add opencode@1.19.6` and existing 1.x installations keep working while
  `agents update opencode` installs 2.x into the same installation. On 2.x,
  `agents run opencode` passes `--standalone` so each run gets its own server instead
  of the one background service per machine (which binds a fixed port and keeps the
  HOME, credentials and plugins of whoever started it). The 2.x TUI has no `--agent`
  or `--model`, so interactive runs set them through `OPENCODE_CONFIG_CONTENT`.
  Source: `cli/src/lib/agent-spec/agents.ts`, `cli/src/lib/harness/adapters/opencode.ts`,
  `cli/src/lib/installations/strategies.ts`.
- **OpenCode 2.x sessions, logins and hooks are visible to agents-cli.** Session
  discovery reads the 2.x `session_v2` / `session_message` / `session_part` tables and
  lists a session 1.x mirrored into them once. Sign-in detection reads the 2.x
  `credential` table, which 2.x reads instead of `auth.json` after its first run. The
  generated `agents-cli-hooks.ts` plugin now also exports the 2.x `setup()` form, so
  PreToolUse can still deny a tool call and PostToolUse, Stop, SessionStart and
  UserPromptSubmit still fire. Source: `cli/src/lib/session/discover.ts`,
  `cli/src/lib/agent-spec/agents.ts`, `cli/src/lib/hooks/install.ts`.
- **A gutted OpenCode install is repaired instead of reported as working.** The
  missing-binary probe now recognizes OpenCode's "postinstall script was not run" stub
  output. Source: `cli/src/lib/installations/versions.ts`.
