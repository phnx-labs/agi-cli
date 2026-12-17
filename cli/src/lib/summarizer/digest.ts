import { parseSession, renderJson, type SessionAgentId, type SessionEvent } from '@phnx-labs/sessions-cli/reader';

const TOOL_ERRORS_AS_TRAINED = 0;
const TAG_BLOCK = /<([a-zA-Z_-]+)[^>]*>[\s\S]*?<\/\1>/g;
const INJECTED = [
  '## Host & Fleet', '# AGENTS.md', 'Caveat:', '# Context from my IDE', '<', 'SessionStart', 'UserPromptSubmit',
  'Base directory for this skill', 'This session is being continued', 'Stop hook feedback',
];

function clip(s: string, n: number): string {
  const chars = Array.from(s.split(/\s+/).filter(Boolean).join(' '));
  return chars.length <= n ? chars.join('') : `${chars.slice(0, n - 1).join('')}…`;
}

function realUser(text: string): string {
  const t = text.replace(TAG_BLOCK, '').trim();
  return !t || INJECTED.some((p) => t.startsWith(p)) ? '' : t;
}

export interface SessionDigest {
  digest: string;
  requestSections: string;
}

export function buildSessionDigest(events: SessionEvent[]): SessionDigest | undefined {
  const msgs = events.filter((e) => e.type === 'message' && (e.role === 'user' || e.role === 'assistant'));
  const users = new Map<SessionEvent, string>();
  for (const e of msgs) {
    if (e.role !== 'user') continue;
    const t = realUser(e.content ?? '');
    if (t) users.set(e, t);
  }
  if (users.size === 0) return undefined;
  const kept = msgs.filter((e) => e.role === 'assistant' || users.has(e));
  const textOf = (e: SessionEvent) => users.get(e) ?? e.content ?? '';
  const tools = new Map<string, number>();
  let toolCalls = 0;
  for (const e of events) {
    if (e.type !== 'tool_use') continue;
    const name = e.tool || 'tool';
    tools.set(name, (tools.get(name) ?? 0) + 1);
    toolCalls++;
  }
  const topTools = [...tools.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, v]) => `${k} ${v}`).join(', ');
  const [first, ...later] = [...users.keys()];
  const laterUsers = later.map((e) => clip(textOf(e), 300)).slice(-3);
  const tail = kept.slice(-8).filter((e) => e !== first).map((e) => `${e.role!.toUpperCase()}: ${clip(textOf(e), 700)}`);
  const parts = [`REQUEST:\n${clip(textOf(first!), 1800)}`];
  if (laterUsers.length) parts.push(`LATER USER MESSAGES:\n${laterUsers.map((u) => `- ${u}`).join('\n')}`);
  const requestSections = parts.join('\n\n');
  parts.push(`ACTIVITY: ${kept.length} messages, ${toolCalls} tool calls (${topTools}), ${TOOL_ERRORS_AS_TRAINED} tool errors`);
  parts.push(`END OF SESSION (oldest first):\n${tail.slice(-6).join('\n')}`);
  return { digest: parts.join('\n\n'), requestSections };
}

export function readSessionDigest(filePath: string, agent?: string): SessionDigest | undefined {
  const events = parseSession(filePath, agent as SessionAgentId | undefined);
  return buildSessionDigest(JSON.parse(renderJson(events)) as SessionEvent[]);
}

export function sessionTitleModelInput(
  ctx: { project?: string | null; ticketId?: string | null; gitBranch?: string | null },
  digest: SessionDigest,
): string {
  const head = [
    ctx.project ? `Repository: ${ctx.project}` : null,
    ctx.ticketId ? `Ticket: ${ctx.ticketId}` : null,
    ctx.gitBranch ? `Branch: ${ctx.gitBranch}` : null,
  ].filter(Boolean).join('\n');
  return `${head}\n\n${digest.requestSections}`.trim();
}
