- **A card keeps its ask across a resume (PHNX-4439).** The Stop hooks' done-check
  (`doneVerdict`) and turn judge (`turnVerdict`) are now read from the session's turn
  record, `~/.agents/.cache/state/turns/<session_id>.json`, instead of the per-process
  record, and a verdict stands until you write again. Before, a resume, reload or crash
  started a new process and the row dropped every verdict older than it, so a session that
  ended on a question showed no ask until its next turn: on 2026-12-04 at 8:45 PM, 29 of 54
  live sessions had no turn verdict, 22 of them with no turn since their restart. Needs the
  `.agents` hooks that write the turn record (phnx-labs/.agents#574), synced before this
  release; a session already idle on an ask at the upgrade shows it again after its next
  stop. Source:
  `cli/src/lib/session/hook-sessions.ts`, `cli/src/lib/session/active.ts`.
