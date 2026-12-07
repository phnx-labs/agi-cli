- **Antigravity (agy) now gets your rules, skills, plugins, hooks and MCP.** agy reads
  these only from the machine-wide `~/.gemini/config/`, but agents-cli was writing them
  into each version home's `.gemini/antigravity-cli/`, where agy never looks. Every
  managed antigravity home now links `.gemini/config` to the real directory, so
  `agents sync antigravity` writes where agy reads; anything an older sync left in
  `antigravity-cli/` is removed, and the auth there is kept.
  - Plugins install in the layout `agy plugin install` produces (`plugins/<name>/plugin.json`,
    commands as `<plugin>-cmd-<command>` skills), so `agy plugin list` shows them.
  - Hooks register as one `agents-cli` entry in `~/.gemini/config/hooks.json`, next to
    entries other tools own. A dispatcher hands each hook the Claude-shaped payload
    (`session_id`, `tool_name: Bash`, `tool_input.command`) and turns an exit-2 guard into
    the `{"decision":"deny"}` agy needs, so guards such as `rm-guard` block in agy too.
    SessionStart, UserPromptSubmit, PreToolUse, PostToolUse and Stop are wired.
  - Commands sync as skills (agy has no command directory), a remote MCP server added with
    `agents mcp add --header` keeps its headers.
  - A self-updating harness's recorded release now follows its binary. Sync re-reads
    `--version` when the binary changed after the record, so a label such as
    `antigravity@1.0.13` running agy 1.5.25 no longer skips subagents (agy ≥1.0.16).
  Source: `cli/src/lib/installations/resource-dir.ts`, `cli/src/lib/hooks/antigravity.ts`,
  `cli/src/lib/plugins/plugins.ts`, `cli/src/lib/installations/store.ts`.
