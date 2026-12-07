- **Session rows carry every recent update, not just the latest.** `latestUpdate` is
  replaced by `updates`, the session's newest 20 `agents feed post`s oldest first, each
  `{ title, detail, atMs, level }`, so a client can show the agent's updates in its
  activity at the time they were sent. The latest update is the list's last entry.
  A peer still on 1.23.71 or 1.23.72 sends `latestUpdate` until it updates itself.
  Source: `cli/src/lib/session/active.ts`, `cli/src/lib/feed/activity.ts`.
