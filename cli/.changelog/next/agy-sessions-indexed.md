- **Antigravity (`agy`) sessions are indexed with their titles.** agy 1.5 keeps a
  conversation across `brain/<id>/.system_generated/logs/transcript.jsonl`,
  `annotations/<id>.pbtxt` and `conversation_summaries.db`; the index read only
  `conversations/<id>.db`, so every agy row listed with no title, cwd or messages. A
  row now carries agy's generated title as its label (the first request when agy has
  not titled it), the workspace as cwd, first and last requests, model, token counts,
  duration, and tool calls read from the transcript. The session tracker also
  registers an `agents-session-tracker` SessionStart entry in agy's
  `~/.gemini/config/hooks.json` and reads agy's `conversationId`.
  Source: `cli/src/lib/session/antigravity.ts`, `packages/session-tracker/src/hook.sh`.
