- **A live Claude row lists the shared pages its replies link.** `sharedLinks`
  (`[{ url, atMs }]`, newest first) carries every share.getrush.ai and Claude
  artifact link the agent gave, so a panel can put the latest one first instead of
  only finding links in the last reply. The resumable parse state moves to v8, so
  each transcript re-parses once. Source: `cli/src/lib/session/touched.ts`.
