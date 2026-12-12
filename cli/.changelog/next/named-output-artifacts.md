- **A live row lists the media its agent named, not only the files it wrote with
  Write/Edit.** An agent that renders `~/Desktop/reel.mp4` with ffmpeg in a shell call
  and says "it's at ~/Desktop/reel.mp4" now gets that file in its row's `artifacts`
  (`agents ps --json`, `agents ps watch --json`) with `kind: "video"`; images, PDFs,
  HTML and Markdown the same way. Every indexed harness records the paths its replies
  name beside `sharedLinks`; a path counts when it exists under this machine's home,
  has a viewable extension, and is not inside a git checkout. `artifacts` is now
  ordered newest first. The resumable parse states move to Claude v9, Codex v7, Kimi
  v5 and Grok v2 and the content index to v12, so transcripts are read again once. Source:
  `cli/src/lib/session/touched.ts`, `cli/src/lib/session/active.ts`.
