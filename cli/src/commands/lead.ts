import type { Command } from 'commander';
import chalk from 'chalk';
import { setHelpSections } from '../lib/help.js';
import { writeStdoutFlushed } from '../lib/stdout.js';
import { connectHost, ensureHost, requireProjectDef, sendRequest } from '../lib/lead/client.js';
import { runConfirm, runReview } from '../lib/lead/act.js';
import { ConfirmError } from '../lib/lead/confirm.js';
import { AUTO_DELAY_MS, LEAD_MODES, isLeadMode, readLeadMode, writeLeadMode } from '../lib/lead/auto.js';
import { leadAccount, leadModel } from '../lib/lead/harness.js';
import { LeadSpeaker } from '../lib/lead/speak.js';
import { statusFromFiles, type LeadStatus } from '../lib/lead/host.js';
import { ensureLeadDir, leadPaths, listLeadProjects } from '../lib/lead/paths.js';
import { readHistory, type LeadHistoryTrigger } from '../lib/lead/store.js';
import { readVocab, vocabSources } from '../lib/lead/vocab.js';
import type { LeadEvent } from '../lib/lead/events.js';
import {
  LINEAR_STATUSES, LeadToolError, MAX_TASKS_LIMIT, PR_VERBS, leadToolContext, parseEditorContext, toolAnswer, toolAttention, toolOpen,
  startReview, toolDispatch, toolLinearCreate, toolLinearTasks, toolLinearView, toolPrAct, toolPrsList, toolRemember, toolReview, toolRoster,
  toolRosterSession, toolSend, toolStart, toolStop, type EditorContext,
} from '../lib/lead/tools.js';

