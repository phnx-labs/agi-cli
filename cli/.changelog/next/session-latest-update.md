- **Session rows carry the agent's latest update.** Every live row on `agents ps --json`,
  `agents ps watch --json` and `agents feed watch --json` now has `latestUpdate`
  (`{ title, detail, atMs, level }`), the newest `agents feed post` the session made, so a
  client can show it without replaying the activity stream. Each `status.posted` event now
  records its `level` (`milestone` or `important`); a `--blocked` post reads as `blocked`.
  Source: `cli/src/lib/session/active.ts`, `cli/src/lib/feed-post.ts`.
