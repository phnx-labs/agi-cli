- **A running Antigravity session shows live status in `agents ps` (PHNX-4750).**
  It read `unknown` because the bundled sessions reader (0.8.13) parsed only the
  tool steps from agy's conversation database, so a chat turn produced no events.
  The reader is now 0.8.14, which reads agy's transcript, so the row shows idle or
  working with its model and last line, like a Claude or Codex session.
  Source: `cli/package.json`.
