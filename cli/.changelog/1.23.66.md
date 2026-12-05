- **A live Claude row lists the shared pages its replies link.** `sharedLinks`
  (`[{ url, atMs }]`, newest first) carries every share.getrush.ai and Claude
  artifact link the agent gave, so a panel can put the latest one first instead of
  only finding links in the last reply. The resumable parse state moves to v8 and
  the content index to v10, so every transcript is read again once and links an
  agent already shared show up without waiting for its next line. Source: `cli/src/lib/session/touched.ts`.