function toolAction<A extends unknown[]>(fn: (...args: A) => Promise<string> | string): (...args: A) => Promise<void> {
  return async (...args: A) => {
    try {
      const out = await fn(...args);
      await writeStdoutFlushed(`${out}\n`);
    } catch (err) {
      process.stderr.write(`error: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 1;
    }
  };
}

export function registerLeadToolCommands(lead: Command): void {
  const tool = lead
    .command('tool', { hidden: true })
    .description('The fixed-shape commands a Lead may run (only inside a Lead; the harness allows nothing else)');
  setHelpSections(tool, {
    notes: `
      - These run inside the Lead's Claude process, which sets AGENTS_LEAD_PROJECT. Each has one fixed shape:
        no --mode, --secrets, --device, --lease, --cloud or pass-through arguments exist on any of them.
      - answer, send, start, dispatch, stop, review and prs merge|comment|ready|rerun|close never act: each mints a
        confirm token (10 minutes) the owner runs with agents lead confirm <token>. In auto mode the host runs
        an answer to a plain question of this project and a review itself ${AUTO_DELAY_MS / 1000} s later unless the owner undoes it (agents lead mode).
      - roster, attention and prs list read the Lead host's live feed or GitHub; linear reads or creates tickets.
    `,
  });
  const strict = (c: Command) => c.allowExcessArguments(false).allowUnknownOption(false);

  strict(tool.command('roster'))
    .description('List live sessions for this project (or --project) from the Lead host\'s live feed; --session shows one session\'s last two turns')
    .option('--project <name>', 'Another project')
    .option('--session <id>', 'Show this session\'s last two turns of conversation (no tool calls)')
    .action(toolAction(async (opts: { project?: string; session?: string }) =>
      opts.session ? toolRosterSession(leadToolContext(), opts.session) : toolRoster(leadToolContext(), opts.project)));

  strict(tool.command('open'))
    .description('Open one session, PR or ticket on the owner\'s screen at once (it changes nothing, so it needs no Confirm)')
    .option('--session <id>', 'A live session of this project')
    .option('--pr <n>', 'A PR number in this project\'s repository')
    .option('--ticket <id>', 'A Linear ticket id')
    .action(toolAction(async (opts: { session?: string; pr?: string; ticket?: string }) => toolOpen(leadToolContext(), opts)));

  strict(tool.command('attention'))
    .description('List every open ask across the fleet from the Lead host\'s live feed: key, session, host, project, age, question, choices')
    .action(toolAction(async () => toolAttention(leadToolContext())));

  strict(tool.command('answer'))
    .description('Queue an answer to one open ask for the owner\'s Confirm (feed answer runs on confirm)')
    .requiredOption('--key <key>', 'The attention key from the attention tool')
    .option('--choice <id>', 'A choice id of that ask')
    .option('--text <answer>', 'A free-text answer (one line)')
    .action(toolAction(async (opts: { key: string; choice?: string; text?: string }) => {
      if ((opts.choice === undefined) === (opts.text === undefined)) throw new LeadToolError('Pass exactly one of --choice <id> or --text <answer>.');
      return toolAnswer(leadToolContext(), opts.key, opts.choice !== undefined ? { choice: opts.choice } : { text: opts.text! });
    }));

  strict(tool.command('dispatch'))
    .description('Queue for Confirm: move a ticket to In Progress, delegate it, and start the agent on it in edit mode')
    .requiredOption('--ticket <id>', 'Ticket id, e.g. PHNX-4365')
    .option('--agent <agent>', 'Agent to run', 'claude')
    .action(toolAction(async (opts: { ticket: string; agent: string }) => toolDispatch(leadToolContext(), opts.ticket, opts.agent)));

  strict(tool.command('start'))
    .description('Queue for Confirm: start an agent in edit mode on a task with no ticket')
    .requiredOption('--agent <agent>', 'Agent to run')
    .argument('<task...>', 'The task (after --)')
    .action(toolAction(async (task: string[], opts: { agent: string }) => toolStart(leadToolContext(), opts.agent, task.join(' '))));

  strict(tool.command('send'))
    .description('Queue for Confirm: type a message into a running session of this project (slash commands are refused)')
    .requiredOption('--session <id>', 'Session id or 8+ character prefix')
    .argument('<text...>', 'The message (after --)')
    .action(toolAction(async (text: string[], opts: { session: string }) => toolSend(leadToolContext(), opts.session, text.join(' '))));

  strict(tool.command('review'))
    .description('Queue a reviewer for an open review request: an independent claude run that comments on the PR and never merges')
    .requiredOption('--key <key>', 'The attention key of a review request, from the attention tool')
    .action(toolAction(async (opts: { key: string }) => toolReview(leadToolContext(), opts.key)));

  strict(tool.command('stop'))
    .description('Queue for Confirm: stop a session; mints a confirm token, never stops anything')
    .requiredOption('--session <id>', 'Session id or 8+ character prefix')
    .action(toolAction(async (opts: { session: string }) => toolStop(leadToolContext(), opts.session)));

  const prs = tool.command('prs').description('This project\'s open PRs: list them, or queue one action on one for Confirm');
  strict(prs.command('list'))
    .description('List this project\'s open PRs (repo#number, draft, title)')
    .option('--repo <owner/repo>', 'Only this attached repo')
    .action(toolAction(async (opts: { repo?: string }) => toolPrsList(leadToolContext(), opts.repo)));
  for (const verb of PR_VERBS) {
    const cmd = strict(prs.command(verb))
      .description(`Queue for Confirm: agents projects prs ${verb} on one PR of this project`)
      .requiredOption('--repo <owner/repo>', 'An attached repo of this project')
      .requiredOption('--number <n>', 'The PR number');
    if (verb === 'merge' || verb === 'ready') cmd.option('--sha <head>', 'The head commit to pin (merge reads the live head when omitted)');
    if (verb === 'comment') cmd.requiredOption('--body <text>', 'The comment');
    if (verb === 'rerun') cmd.option('--run-id <id>', 'Which failing run, when the head has several');
    cmd.action(toolAction(async (opts: { repo: string; number: string; sha?: string; body?: string; runId?: string }) =>
      toolPrAct(leadToolContext(), verb, opts)));
  }

  const linear = tool.command('linear').description('Read this project\'s Linear tickets, or create one');
  strict(linear.command('tasks'))
    .description('List tickets of this project')
    .option('--status <status>', LINEAR_STATUSES.join('|'), 'open')
    .option('--limit <n>', `1-${MAX_TASKS_LIMIT}`, '20')
    .action(toolAction(async (opts: { status: string; limit: string }) =>
      toolLinearTasks(leadToolContext(), opts.status, Number.parseInt(opts.limit, 10))));
  strict(linear.command('view'))
    .description('Show one ticket')
    .argument('<id>', 'Ticket id')
    .action(toolAction(async (id: string) => { leadToolContext(); return toolLinearView(id); }));
  strict(linear.command('create'))
    .description('Create a ticket in this project')
    .requiredOption('--title <title>', 'Title')
    .option('--description <text>', 'Description')
    .action(toolAction(async (opts: { title: string; description?: string }) =>
      toolLinearCreate(leadToolContext(), opts.title, opts.description)));

  strict(tool.command('remember'))
    .description('Save one short note to the Lead\'s memory.md')
    .argument('<note...>', 'The note (after --)')
    .action(toolAction(async (note: string[]) => toolRemember(leadToolContext(), note.join(' '))));
}

async function jsonOrStderrError(err: unknown, json: boolean | undefined, reason = 'refused', extra: Record<string, unknown> = {}): Promise<void> {
  const message = err instanceof Error ? err.message : String(err);
  if (json) await writeStdoutFlushed(`${JSON.stringify({ type: 'error', message, reason, ...extra })}\n`);
  else process.stderr.write(`error: ${message}\n`);
  process.exitCode = 1;
}

const TRIGGER_NOTE: Record<LeadHistoryTrigger, string> = {
  asks: '(on its own, for new asks)',
  confirm: '(you confirmed a held action)',
  auto: '(auto mode ran a held action)',
  skip: '(you skipped a held action)',
  undo: '(you undid an auto action)',
};

function printJsonLine(obj: unknown): void {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function humanRenderer(): (e: LeadEvent) => void {
  let sawText = false;
  return (e) => {
    switch (e.type) {
      case 'turn':
        if (e.engine === 'cold') process.stderr.write(chalk.gray(`starting the Lead for ${e.project}…\n`));
        return;
      case 'tool':
        if (e.state === 'run') process.stderr.write(chalk.gray(`  $ ${e.cmd}\n`));
        else process.stderr.write(chalk.gray(`  ${e.state === 'ok' ? '✓' : '✗'} ${e.label} ${e.secs}s\n`));
        return;
      case 'text':
        sawText = true;
        process.stdout.write(e.delta);
        return;
      case 'open':
        process.stdout.write(chalk.gray(`  opened ${e.ref.kind === 'session' ? e.ref.title : e.ref.kind === 'pr' ? e.ref.url : e.ref.url ?? e.ref.id}\n`));
        return;
      case 'confirm':
        process.stdout.write(e.runAtMs !== undefined
          ? `\n${chalk.yellow(`Auto in ${Math.max(0, Math.round((e.runAtMs - Date.now()) / 1000))} s: ${e.label}`)} → undo: agents lead confirm ${e.token} --cancel\n`
          : `\n${chalk.yellow(`Confirm: ${e.label}`)} → agents lead confirm ${e.token}\n`);
        if (e.detail) process.stdout.write(chalk.gray(`  ${e.detail.split('\n').join('\n  ')}\n`));
        return;
      case 'done':
        if (!sawText) process.stdout.write(e.text);
        process.stdout.write('\n');
        return;
      case 'error':
        process.stderr.write(chalk.red(`error: ${e.message}\n`));
        return;
      default:
        return;
    }
  };
}

function parseVoice(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(`--voice expects seconds as a number, got '${raw}'.`);
  return n;
}

async function liveStatus(project: string): Promise<LeadStatus> {
  const socket = await connectHost(project);
  if (!socket) return statusFromFiles(project, leadPaths(project), leadModel(), leadAccount());
  let status: LeadStatus | null = null;
  await sendRequest(socket, { op: 'status' }, (obj) => { status = obj as unknown as LeadStatus; });
  if (!status) throw new Error(`The Lead host for '${project}' closed without a status.`);
  return status;
}

function renderStatus(s: LeadStatus): string {
  const ctx = s.contextPct === null ? '' : ` · context ${s.contextPct}%`;
  const session = s.session ? s.session.slice(0, 8) : 'none';
  return `${chalk.bold(s.project)}  ${s.state}  ${s.mode}  session ${session}  ${s.turns} turns  model ${s.model}${s.account ? `  account ${s.account}` : ''}${ctx}${s.busy ? '  (busy)' : ''}`;
}

export function registerLeadCommand(program: Command): void {
  const lead = program
    .command('lead', { hidden: true })
    .description('Talk to the per-project Lead: one warm headless Claude that dispatches and manages your agents');

  setHelpSections(lead, {
    examples: `
      # Ask the Lead (starts its warm host on first use; later turns reuse it)
      agents lead ask --project rush -- what is running?
      agents lead ask --project rush --json -- put Claude on PHNX-4365

      # Pass what the editor shows so "this one" resolves, and hear the answer as it streams
      agents lead ask --project rush --context '{"front":{"sessionId":"4b2f1a9c-…","title":"Fix login","tab":3}}' -- what is this one stuck on?
      agents lead ask --project rush --speak -- what needs me?

      # Anything that acts (answer, send, start, dispatch, stop, a PR action) is held; run the token it printed
      agents lead confirm c_0123456789abcdef

      # Send a held message or free-text answer in your own words, or drop it
      agents lead confirm c_0123456789abcdef --text "rebase on main first"
      agents lead confirm c_0123456789abcdef --skip

      # Away from the desk: answers to plain questions and reviewers go out 5 s after the Lead queues them
      agents lead mode auto --project rush
      agents lead status --project rush --json          # .auto lists what ran, or is about to
      agents lead confirm c_0123456789abcdef --cancel   # undo one before it runs; the draft stays on the card

      # Start a reviewer for a review request yourself
      agents lead review --key box-a/4b2f1a9c-…/pr12:REVIEW_REQUIRED --project rush --json

      # What it said before, its state, and shutting it down
      agents lead history --project rush --limit 20 --json
      agents lead status --json
      agents lead stop --project rush
    `,
    notes: `
      - One host process per project owns the Claude child and survives the caller exiting.
        Its files live in ~/.agents/lead/<project>/ (session.json, memory.md, history.ndjson, host.log).
      - The Lead runs with isolated settings and may only run the fixed-shape agents lead tool commands.
      - Every action goes through a confirm token, which expires after 10 minutes; confirm runs the exact
        agents argv the Lead queued (agents feed answer, agents send, agents run, agents ps stop, agents projects prs …).
      - lead mode ask (the default) holds every action for you. lead mode auto lets the host run an answer to a plain
        question of this project, and a reviewer, ${AUTO_DELAY_MS / 1000} s after the Lead queues them, unless you undo with
        confirm --cancel. An answer about money, publishing, deleting, credentials or someone outside stays held, and so
        do approval prompts, other projects' asks and any ask auto mode already handled; send, stop, dispatch, start and
        PR actions always do.
      - The model is the lead.model setting (default sonnet): agents config set lead.model <model>.
      - The account is the lead.account setting: agents config set lead.account <name> runs the Lead on
        claude#<name>; unset, each session takes the account rotation picks.
      - --speak reads ELEVENLABS_API_KEY from the secrets bundle lead.voice.bundle (default elevenlabs) and plays
        each finished sentence with afplay (macOS) or ffplay; a voice failure is one stderr line, never a failed turn.
    `,
  });

  lead
    .command('ask')
    .description('Send one message to the project Lead and stream its reply')
    .requiredOption('--project <name>', 'Project name from agents projects list')
    .option('--voice <secs>', 'The text is a voice transcript of this many seconds')
    .option('--context <json>', 'Editor context as a JSON object, e.g. {"front":{"sessionId":"…","title":"…","tab":3},"tabs":[…]}')
    .option('--speak', 'Speak the answer on this machine as it streams (ElevenLabs; see notes)')
    .option('--json', 'Stream NDJSON events (turn, status, tool, text, confirm, done, error)')
    .argument('<text...>', 'What to ask (put it after --)')
    .action(async (words: string[], opts: { project: string; voice?: string; context?: string; speak?: boolean; json?: boolean }) => {
      const render = opts.json ? (e: LeadEvent) => printJsonLine(e) : humanRenderer();
      let speaker: LeadSpeaker | null = null;
      const emit = (e: LeadEvent) => { render(e); speaker?.onEvent(e); };
      let failed = false;
      try {
        const voice = parseVoice(opts.voice);
        const context: EditorContext | undefined = opts.context === undefined ? undefined : parseEditorContext(opts.context);
        requireProjectDef(opts.project);
        const text = words.join(' ').trim();
        if (!text) throw new Error('Nothing to ask: pass the text after --.');
        if (opts.speak) speaker = LeadSpeaker.start();
        const socket = await ensureHost(opts.project);
        let finished = false;
        await sendRequest(socket, { op: 'ask', text, ...(voice !== undefined ? { voice } : {}), ...(context ? { context } : {}) }, (obj) => {
          const e = obj as unknown as LeadEvent;
          if (e.type === 'done') finished = true;
          if (e.type === 'error') failed = true;
          emit(e);
        });
        if (!finished && !failed) {
          failed = true;
          emit({ type: 'error', message: `The Lead host for '${opts.project}' closed the stream before the turn finished; see ${leadPaths(opts.project).log}` });
        }
      } catch (err) {
        failed = true;
        emit({ type: 'error', message: err instanceof Error ? err.message : String(err) });
      }
      await writeStdoutFlushed('');
      if (failed) process.exitCode = 1;
      await speaker?.drain();
    });
  lead
    .command('confirm')
    .description('Run an action the Lead held for confirmation (answer, send, start, dispatch, stop or a PR action), by its token')
    .argument('<token>', 'The c_… token from the confirm event')
    .option('--text <reply>', 'Send a held message or free-text answer with these words instead of the Lead\'s')
    .option('--skip', 'Drop the held action without running it (a drafted answer leaves the card)')
    .option('--cancel', 'Undo an action auto mode is about to run; a drafted answer stays on the card to send by hand')
    .option('--json', 'Stream NDJSON events (tool, done, error)')
    .action(async (token: string, opts: { json?: boolean; text?: string; skip?: boolean; cancel?: boolean }) => {
      const emit = opts.json ? (e: LeadEvent) => printJsonLine(e) : humanRenderer();
      let ok = false;
      try {
        ok = await runConfirm(token, emit, undefined, { text: opts.text, skip: opts.skip, cancel: opts.cancel });
      } catch (err) {
        emit({ type: 'error', message: err instanceof Error ? err.message : String(err), ...(err instanceof ConfirmError ? { reason: err.reason } : {}) });
      }
      await writeStdoutFlushed('');
      if (!ok) process.exitCode = 1;
    });

  lead
    .command('history')
    .description('Print finished Lead turns for a project, oldest first')
    .requiredOption('--project <name>', 'Project name')
    .option('--limit <n>', 'Only the last N turns')
    .option('--json', 'Print a JSON array of turns')
    .action(async (opts: { project: string; limit?: string; json?: boolean }) => {
      const limit = opts.limit === undefined ? undefined : Number.parseInt(opts.limit, 10);
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) throw new Error(`--limit expects a positive integer, got '${opts.limit}'.`);
      const turns = readHistory(leadPaths(opts.project), limit);
      if (opts.json) {
        await writeStdoutFlushed(`${JSON.stringify(turns, null, 2)}\n`);
        return;
      }
      if (turns.length === 0) {
        console.log(chalk.gray(`No Lead turns for ${opts.project} yet.`));
        return;
      }
      for (const t of turns) {
        console.log(`${chalk.gray(t.at)}  ${t.trigger ? chalk.gray(TRIGGER_NOTE[t.trigger]) : `${chalk.cyan('>')} ${t.ask}`}`);
        console.log(`  ${t.text.split('\n').join('\n  ')}\n`);
      }
    });

  lead
    .command('status')
    .description('Show whether each project Lead is warm, cold or stopped, with its session and context use')
    .option('--project <name>', 'Only this project')
    .option('--json', 'Print JSON (an object with --project, else an array)')
    .action(async (opts: { project?: string; json?: boolean }) => {
      const projects = opts.project ? [opts.project] : listLeadProjects();
      const statuses = await Promise.all(projects.map((p) => liveStatus(p)));
      if (opts.json) {
        await writeStdoutFlushed(`${JSON.stringify(opts.project ? statuses[0] : statuses, null, 2)}\n`);
        return;
      }
      if (statuses.length === 0) {
        console.log(chalk.gray('No Lead has run on this machine yet. Start one with: agents lead ask --project <name> -- <text>'));
        return;
      }
      for (const s of statuses) console.log(renderStatus(s));
    });

  lead
    .command('mode')
    .description('Read or set whether the project Lead holds every action for you (ask) or answers plain questions and starts reviewers itself (auto)')
    .argument('[mode]', LEAD_MODES.join('|'))
    .requiredOption('--project <name>', 'Project name')
    .option('--json', 'Print {project, mode}')
    .action(async (mode: string | undefined, opts: { project: string; json?: boolean }) => {
      try {
        requireProjectDef(opts.project);
        const paths = ensureLeadDir(opts.project);
        if (mode !== undefined) {
          if (!isLeadMode(mode)) throw new Error(`Mode must be one of ${LEAD_MODES.join(', ')}, got '${mode}'.`);
          writeLeadMode(paths, mode);
        }
        const now = readLeadMode(paths);
        await writeStdoutFlushed(opts.json
          ? `${JSON.stringify({ project: opts.project, mode: now })}\n`
          : `${opts.project}: ${now === 'auto' ? `auto (answers to plain questions and reviewers go out ${AUTO_DELAY_MS / 1000} s after the Lead queues them unless you undo)` : 'ask (every action waits for your Confirm)'}\n`);
      } catch (err) {
        await jsonOrStderrError(err, opts.json);
      }
    });

  lead
    .command('review')
    .description('Start a reviewer now for an open review request: claude reviews the PR as a non-author and comments on it, never merging')
    .requiredOption('--key <key>', 'The attention key of the review request')
    .requiredOption('--project <name>', 'Project name')
    .option('--json', 'Print {started, log, pid}')
    .action(async (opts: { key: string; project: string; json?: boolean }) => {
      try {
        requireProjectDef(opts.project);
        const out = await startReview(opts.project, opts.key);
        if (!out.started && out.reason === 'failed') {
          await jsonOrStderrError(new Error(`Could not start a reviewer: ${out.error}. Log: ${out.log}`), opts.json, 'failed', { log: out.log });
          return;
        }
        await writeStdoutFlushed(opts.json ? `${JSON.stringify(out)}\n` : `${out.started ? 'Started a reviewer' : 'A reviewer for this ask is still running'}. Log: ${out.log}\n`);
      } catch (err) {
        await jsonOrStderrError(err, opts.json);
      }
    });

  lead
    .command('review-run', { hidden: true })
    .description('Run one reviewer for a PR in an empty temp directory and post its review as a comment (started by confirm or lead review, not by hand)')
    .argument('<url>', 'The pull request URL')
    .requiredOption('--project <name>', 'Project name')
    .requiredOption('--token <token>', 'The auto record this run settles')
    .requiredOption('--key <key>', 'The attention key it reviews')
    .action(async (url: string, opts: { project: string; token: string; key: string }) => {
      try {
        if (!(await runReview({ project: opts.project, prUrl: url, token: opts.token }))) process.exitCode = 1;
      } catch (err) {
        await jsonOrStderrError(err, false);
      }
    });

  const vocab = lead
    .command('vocab')
    .description('List the names a speech-to-text model should know: projects, devices, open ticket ids, skills and MCP servers')
    .option('--project <name>', 'Only this project\'s open ticket ids')
    .option('--json', 'Print a JSON array of terms')
    .action(async (opts: { project?: string; json?: boolean }) => {
      let sources;
      try {
        sources = vocabSources(opts.project);
      } catch (err) {
        process.stderr.write(`error: ${err instanceof Error ? err.message : String(err)}\n`);
        process.exitCode = 1;
        return;
      }
      const { terms, unavailable } = await readVocab(sources);
      for (const u of unavailable) process.stderr.write(`vocab: ${u.source} unavailable: ${u.error}\n`);
      await writeStdoutFlushed(opts.json ? `${JSON.stringify(terms, null, 2)}\n` : terms.map((t) => `${t}\n`).join(''));
    });
  setHelpSections(vocab, {
    examples: `
      # Key terms for transcription, deduped and capped at 1,000 (ElevenLabs Scribe's keyterms limit)
      agents lead vocab --json
      agents lead vocab --project rush --json
    `,
    notes: `
      - The list goes to a transcription vendor, so it holds names only: no ticket or session titles,
        nothing a session said, and no secrets bundle names.
      - A term over 50 characters or 5 words is left out, as Scribe refuses it.
      - A source that cannot be read prints one "vocab: <source> unavailable: …" line on stderr; the rest still print.
    `,
  });

  registerLeadToolCommands(lead);

  lead
    .command('stop')
    .description('Stop a project Lead host and its Claude process (its session stays resumable)')
    .requiredOption('--project <name>', 'Project name')
    .option('--json', 'Print {project, stopped}')
    .action(async (opts: { project: string; json?: boolean }) => {
      const socket = await connectHost(opts.project);
      let stopped = false;
      if (socket) await sendRequest(socket, { op: 'stop' }, () => { stopped = true; });
      if (opts.json) printJsonLine({ project: opts.project, stopped });
      else console.log(stopped ? `Stopped the Lead for ${opts.project}.` : `The Lead for ${opts.project} was not running.`);
    });
}
