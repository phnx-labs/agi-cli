- **A session learns when Rush answered a page mention it missed.** When a mention of a
  session on its page goes to a Rush run instead (the daemon was late or down), the daemon
  now types one notice into the session at its next prompt, naming the page, the mention and
  the run link from Rush's reply, so the session does not answer it again or contradict the
  run. Sent once, across daemon restarts. Source: `cli/src/lib/daemon/page-comments-service.ts`.
