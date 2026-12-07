- **Every PR on a session row has a title, state, commit count and age.** Rows on
  `agents feed watch --json` now carry `prFacts`, one fact per PR the session opened or
  touched: `{ url, number, repo, title, state, isDraft, commits, updatedAtMs, mergedAtMs?,
  author, checks?, checkItems?, mergeable?, reviewDecision?, created }`. `created` is true
  only for a PR the session opened. The facts are read in batches (one GraphQL query per
  10 PRs) after the rows are sent, then arrive as an `agent.upsert`. An open PR is re-read
  after 45 s; a merged or closed one is kept for 6 hours. AGI EXT can then show "merged ·
  3 commits · 2h" in a card's Made row instead of a bare number.
  Source: `cli/src/lib/feed/pr-facts.ts`.
