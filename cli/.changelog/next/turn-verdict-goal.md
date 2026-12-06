- **A row says how far a session is from its goal.** `turnVerdict.goal` carries the
  Stop hook judge's read of the session's goal (the latest `/goal` condition, else the
  first request): `met`, `partly`, `not_met` or `unclear`, with what is left and the proof.
  AGI EXT draws it as "✓ Goal met" or "N left" on the card. Needs the `.agents` stop judge
  that writes it; without it the row is unchanged. Source:
  `cli/src/lib/session/hook-sessions.ts`.
