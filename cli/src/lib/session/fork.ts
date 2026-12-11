import type { SessionMeta } from '@phnx-labs/sessions-cli/reader';
import { sessionHeadline } from './title.js';

interface ForkRecapChanges {
  created: number;
  modified: number;
  deleted: number;
}

interface ForkRecapInput {
  agent: string;
  label: string;
  cwd?: string;
  ticketId?: string;
  machine?: string;
  readHost?: string;
  readHostIfMissing?: boolean;
  shortId: string;
  id: string;
  lastAssistant?: string;
  changes?: ForkRecapChanges;
}

const LAST_LINE_CAP = 400;

function trimLastLine(text: string): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= LAST_LINE_CAP) return collapsed;
  return `${collapsed.slice(0, LAST_LINE_CAP).trimEnd()}…`;
}

export function forkLabelFor(session: Pick<SessionMeta, 'label' | 'generatedTitle' | 'topic' | 'shortId' | 'cwd'>): string {
  return sessionHeadline(session) || session.shortId;
}

const FORK_OPENING_RE = /^(?:Catch up on a prior \S+ session \("(.+)"\)\. Don't carry on its work|Continue a prior \S+ session \("(.+)"\)\. Pick up where it left off)/;
const FORK_SOURCE_RE = /^Source session \S+(?: on \S+)?(?:: read it with `sessions ([^`\s]+) --markdown(?: --host [^`\s]+)?`| — run `\/continue ([^`\s]+)` if you need the full transcript\.$)/m;

export interface ForkSource {
  label: string;
  id?: string;
}

export function forkSourceOf(firstUserMessage: string | null | undefined): ForkSource | undefined {
  const open = firstUserMessage ? FORK_OPENING_RE.exec(firstUserMessage) : null;
  const label = open?.[1] ?? open?.[2];
  if (!label) return undefined;
  const m = FORK_SOURCE_RE.exec(firstUserMessage!);
  const id = m?.[1] ?? m?.[2];
  return id ? { label, id } : { label };
}

export function buildForkRecap(input: ForkRecapInput): string {
  const lines: string[] = [];
  lines.push(`Catch up on a prior ${input.agent} session ("${input.label}"). Don't carry on its work: I'll ask you something about it next.`);
  if (input.cwd) lines.push(`Working directory: ${input.cwd}`);
  if (input.ticketId) lines.push(`Ticket: ${input.ticketId}`);

  const last = input.lastAssistant ? trimLastLine(input.lastAssistant) : '';
  if (last) lines.push(`It last said: "${last}"`);

  const chg = input.changes;
  if (chg && (chg.created || chg.modified || chg.deleted)) {
    lines.push(`Changes so far: +${chg.created} ~${chg.modified} -${chg.deleted}.`);
  }

  const origin = input.machine ? ` on ${input.machine}` : '';
  lines.push(
    `Source session ${input.shortId}${origin}: read it with \`sessions ${input.id} --markdown${input.readHost && !input.readHostIfMissing ? ` --host ${input.readHost}` : ''}\`${input.readHost && input.readHostIfMissing ? ` (not found here? add \`--host ${input.readHost}\`)` : ''}, then tell me in two lines what you know and wait for my question.`,
  );
  return lines.join('\n');
}
