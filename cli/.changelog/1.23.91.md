- **A fork catches up and waits instead of carrying on.** `agents fork` (and AGI EXT's ⌘⇧S)
  now seeds the sibling to read the source session with `sessions <id> --markdown`, say in
  two lines what it knows and wait for your question; it no longer picks up the source's work.
  Forks seeded the old way still read back their source. Source: `cli/src/lib/session/fork.ts`.
