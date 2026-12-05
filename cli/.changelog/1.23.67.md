- **Every hook fire costs about 90 ms less.** The generated hook shim used to start
  Python five times around each hook (probe, stdin parse, three timestamps), ~110 ms
  against hook bodies of 10-65 ms. It now times with `date +%s%N` and reads `cwd` /
  `session_id` with a bash match, starting Python only for a `matches` predicate, a
  missing source or a cached hook. The 15 Bash PreToolUse guards a Claude tool call
  waits on went from ~255 ms to ~105 ms. Shims regenerate on `agents hooks sync`.
  Source: `cli/src/lib/hooks/cache.ts`.
