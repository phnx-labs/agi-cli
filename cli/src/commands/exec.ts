
import { InvalidArgumentError, Option, type Command } from 'commander';
import chalk from 'chalk';
import type { ExecOptions, ExecMode, ExecEffort, FallbackEntry } from '../lib/exec.js';
import { isTierToken } from '../lib/model-tiers.js';
import type { AgentId } from '../lib/types.js';
import { RUN_AUTO_KEYWORD } from '../lib/types.js';
import type { ResolvedRunDefaults } from '../lib/run-defaults.js';
import type { DeviceAutoApplyResult } from '../lib/smart-launch.js';
import { setHelpSections } from '../lib/help.js';
import { formatModeSupportTable } from '../lib/agent-modes.js';
import { isInteractiveTerminal, requireInteractiveSelection } from './utils.js';
import { readMeta } from '../lib/state.js';
import type { RotateResult } from '../lib/accounting/rotate.js';
import { AGENTS, resolveAgentName, isAgentHardDeprecated, hardDeprecationError } from '../lib/agents.js';
import { parseAgentVersionSpec } from '../lib/agent-spec/agents.js';
import { recordDispatchedRun } from '../lib/audit/log.js';
import { maybeShowStarNudge } from '../lib/star-nudge.js';
import { warnUnpushedWork, shouldWarnUnpushed } from '../lib/warn-unpushed.js';
import { warnOrphanedOpenPr } from '../lib/pr-land-detach.js';
import { randomUUID } from 'crypto';
import { isSessionTrackedAgent } from '@phnx-labs/sessions-cli/reader';
import { applyActiveRulesPresetAtRun } from '../lib/rules/run-sync.js';
import { applySystemResourcesAtRun } from '../lib/system-run-sync.js';
import { handleBroadcast } from './run-broadcast.js';
import { bootMark } from '../lib/boot-profile.js';
import { parseTimeout } from '../lib/duration.js';

interface ExecCommandActionOptions {
  mode: ExecMode;
  effort: ExecEffort;
  model?: string;
  cwd?: string;
  project?: string;
  addDir: string[];
  env: string[];
  secrets: string[];
  autoSecrets?: boolean;
  json?: boolean;
  quiet?: boolean;
  headless?: boolean;
  interactive?: boolean;
  authCheck?: boolean;
  resume?: string | boolean;
  all?: boolean;
  teams?: boolean;
  dropped?: boolean;
  since?: string;
  limit?: string;
  sessionId?: string;
  name?: string;
  notify?: boolean;
  terminal?: string | boolean;
  verbose?: boolean;
  raw?: boolean;
  timeout?: string;
  fallback?: string;
  strategy?: string;
  account?: string;
  yes?: boolean;
  local?: boolean;
  host?: string;
  device?: string;
  on?: string;
  computer?: string;
  remoteCwd?: string;
  follow?: boolean;
  any?: boolean;
  secretsKeys?: string;
  allowExpired?: boolean;
  emitSessionId?: boolean;
  broadcast?: boolean;
  task?: string;
  listTasks?: boolean;
  results?: string | true;
  concurrency?: string;
}

export function parseExplicitSessionId(value: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(value)) {
    throw new InvalidArgumentError(
      'must contain only ASCII letters, digits, dots, underscores, or hyphens',
    );
  }
  return value;
}

export interface RunPickerMarkers {
  accountPicker: boolean;
  devicePicker: boolean;
  normalizedAgentSpec: string;
  valid: boolean;
  reason?: string;
}

export function parseRunPickerMarkers(agentSpec: string): RunPickerMarkers {
  let rest = agentSpec;
  let accountPicker = false;
  let devicePicker = false;
  let reason: string | undefined;
  while (rest.endsWith('#') || rest.endsWith('@')) {
    const marker = rest.endsWith('#') ? '#' : '@';
    if (marker === '#') {
      if (accountPicker && reason === undefined) reason = `the # picker marker may appear at most once in '${agentSpec}'`;
      accountPicker = true;
    } else {
      if (devicePicker && reason === undefined) reason = `the @ picker marker may appear at most once in '${agentSpec}'`;
      devicePicker = true;
    }
    rest = rest.slice(0, -1);
  }
  if (reason === undefined) {
    if (!rest) {
      reason = `'${agentSpec}' names no agent before the picker markers`;
    } else if (accountPicker && (rest.includes('@') || rest.includes('#'))) {
      reason = `an explicit pin in '${rest}' already selects what the # account picker chooses`;
    } else if (devicePicker && rest.includes('@')) {
      reason = `an explicit pin in '${rest}' cannot combine with the @ device picker`;
    }
  }
  return { accountPicker, devicePicker, normalizedAgentSpec: rest, valid: reason === undefined, reason };
}

export function hostTargetGiven(options: {
  host?: string;
  device?: string;
  on?: string;
  computer?: string;
}): string[] {
  return [options.host, options.device, options.on, options.computer].filter(
    (v): v is string => !!v,
  );
}

export function pinLocalWhenTargetIsSelf(
  options: { host?: string; device?: string; on?: string; computer?: string; local?: boolean },
  isSelf: (name: string) => boolean,
): boolean {
  const targets = hostTargetGiven(options);
  if (targets.length === 0 || !targets.every(isSelf)) return false;
  options.host = undefined;
  options.device = undefined;
  options.on = undefined;
  options.computer = undefined;
  options.local = true;
  return true;
}

export function runAccountPickerConflicts(options: {
  resume?: string | boolean;
  strategy?: string;
  account?: string;
  host?: string;
  device?: string;
  on?: string;
  computer?: string;
}): string[] {
  const conflicts: string[] = [];
  if (options.resume !== undefined) conflicts.push('--resume');
  if (options.strategy !== undefined) conflicts.push('--strategy');
  if (options.account) conflicts.push(`--account ${options.account}`);
  return conflicts;
}

export function runDevicePickerConflicts(options: {
  host?: string;
  device?: string;
  on?: string;
  computer?: string;
  local?: boolean;
}): string[] {
  const conflicts = hostTargetGiven(options).map((h) => `--device ${h}`);
  if (options.local) conflicts.push('--local');
  return conflicts;
}

export { RUN_AUTO_KEYWORD };

export function runAutoDefaultsToAffinity(
  options: { host?: string; device?: string; on?: string; computer?: string; local?: boolean },
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (options.local) return false;
  if (hostTargetGiven(options).length > 0) return false;
  if (env.AGENTS_RUN_AUTO_HOST_RESOLVED === '1') return false;
  return env.AGENTS_REMOTE_INTERACTIVE !== '1';
}

export function hostInteractiveNeedsCorrelationId(
  runAgent: string,
  hostSessionId: string | undefined,
  resumeId: string | undefined,
): boolean {
  if (resumeId) return false;
  if (runAgent === RUN_AUTO_KEYWORD) return true;
  return !hostSessionId && isSessionTrackedAgent(runAgent);
}

export function runStageLine(
  text: string,
  opts: { json?: boolean; quiet?: boolean },
  stderrIsTty: boolean = Boolean(process.stderr.isTTY),
): string | null {
  return stderrIsTty && !opts.json && !opts.quiet ? chalk.dim(`${text}\n`) : null;
}

function writeRunStage(text: string, opts: { json?: boolean; quiet?: boolean }): void {
  const line = runStageLine(text, opts);
  if (line) process.stderr.write(line);
}

function formatRotationBanner(result: RotateResult, verb: string = 'balanced'): string {
  const { picked, healthy, excluded } = result;
  const who = picked.email || picked.accountLabel;
  const label = who ? `${who} · ${picked.agent}@${picked.version}` : `${picked.agent}@${picked.version}`;
  const ratio = `${healthy.length} of ${healthy.length + excluded.length} healthy`;
  const caveat = result.usageUnverified ? ', usage unverified — no recent usage reading' : '';
  return `[agents] ${verb} picked ${label} (${ratio}${caveat})`;
}

export async function resolveRunCwd(
  options: Pick<ExecCommandActionOptions, 'cwd' | 'project' | 'remoteCwd' | 'addDir'>,
  opts: { forRemote: boolean },
): Promise<string | undefined> {
  if (!options.project) {
    if (!options.cwd || opts.forRemote) return options.cwd;
    const { expandLocalHome } = await import('../lib/project-root.js');
    return expandLocalHome(options.cwd);
  }
  if (options.cwd || options.remoteCwd) {
    console.error(chalk.red('Pass --project alone — not with --cwd or --remote-cwd.'));
    process.exit(1);
  }
  const { resolveProjectDirs } = await import('../lib/project-root.js');
  try {
    const { cwd, extraDirs } = await resolveProjectDirs(options.project, {
      forRemote: opts.forRemote,
    });
    if (extraDirs.length > 0) {
      const seen = new Set(options.addDir ?? []);
      options.addDir = [...(options.addDir ?? []), ...extraDirs.filter((d) => !seen.has(d))];
    }
    return cwd;
  } catch (err) {
    console.error(chalk.red((err as Error).message));
    process.exit(1);
  }
}

async function handleTerminalHandoff(
  agentSpec: string,
  options: ExecCommandActionOptions,
  prompt: string | undefined,
): Promise<void> {
  const { parseTerminalFlag, openRunInTerminal, liveHostSamples, currentContext } = await import('../lib/terminal/index.js');

  const parsed = parseTerminalFlag(options.terminal);
  if (parsed.error) {
    console.error(chalk.red(parsed.error));
    process.exit(1);
  }

  const rawTarget = parseRunPickerMarkers(agentSpec).normalizedAgentSpec.split('#')[0].split('@')[0];
  const knownAgent = resolveAgentName(rawTarget);
  const { profileExists } = await import('../lib/profiles.js');
  const hasProfile = profileExists(rawTarget);
  if (knownAgent && !hasProfile && isAgentHardDeprecated(knownAgent)) {
    console.error(chalk.red(hardDeprecationError(knownAgent)));
    process.exit(1);
  }
  if (!knownAgent) {
    if (!hasProfile) {
      console.error(chalk.red(
        `Unknown agent or profile: ${rawTarget}. See \`agents view\` for the installed harnesses.`,
      ));
      process.exit(1);
    }
  }
  if (hostTargetGiven(options).length) {
    const { RUN_OPTION_REJECT_MESSAGES } = await import('../lib/hosts/remote-cmd.js');
    console.error(chalk.red(RUN_OPTION_REJECT_MESSAGES.terminal));
    process.exit(1);
  }
  const streamFlag = options.json ? '--json' : options.emitSessionId ? '--emit-session-id' : undefined;
  if (streamFlag) {
    console.error(chalk.red(
      `${streamFlag} streams to stdout, but --terminal moves the run into a tab where you cannot read it. Drop one.`,
    ));
    process.exit(1);
  }

  const cwd = await resolveRunCwd(options, { forRemote: false });

  const sessions = await liveHostSamples();

  const result = await openRunInTerminal({
    argv: process.argv.slice(2),
    forced: parsed.backend,
    consumedValue: typeof options.terminal === 'string' ? options.terminal : undefined,
    cwd: cwd ?? process.cwd(),
    sessions,
    ctx: currentContext(),
    label: prompt === undefined ? 'the session' : 'the run',
  });

  if (!result.ok) {
    console.error(chalk.red(result.description ?? `Could not open a terminal: ${result.error ?? 'unknown error'}`));
    process.exit(1);
  }
  if (!options.quiet) console.log(result.description);
}

export function resumePickerOptionConflict(
  options: Pick<ExecCommandActionOptions, 'resume' | 'all' | 'teams' | 'since' | 'limit'>,
): string | undefined {
  const used = [
    options.all && '--all',
    options.teams && '--teams',
    options.since !== undefined && '--since',
    options.limit !== undefined && '--limit',
  ].filter(Boolean);
  if (used.length === 0 || options.resume === true || options.resume === '') return undefined;
  return `${used.join(', ')} only filter the session picker, so pass them with a bare --resume (no id), e.g. agents run claude --resume --all --since 7d.`;
}

export function registerRunCommand(program: Command): void {
  const runCmd = program
    .command('run [agent] [prompt]')
    .description('Execute an agent. Pass a prompt for headless runs; omit it to launch the agent interactively. With --broadcast, run the same prompt/task across an agent × model matrix.')
    .option('-m, --mode <mode>', 'How much the agent can do: plan (read-only), edit (can write files), auto (more autonomous than edit, mechanism per-harness: smart classifier auto-approves safe ops and still prompts for risky ones on Claude/Copilot; approval_policy=never over the edit sandbox on Codex, which never prompts; Grok\'s native --permission-mode auto), skip (bypass all permission prompts). Omitted, no permission flag is passed and the harness\'s own settings decide (Codex\'s launcher applies its edit policy); set a default with agents config set run.<agent>@*.mode <mode>. \'full\' accepted as alias for skip.', 'plan')
    .option('-e, --effort <effort>', 'Reasoning effort: low | medium | high | xhigh | max | auto (claude, codex, antigravity, droid, grok, muse)', 'auto')
    .option('--model <model>', 'Cost tier (cheap|default|best|ultra) or a concrete model id; tiers resolve per harness+version to a supported model')
    .option(
      '--env <key=value>',
      'Pass environment variable to the agent (repeatable, e.g., --env DEBUG=1 --env API_KEY=xyz)',
      (val: string, prev: string[]) => [...prev, val],
      []
    )
    .option(
      '--secrets <bundle>',
      'Inject a secrets bundle (repeatable). Values resolve from macOS Keychain at run time. See `secrets --help`.',
      (val: string, prev: string[]) => [...prev, val],
      []
    )
    .option(
      '--no-auto-secrets',
      'Skip auto-injection of the SHARE_WRITE_TOKEN from the `share` secrets bundle.',
    )
    .option(
      '--secrets-keys <keys>',
      'Inject only this comma-separated subset of keys from --secrets bundles (e.g. KEY1,KEY2). Missing keys are an error. Applies to all --secrets bundles on this run.',
    )
    .option('--allow-expired', 'Inject secrets even if their expiry date has passed (overrides the pre-run expiry abort).')
    .option('--cwd <dir>', 'Working directory for the agent (defaults to current directory). With --device, the directory ON the device.')
    .option(
      '-P, --project <ref>',
      'Project shorthand <slug>[@worktree], resolved against your projects root (auto-inferred, cached). Sets the cwd locally or on --device.',
    )
    .option(
      '--add-dir <dir>',
      'Grant access to an additional directory outside the project (Claude, Codex, Cursor, Kimi, Grok, Antigravity; repeatable)',
      (val: string, prev: string[]) => [...prev, val],
      []
    )
    .option('--json', 'Stream events as JSON lines (for parsing by other tools)')
    .option('--quiet', 'Suppress preamble (rotation banner, account line, "Running:" line) and warnings. --json drops the preamble alone.', false)
    .option('--headless', 'Force headless mode. Auto-enabled when a prompt is provided; pass explicitly to stay headless with no prompt (reads the prompt from stdin).', false)
    .option('--no-auth-check', 'Skip the pre-launch "looks logged out" warning on an interactive run (advisory; never blocks anyway). Also silenced by AGENTS_NO_AUTH_CHECK=1.')
    .option('-i, --interactive', 'Force interactive mode even when a prompt is provided. Mutually exclusive with --headless.')
    .option('--broadcast', 'Run the same prompt or --task across multiple agents (comma-separated [agent]) × --model cells. Replaces the former `agents bench` group.')
    .option('--task <id>', 'With --broadcast: house benchmark task id under cli/bench/tasks/')
    .option('--list-tasks', 'With --broadcast: list available broadcast task ids')
    .option('--results [run-id]', 'With --broadcast: show one saved matrix run, or list saved runs newest first')
    .option('--concurrency <n>', 'With --broadcast: maximum cells running at once', '3')
    .option('--resume [id]', 'Resume a conversation with its account on the origin device. Omit the id for the shared session picker; #account filters the history. Pair an id with a prompt to continue headlessly.')
    .option('--all', 'With a bare --resume: list sessions from every directory, not just this project (also lifts the 30d window)')
    .option('--teams', 'With a bare --resume: include team-spawned sessions')
    .option('--dropped', 'With a bare --resume: reopen, as tabs, every remote session whose tab died while its agent kept running (a shutdown, a closed editor, a reconnect you stopped). Asks once; --yes skips the question and is required without a terminal.')
    .option('--since <time>', 'With a bare --resume: only sessions newer than this (default 30d; e.g. 2h, 7d, 4w, or ISO date)')
    .option('-n, --limit <n>', 'With a bare --resume: maximum sessions loaded into the picker (default 200)')
    .option('--session-id <id>', 'Force a NEW conversation to use this exact session UUID (Claude only). This CREATES a session — to resume an existing one, use --resume.', parseExplicitSessionId)
    .option('--name <slug>', 'Name the run. Claude receives it as its own session name (`claude --name`); for every harness it becomes the session label shown in `sessions` and `agents ps` and resolves by it (and `agents events logs <name>` for --device runs) instead of an opaque id. A rename inside the session replaces it. Ignored on --resume. Optional.')
    .option('--notify', 'Post a desktop notification when a headless run finishes. Fired by this process on exit, so it survives whatever launched the run (the menu bar dispatching it, a terminal you closed).')
    .option(
      '--terminal [backend]',
      "Open this run in a real terminal tab instead of here. Without a value the terminal is detected from your live sessions (`agents ps` host), so it lands where you already work — Ghostty for a Ghostty user, iTerm for an iTerm user. Name one to force it: iterm | ghostty | terminal | tmux | vscodium-agent. This is how the menu bar's New Session opens.",
    )
    .option('--verbose', 'Show detailed execution logs')
    .option('--raw', 'Keep this interactive run direct when the device has opted into tmux wrapping. A no-op under the default tmux-off configuration; equivalent to AGENTS_NO_TMUX=1.')
    .option('--timeout <duration>', 'Stop the agent and the processes under it after this duration and exit 124 (e.g., 90s, 30m, 2h30m)')
    .option(
      '--fallback <agents>',
      'Comma-separated agents to try on rate-limit failure. Each entry accepts an optional @version pin (e.g., codex@0.116.0,antigravity). The primary runs first; if it exits with a rate-limit error, the next agent picks up via /continue handoff.',
    )
    .option(
      '--strategy <strategy>',
      'Version/account selection strategy: pinned | available | balanced. Defaults to run.<agent>.strategy, then balanced (spreads load across healthy accounts and skips any that are rate-limited). (Legacy `rotate` accepted as alias for `balanced`.)',
    )
    .option('--account <label>', 'Use this labeled native login or durable provider credential for the run')
    .option(
      '-y, --yes',
      'Skip the interactive budget-confirm prompt (require_confirm_over). Never skips a hard budget block.',
      false,
    )
    .option(
      '--local',
      'Run on this machine, the default for a bare run. Pins it against run-auto affinity. Same as --device <this machine>.',
    )
    .option(
      '-D, --device <name>',
      'Offload this run onto another machine over SSH — a registered device, or user@host. Pass "auto" to pick the least-loaded reachable device where the requested agent is installed and signed in, keeping the run local when no remote is better, or "interactive" for the machine pinned as interactive.host (the box a human is sitting at). Naming this machine runs locally, no SSH. See `agents devices`.',
    )
    .option('--remote-cwd <dir>', "Explicit device working directory for --device runs, used VERBATIM (overrides --cwd; usually --cwd suffices — it re-roots a local-home path onto the remote home). Pass a single-quoted '$HOME/…' or a valid remote absolute path; a local ~ expands here and won't exist there (/Users/you vs /home/you).")
    .option('--no-follow', 'With --device, dispatch detached and return immediately (track via `agents events logs`, stop with `agents ps stop <id>`).')
    .option('--any', 'With --device <cap> (a capability tag), pick any matching device instead of erroring when several match.');

  runCmd.addOption(new Option('--on <name>', 'Alias of --device.').hideHelp());
  runCmd.addOption(new Option('--computer <name>', 'Alias of --device.').hideHelp());

  runCmd.addOption(new Option('--emit-session-id', 'internal: print the resolved session id for a --device launcher to capture').hideHelp());

  runCmd.allowExcessArguments(true);

  setHelpSections(runCmd, {
    examples: `
      # Headless, read-only: investigate or summarize without writing files
      agents run claude "summarize recent git commits" --mode plan

      # Headless, can edit: have the agent make changes
      agents run claude "fix lint errors in src/" --mode edit

      # Interactive (TUI): a bare run starts on this machine
      agents run claude
      agents run claude --device auto      # ...or let the fleet place it (TUI over SSH)

      # Pick a signed-in account/version for only this run (# = account picker)
      agents run claude#

      # Pick the device this run lands on (@ = device picker); this machine
      # first, offline rows disabled, fleet state aged in the prompt
      agents run claude@

      # Ask both, account first, then device — the run dispatches with the
      # picked account to the picked device
      agents run claude#@

      # Full-auto: affinity-pick the host, then the harness with the most
      # account headroom, then a balanced account on it
      agents run auto "fix the flaky test" --mode edit
agents run auto --device yosemite-s0 "fix the flaky test"   # pin the device
      agents run auto --interactive --device auto --strategy balanced --mode auto

      # Open the session in a terminal tab — detected from where your sessions
      # already run (Ghostty / iTerm / Terminal.app); force one with a value
      agents run claude --terminal
      agents run claude --terminal ghostty

      # Pipe JSON events to a parser (--json drops the preamble)
      agents run claude "..." --json | jq

      # Bounded run — kill the agent after 30 minutes
      agents run claude "generate sales report for yesterday" --mode plan --timeout 30m

      # Inject a keychain-backed secrets bundle
      agents run claude "deploy the worker" --secrets prod --mode edit

      # Broadcast one prompt (or --task) across agents × models
      agents run --broadcast claude,codex "say hello" --model cheap,default
      agents run --broadcast --task hello-repo --model cheap
      agents run --broadcast --list-tasks
      agents run --broadcast --results --json

      # Pass arbitrary native flags to the underlying CLI via -- separator
      agents run kimi -- --plan --some-kimi-option value
      agents run claude "fix the bug" -- --custom-flag
    `,
    notes: `
      Modes (not every agent supports every mode — see the table below):
        plan  read-only investigation; no writes, no shell side-effects
        edit  may edit files; prompts for shell / risky operations
        auto  more autonomous than edit; the mechanism is per-harness --
              claude, copilot: smart classifier auto-approves safe ops and
                     STILL PROMPTS for risky ones
              codex: approval_policy=never over the edit sandbox; never
                     prompts at all, and a denied command fails instead
              grok: grok's native --permission-mode auto
        skip  bypass every permission prompt (dangerously-skip-permissions)
        Legacy 'full' is silently rewritten to 'skip'.
        Unsupported requests degrade: auto falls back to edit, plan to the
        harness's safest native mode; skip errors where a harness has none.
        Models (cheap|default|best|ultra): agents models <agent[@version]>

      Mode support per harness (* = the harness's native default):
${formatModeSupportTable().split('\n').map((line) => `        ${line}`).join('\n')}

      Headless plan support (a prompt makes the run headless):
        plan works headless on claude, codex, cursor, droid, opencode, antigravity.
        kimi and grok have no headless plan mode — a headless
        --mode plan auto-downgrades to --mode auto (with a stderr warning).
        Interactive plan (omit the prompt) works everywhere it is listed.

      Run strategy (set via --strategy or run.<agent>.strategy in agents.yaml):
        pinned     use the workspace/global pinned version; if that version is logged out on this device, pick a signed-in sibling instead of dying (an explicit @version pin is unchanged)
        available  use pinned if it can run right now; otherwise switch to another signed-in version
        balanced   distribute load across healthy accounts by remaining capacity (default)
        A version/account is skipped when it is rate-limited right now — any usage window (incl. the 5-hour session window) at 100%, matching the 'agents view' badge.
        A strategy is ignored when @version is pinned, when a profile is used, or with --fallback.
        Zero healthy accounts under balanced/available (or a logged-out pinned default with no signed-in sibling) exits nonzero naming each
        excluded account and the earliest window reset — use --strategy pinned to force a rate-limited default; a logged-out default is never forced.

      'auto' harness (agents run auto): picks the host (14d usage affinity,
      unless --device is given), the harness (installed CLIs weighted by
      best-account headroom), and the account (the strategy above). Zero
      healthy accounts on any harness exits nonzero with the earliest reset.

      Pickers: a trailing # opens the account picker (agents run claude#) to
        choose one installed account for this run — rows show identity, login
        state, plan, and available limits; unsafe accounts stay visible but
        disabled. A trailing @ opens the device picker (agents run claude@);
        #@ asks both, account first, then device. The pickers cannot combine
        with an explicit pin of the same thing (--account, --device/--on/
        --computer/--host) or with --strategy/--resume.

      Interactive placement: a bare 'agents run <harness>' runs on this
        machine. Placement is opt-in: --device auto (a fleet worker runs it,
        TUI forwarded over SSH), --device <box>, or the '<harness>@' device
        picker. When automatic placement finds no healthy device the run fails
        loud rather than silently running here.

      Fallback: --fallback codex,antigravity retries on rate-limit failure via /continue handoff. Each entry accepts @version.

      Resume: --resume <id> resolves full IDs locally first, then fleet-wide, and recovers on the source device with its cwd/mode. Resume preserves the conversation account (an API-key account only when named with --account; otherwise it continues on a subscription account) and uses the installed binary; starting a new conversation from archived context requires an explicit choice. With auto as the agent (agents run auto --resume <id>) the harness is inferred from the session; a named agent must match it. A bare --resume opens the session picker for the last 30 days of this project (up to 200 rows); --all widens it to every directory and lifts the 30d window, --teams adds team-spawned sessions, --since <time> and -n/--limit <n> set the window and row cap. These four only filter the picker: they are refused next to --resume <id> or without --resume.

      Passthrough: everything after -- is forwarded verbatim to the underlying agent CLI.
        agents run kimi -- --plan --some-native-flag value
    `,
  });

  runCmd.action(async (agentSpec: string | undefined, prompt: string | undefined, options: ExecCommandActionOptions, command: Command) => {
      bootMark('run-action:enter');
      const rawArgs: string[] = process.argv;
      const pickerConflict = resumePickerOptionConflict(options);
      if (pickerConflict) {
        console.error(chalk.red(pickerConflict));
        process.exit(1);
      }
      if (options.timeout !== undefined) {
        try {
          parseTimeout(options.timeout);
        } catch (err) {
          console.error(chalk.red((err as Error).message));
          process.exit(1);
        }
      }
      const separatorIdx = rawArgs.indexOf('--');
      const passthroughArgs = separatorIdx === -1 ? [] : rawArgs.slice(separatorIdx + 1);
      const operandsBeforeSeparator = command.args.length - passthroughArgs.length;
      if (operandsBeforeSeparator > 2) {
        console.error(chalk.red(
          `Too many arguments for 'run'. Quote the prompt ("fix the bug"), and put agent-native flags after -- (agents run codex -- --yolo).`,
        ));
        process.exit(1);
      }
      if (prompt !== undefined && operandsBeforeSeparator < 2) {
        prompt = undefined;
      }

      if (options.broadcast || options.listTasks || options.results !== undefined) {
        if (hostTargetGiven(options).length > 0) {
          console.error(chalk.red('--broadcast is local-only and cannot be combined with --device.'));
          process.exit(1);
        }
        try {
          await handleBroadcast({
            listTasks: options.listTasks === true,
            results: options.results,
            task: options.task,
            model: options.model,
            concurrency: options.concurrency,
            json: options.json,
            agentsCsv: agentSpec,
            prompt,
            requireRun: options.broadcast === true && !options.listTasks && options.results === undefined,
          });
        } catch (err) {
          console.error(chalk.red((err as Error).message));
          process.exit(1);
        }
        return;
      }

      if (!agentSpec) {
        console.error(chalk.red("Missing required argument 'agent'. Example: agents run claude \"hello\"."));
        process.exit(1);
      }

      if (options.terminal) {
        await handleTerminalHandoff(agentSpec, options, prompt);
        return;
      }

      if (options.local && hostTargetGiven(options).length > 0) {
        console.error(chalk.red('--local and --device name two different machines. Pass one.'));
        process.exit(1);
      }

      {
        const { isSelfHost } = await import('../lib/devices/self-host.js');
        const { isDeviceInteractive, resolveInteractiveDevice } = await import('../lib/devices/interactive-host.js');
        pinLocalWhenTargetIsSelf(options, (name) =>
          isSelfHost(isDeviceInteractive(name) ? resolveInteractiveDevice() ?? name : name));
      }

      if (options.notify && prompt !== undefined) {
        const { armRunFinishNotification } = await import('../lib/run-notify.js');
        armRunFinishNotification({
          agent: agentSpec,
          name: options.name,
          prompt,
          cwd: options.cwd ?? process.cwd(),
          host: options.host,
        });
      }

      const pickerMarkers = parseRunPickerMarkers(agentSpec);
      const accountPickerRequested = pickerMarkers.accountPicker;
      const devicePickerRequested = pickerMarkers.devicePicker;
      let normalizedAgentSpec = pickerMarkers.normalizedAgentSpec;
      if (!pickerMarkers.valid) {
        console.error(chalk.red(
          `Invalid run picker target: ${agentSpec}. ` +
          `${pickerMarkers.reason ?? 'unrecognized picker markers'}. ` +
          'Use agents run <agent># to pick an account, <agent>@ to pick a device, <agent>#@ for both.',
        ));
        process.exit(1);
      }
      {
        const labelParts = normalizedAgentSpec.split('#');
        if (labelParts.length > 2 || labelParts[1] === '') {
          console.error(chalk.red(`Invalid account label in '${normalizedAgentSpec}'.`));
          process.exit(1);
        }
        const specAccountLabel = labelParts[1];
        if (specAccountLabel && options.account && specAccountLabel !== options.account) {
          console.error(chalk.red(`Account '${specAccountLabel}' from the agent spec conflicts with --account '${options.account}'.`));
          process.exit(1);
        }
        if (specAccountLabel) options.account = specAccountLabel;
      }

      if (options.resume === true || options.resume === '') {
        if (options.sessionId || options.fallback) {
          console.error(chalk.red('--resume cannot be combined with --session-id or --fallback.'));
          process.exit(1);
        }
        const { sessionsResumeAction } = await import('./sessions-resume.js');
        const { toRemotePortable } = await import('../lib/project-root.js');
        const device = options.host || options.device || options.on || options.computer;
        await sessionsResumeAction({
          agent: normalizedAgentSpec.split('#')[0] === RUN_AUTO_KEYWORD ? undefined : normalizedAgentSpec.split('#')[0],
          account: options.account,
          model: options.model,
          mode: command.getOptionValueSource('mode') === 'default' ? undefined : options.mode,
          interactive: options.interactive,
          headless: options.headless,
          cwd: device ? options.remoteCwd ?? (options.cwd ? toRemotePortable(options.cwd) : undefined) : options.cwd,
          quiet: options.quiet,
          device,
          all: options.all,
          teams: options.teams,
          since: options.since,
          limit: options.limit,
          dropped: options.dropped,
          yes: options.yes,
          runArgs: rawArgs.slice(2),
        });
        return;
      }

      const runBaseAgentName = normalizedAgentSpec.split('#')[0].split('@')[0];
      const runBaseAgentId = resolveAgentName(runBaseAgentName);
      const { profileExists: runProfileExists } = await import('../lib/profiles.js');
      if (runBaseAgentId && !runProfileExists(runBaseAgentName) && isAgentHardDeprecated(runBaseAgentId)) {
        console.error(chalk.red(hardDeprecationError(runBaseAgentId)));
        process.exit(1);
      }

      if (accountPickerRequested) {
        const conflicts = runAccountPickerConflicts(options);
        if (conflicts.length > 0) {
          console.error(chalk.red(
            `Account selection with ${agentSpec} cannot be combined with ${conflicts.join(', ')}. ` +
            'Remove the conflicting selector, or pin the target explicitly (agent@version or agent#label).',
          ));
          process.exit(1);
        }
      }
      if (devicePickerRequested) {
        const conflicts = runDevicePickerConflicts(options);
        if (conflicts.length > 0) {
          console.error(chalk.red(
            `Device selection with ${agentSpec} cannot be combined with ${conflicts.join(', ')}. ` +
            'Remove one — the picker already chooses where the run lands.',
          ));
          process.exit(1);
        }
      }

      if (normalizedAgentSpec.split('#')[0].split('@')[0] === RUN_AUTO_KEYWORD && normalizedAgentSpec !== RUN_AUTO_KEYWORD) {
        console.error(chalk.red(
          `agents run auto picks the harness itself — a @version pin does not apply. ` +
          `Pin a concrete harness instead: agents run <harness>@<version>.`,
        ));
        process.exit(1);
      }
      let autoHarnessRequested = normalizedAgentSpec === RUN_AUTO_KEYWORD;
      let resolvedResumeSource: import('@phnx-labs/sessions-cli/reader').SessionMeta | undefined;
      let resolvedRecoveryTarget: import('../lib/session/recovery.js').SessionRecoveryTarget | undefined;

      if (typeof options.resume === 'string' && options.resume.trim()) {
        const selector = options.resume.trim();
        const outcome = await (await import('../lib/session/selection.js')).resolveSessionMetadataValue(selector, { agent: runBaseAgentId ?? undefined });
        if (outcome.kind === 'partial') {
          const offline = outcome.failedPeers;
          console.error(chalk.yellow(`Warning: ${offline.length} device(s) unreachable, not checked: ${offline.join(', ')}`));
          console.error(chalk.red(`No session matching "${selector}" on any reachable device (${offline.length} unreachable, not checked).`));
          console.error(chalk.gray('  If it lives on an offline box, wake it (agents devices) or run there: agents ssh <device>'));
          process.exit(1);
        }
        if (outcome.kind === 'not-found') {
          console.error(chalk.red(`No session matching "${selector}".`));
          process.exit(1);
        }
        if (outcome.kind === 'ambiguous') {
          console.error(chalk.red(`"${selector}" matches ${outcome.candidates.length} sessions. Pass the full session id.`));
          process.exit(1);
        }
        resolvedResumeSource = outcome.session;

        const [requestedAgent] = normalizedAgentSpec.split('#')[0].split('@');
        if (!autoHarnessRequested && requestedAgent !== resolvedResumeSource.agent) {
          console.error(chalk.red(
            `Session ${resolvedResumeSource.shortId} belongs to ${resolvedResumeSource.agent}, not ${requestedAgent}. ` +
            `Use: agents run auto --resume ${resolvedResumeSource.id}`,
          ));
          process.exit(1);
        }


        if (command.getOptionValueSource('mode') === 'default') {
          if (resolvedResumeSource.mode) {
            options.mode = resolvedResumeSource.mode;
            command.setOptionValueWithSource('mode', resolvedResumeSource.mode, 'implied');
          }
          else if (!options.quiet) process.stderr.write(chalk.yellow(
            `[agents] session ${resolvedResumeSource.shortId} predates stored launch modes; using the default mode\n`,
          ));
        }

        const { machineId } = await import('../lib/machine-id.js');
        const {
          sessionRecoveryDestinationMatches,
          sessionRecoveryPeer,
        } = await import('../lib/session/recovery.js');
        const sourceMachine = resolvedResumeSource.machine;
        const sourcePeer = sessionRecoveryPeer(resolvedResumeSource);
        const explicitPlacement = hostTargetGiven(options).length > 0 || options.local === true;
        if (sourcePeer && !explicitPlacement) {
          options.host = sourcePeer;
        } else if (sourcePeer && explicitPlacement && !hostTargetGiven(options).some((host) =>
          sessionRecoveryDestinationMatches(resolvedResumeSource!, host))) {
          console.error(chalk.red(
            `Session ${resolvedResumeSource.shortId} must recover on ${sourcePeer}, where its conversation state is stored; ` +
            `the requested device was ${hostTargetGiven(options).join(', ') || 'this machine'}.`,
          ));
          process.exit(1);
        }

        const sourceAgent = resolvedResumeSource.agent as AgentId;
        if (!sourcePeer) {
          try {
            const { resolveSessionRecovery } = await import('../lib/session/recovery.js');
            resolvedRecoveryTarget = await resolveSessionRecovery(resolvedResumeSource, undefined, { account: options.account, model: options.model ?? resolvedResumeSource.model });
          } catch (err) {
            console.error(chalk.red((err as Error).message));
            process.exit(1);
          }
          normalizedAgentSpec = `${resolvedRecoveryTarget.agent}@${resolvedRecoveryTarget.version}`;
          autoHarnessRequested = false;
          if (!options.quiet) process.stderr.write(chalk.gray(
            `[agents] session recovery → ${resolvedRecoveryTarget.mode} ${resolvedRecoveryTarget.agent} on ${sourceMachine ?? machineId()} · ${resolvedRecoveryTarget.reason}\n`,
          ));
        } else if (autoHarnessRequested) {
          normalizedAgentSpec = sourceAgent;
          autoHarnessRequested = false;
        }
      }
      if (autoHarnessRequested) {
        if (RUN_AUTO_KEYWORD in AGENTS) {
          console.error(chalk.red(
            `'${RUN_AUTO_KEYWORD}' is now a registered harness and collides with the reserved 'run auto' keyword. ` +
            `Run the harness by name instead.`,
          ));
          process.exit(1);
        }
        if (accountPickerRequested) {
          console.error(chalk.red(
            `agents run auto picks the harness and account itself — the trailing-# account picker needs a concrete harness (agents run <harness>#).`,
          ));
          process.exit(1);
        }
        if (devicePickerRequested) {
          console.error(chalk.red(
            `agents run auto picks the harness and its placement itself — the trailing-@ device picker needs a concrete harness (agents run <harness>@).`,
          ));
          process.exit(1);
        }
        if (!resolvedResumeSource && runAutoDefaultsToAffinity(options)) options.device = 'auto';
      }

      let upFrontAccountPick: import('../lib/accounting/rotate.js').RotateCandidate | null = null;
      if (accountPickerRequested && devicePickerRequested) {
        const baseName = normalizedAgentSpec.split('#')[0].split('@')[0];
        const baseAgentId = resolveAgentName(baseName);
        const { profileExists: baseProfileExists } = await import('../lib/profiles.js');
        if (!baseAgentId || baseProfileExists(baseName)) {
          console.error(chalk.red(
            baseProfileExists(baseName)
              ? `Account selection is not available for custom harness '${baseName}'. Run its concrete host agent with # instead.`
              : `Account selection is not available for '${baseName}'. Run a concrete agent with # instead.`,
          ));
          process.exit(1);
        }
        const { supportsAccountInspection: baseSupportsInspection, agentLabel: baseAgentLabel, ACCOUNT_INSPECTION_AGENT_IDS: inspectionAgentIds } = await import('../lib/agents.js');
        if (!baseSupportsInspection(baseAgentId)) {
          console.error(chalk.red(
            `${baseAgentLabel(baseAgentId)} does not expose local account state, so agents-cli cannot safely select an account.`,
          ));
          console.error(chalk.gray(
            `Supported account pickers: ${inspectionAgentIds.join(', ')}`,
          ));
          process.exit(1);
        }
        const { pickRunAccountCandidate } = await import('./run-account-picker.js');
        const selected = await pickRunAccountCandidate(baseAgentId);
        if (!selected) return;
        if (selected.nativeAccount) options.account = selected.nativeAccount;
        upFrontAccountPick = selected;
        if (!options.quiet) {
          const identity = selected.accountLabel || 'signed-in account';
          process.stderr.write(chalk.gray(
            `[agents] selected ${identity} · ${baseAgentId}@${selected.version} for this run\n`,
          ));
        }
      }
      if (devicePickerRequested) {
        const impliedHost = hostTargetGiven(options);
        if (impliedHost.length > 0) {
          console.error(chalk.red(
            `Device selection with ${agentSpec} cannot be combined with the placement --resume already chose (${impliedHost.join(', ')}). ` +
            'Remove one — both pick where the run lands.',
          ));
          process.exit(1);
        }
        const { pickRunDevice } = await import('./run-device-picker.js');
        const baseName = normalizedAgentSpec.split('#')[0].split('@')[0];
        const pickedDevice = await pickRunDevice({
          agent: (resolveAgentName(baseName) ?? baseName) as AgentId,
          accountLabel: options.account,
        });
        if (pickedDevice === null) return;
        const { isSelfHost } = await import('../lib/devices/self-host.js');
        if (!isSelfHost(pickedDevice)) options.device = pickedDevice;
      }

      {
        const { applyDeviceAutoToOptions } = await import('../lib/smart-launch.js');
        const result: DeviceAutoApplyResult = await applyDeviceAutoToOptions(options, {
          accountPickerRequested,
          onPlacing: () => writeRunStage('Placing on the fleet…', options),
          agent: normalizedAgentSpec.split('#')[0].split('@')[0] === RUN_AUTO_KEYWORD
            ? undefined
            : (resolveAgentName(normalizedAgentSpec.split('#')[0].split('@')[0]) ?? undefined),
        });
        if (!options.quiet && !options.json && result.banner) {
          const { hostLabel, deviceHint, acctNote } = result.banner;
          process.stderr.write(
            chalk.gray(
              `[agents] device=auto → ${hostLabel}` +
                (deviceHint ? ` (load ${deviceHint})` : '') +
                ` · ${acctNote}\n`,
            ),
          );
        }
      }

      const hostGiven = hostTargetGiven(options);

      options.cwd = await resolveRunCwd(options, { forRemote: hostGiven.length > 0 });

      if (hostGiven.length > 0) {
        if (new Set(hostGiven).size > 1) {
          console.error(chalk.red('Conflicting --device values values — pass just one.'));
          process.exit(1);
        }
        const hostName = hostGiven[0];
        const { resolveHostRunTarget, resolveHostSessionId, dispatchPromptToHost, HostResolutionError } = await import('../lib/hosts/run-target.js');
        const { runInteractiveOnHost } = await import('../lib/hosts/dispatch.js');
        const { registerInteractiveHostSession, recordRelayedLaunch } = await import('../lib/hosts/session-index.js');
        const { RUN_OPTION_REJECT_MESSAGES } = await import('../lib/hosts/remote-cmd.js');
        const { normalizeRunStrategy, RUN_STRATEGIES } = await import('../lib/accounting/rotate.js');

        const hostRejects: string[] = [];
        if (options.secrets.length > 0) hostRejects.push(RUN_OPTION_REJECT_MESSAGES.secrets);
        if (options.secretsKeys) hostRejects.push(RUN_OPTION_REJECT_MESSAGES.secretsKeys);
        if (options.allowExpired) hostRejects.push(RUN_OPTION_REJECT_MESSAGES.allowExpired);
        if (hostRejects.length > 0) {
          for (const msg of hostRejects) console.error(chalk.red(msg));
          process.exit(1);
        }
        let host;
        try {
          host = await resolveHostRunTarget(hostName, { any: options.any });
        } catch (e) {
          if (e instanceof HostResolutionError) {
            console.error(chalk.red(e.message));
            process.exit(1);
          }
          throw e;
        }
        try {
          const [runAgent, rawRunVersion] = normalizedAgentSpec.split('#')[0].split('@');
          const runVersion = rawRunVersion || undefined;

          const explicitStrategy = options.strategy ? normalizeRunStrategy(options.strategy) : null;
          if (options.strategy && !explicitStrategy) {
            console.error(chalk.red(`Invalid strategy: ${options.strategy}. Use ${RUN_STRATEGIES.join(', ')}.`));
            process.exit(1);
          }
          const runStrategy = explicitStrategy ?? undefined;

          const { toRemotePortable } = await import('../lib/project-root.js');
          const { deriveMirroredCwd } = await import('../lib/hosts/dispatch.js');
          const explicitHostCwd = options.remoteCwd ?? (options.cwd ? toRemotePortable(options.cwd) : undefined);
          const hostCwd = explicitHostCwd ?? deriveMirroredCwd(process.cwd());
          const mirrorHostCwd = explicitHostCwd === undefined;
          const hostAddDirs = options.addDir.length > 0 ? options.addDir.map(toRemotePortable) : undefined;
          const resumeId = typeof options.resume === 'string' ? options.resume : undefined;

          if (options.interactive && options.headless) {
            console.error(chalk.red('--interactive and --headless are mutually exclusive. Pass one, or neither (mode is inferred from prompt presence).'));
            process.exit(1);
          }
          const interactiveHost = options.interactive === true || (prompt === undefined && options.headless !== true);

          if (accountPickerRequested && !upFrontAccountPick && !interactiveHost) {
            console.error(chalk.red(
              `Account selection with ${agentSpec} requires an interactive host run. ` +
              `Use agents run ${runAgent}# --device ${host.name} --interactive.`,
            ));
            process.exit(1);
          }

          if (interactiveHost) {
            if (options.follow === false) {
              console.error(chalk.red('--no-follow is not compatible with interactive host runs. Interactive runs are attached by definition.'));
              process.exit(1);
            }
            const hostSessionId = resolveHostSessionId(runAgent, resumeId, options.sessionId);
            const correlationLaunchId =
              hostInteractiveNeedsCorrelationId(runAgent, hostSessionId, resumeId) ? randomUUID() : undefined;
            const hostEnv = correlationLaunchId
              ? [...options.env, `AGENT_LAUNCH_ID=${correlationLaunchId}`]
              : options.env;
            if (hostSessionId && runAgent !== RUN_AUTO_KEYWORD) {
              registerInteractiveHostSession({
                cwd: process.cwd(),
                host: host.name,
                agent: runAgent,
                sessionId: hostSessionId,
                name: options.name,
              });
            }
            recordRelayedLaunch({ host: host.name, agent: runAgent, cwd: process.cwd(), sessionId: hostSessionId ?? resolvedResumeSource?.id ?? resumeId, launchId: correlationLaunchId });
            const isRaw = options.raw === true;
            const { recordRemoteAttach, endRemoteAttach, forgetRemoteAttach, markRemoteAttachReconnecting } = await import('../lib/hosts/session-index.js');
            let attachedId = hostSessionId ?? resolvedResumeSource?.id ?? resumeId;
            if (attachedId && !isRaw) recordRemoteAttach({ sessionId: attachedId, host: host.name, agent: runAgent, cwd: process.cwd() });
            const { modeForRemoteDispatch } = await import('../lib/codex-policy.js');
            const forwardedMode = modeForRemoteDispatch(options.mode, command.getOptionValueSource('mode'));
            if (process.env.AGENTS_DISPATCH_DEBUG || options.verbose) {
              process.stderr.write(chalk.gray(
                `[hosts] dispatch interactive ${runAgent}${runVersion ? `@${runVersion}` : ''} -> ${host.name}\n`,
              ));
            }
            {
              const { connectionStartedNotice, startConnectionTarget } = await import('../lib/hosts/reconnect.js');
              const startTarget = startConnectionTarget({
                agent: runAgent,
                hostSessionId,
                resumeId,
              });
              if (startTarget) {
                const started = connectionStartedNotice(startTarget, host.name);
                if (started) process.stderr.write(chalk.gray(started));
              }
            }
            writeRunStage(`Starting on ${host.name}…`, options);
            const exitCode = await runInteractiveOnHost(host, {
              agent: runAgent,
              version: resumeId ? undefined : runVersion,
              accountPicker: accountPickerRequested && !upFrontAccountPick,
              strategy: resumeId ? undefined : runStrategy,
              account: options.account,
              fallback: options.fallback,
              prompt,
              mode: forwardedMode,
              model: options.model,
              effort: options.effort,
              env: hostEnv,
              addDir: hostAddDirs,
              json: options.json,
              verbose: options.verbose,
              timeout: options.timeout,
              yes: options.yes,
              remoteCwd: hostCwd,
              mirrorCwd: mirrorHostCwd,
              sessionId: hostSessionId,
              name: options.name,
              resume: resumeId,
              passthroughArgs,
              raw: isRaw,
              forceInteractive: options.interactive,
            }).catch((err: unknown) => {
              if (attachedId) forgetRemoteAttach(attachedId, process.pid);
              throw err;
            });
            let resolvedRemoteId: string | undefined;
            if (correlationLaunchId) {
              const { resolveRemoteSessionId } = await import('../lib/hosts/remote-session-id.js');
              const { sshTargetFor } = await import('../lib/hosts/types.js');
              try {
                resolvedRemoteId = resolveRemoteSessionId(sshTargetFor(host), correlationLaunchId);
              } catch {
              }
              if (resolvedRemoteId) {
                registerInteractiveHostSession({
                  cwd: process.cwd(),
                  host: host.name,
                  agent: runAgent,
                  sessionId: resolvedRemoteId,
                  name: options.name,
                });
                if (!attachedId && !isRaw) {
                  attachedId = resolvedRemoteId;
                  recordRemoteAttach({ sessionId: attachedId, host: host.name, agent: runAgent, cwd: process.cwd() });
                }
              }
            }
            const { pickReconnectTarget, reconnectInteractiveSession, reattachRemoteSession, afterInteractiveRemoteExit, SSH_CONN_FAILURE } = await import('../lib/hosts/reconnect.js');
            const reconnectTarget = pickReconnectTarget({
              agent: runAgent,
              sessionId: hostSessionId,
              resolvedId: resolvedRemoteId,
              resumeId,
              launchId: correlationLaunchId,
            });
            const next = afterInteractiveRemoteExit({
              target: reconnectTarget,
              host: host.name,
              exitCode,
              willReconnect: exitCode === SSH_CONN_FAILURE && !isRaw,
            });
            const finalCode = next.reconnect && reconnectTarget
              ? await reconnectInteractiveSession({
                hostName: host.name,
                target: reconnectTarget,
                initialExit: exitCode,
                reattach: (onConnected) => reattachRemoteSession(host, reconnectTarget, runAgent, onConnected),
                onReconnecting: (sinceMs) => { if (attachedId) markRemoteAttachReconnecting(attachedId, sinceMs); },
              })
              : exitCode;
            if (!next.reconnect && next.notice) process.stderr.write(next.notice);
            if (attachedId) endRemoteAttach(attachedId, finalCode);
            process.exit(finalCode);
          }

          if (prompt === undefined) {
            console.error(chalk.red('A prompt is required for headless host runs: agents run <agent> "<task>" --device <name>'));
            process.exit(1);
          }
          const { modeForRemoteDispatch } = await import('../lib/codex-policy.js');
          const forwardedMode = modeForRemoteDispatch(options.mode, command.getOptionValueSource('mode'));
          if (process.env.AGENTS_DISPATCH_DEBUG || options.verbose) {
            process.stderr.write(chalk.gray(
              `[hosts] dispatch headless ${runAgent}${runVersion ? `@${runVersion}` : ''} -> ${host.name}\n`,
            ));
          }
          writeRunStage(`Starting on ${host.name}…`, options);
          const { task, exitCode } = await dispatchPromptToHost(host, {
            agent: runAgent,
            version: resumeId ? undefined : runVersion,
            strategy: resumeId ? undefined : runStrategy,
            account: options.account,
            fallback: options.fallback,
            prompt,
            mode: forwardedMode,
            model: options.model,
            effort: options.effort,
            env: options.env,
            addDir: hostAddDirs,
            timeout: options.timeout,
            json: options.json,
            verbose: options.verbose,
            yes: options.yes,
            autoSecrets: options.autoSecrets,
            remoteCwd: hostCwd,
            mirrorCwd: mirrorHostCwd,
            name: options.name,
            resume: resumeId,
            sessionId: options.sessionId,
            follow: options.follow !== false,
            passthroughArgs,
          });
          if (options.follow === false) {
            const handle = task.name ?? task.id;
            console.log(
              chalk.green(`Dispatched to ${host.name}${task.name ? ` as "${task.name}"` : ''}.`) + '\n' +
              chalk.gray(`  Status:  agents ps --device ${host.name}`) + chalk.gray('   (live roster there — use this)') + '\n' +
              chalk.gray(`  Raw log: agents events logs ${handle} -f`) + chalk.gray('   (heavy, only if needed)'),
            );
            process.exit(0);
          }
          if (exitCode === -1) process.exit(0);
          process.exit(exitCode ?? 1);
        } catch (err) {
          console.error(chalk.red((err as Error).message));
          process.exit(1);
        }
      }

      const [
        { buildExecCommand, buildReplayPrompt, parseExecEnv, execAgent, runWithFallback, normalizeMode, resolveMode, implicitModeFor, headlessPlanStallCommand, nativeResume, resolveInteractive, inferredInteractiveWithoutTty },
        { ALL_AGENT_IDS, ACCOUNT_INSPECTION_AGENT_IDS, agentLabel, supportsAccountInspection },
        { profileExists, readProfile, resolveProfileForRun },
        { readAndResolveBundleEnv, describeBundle, remoteResolveEnv },
        { assertRemoteBundleFlagsUnsupported, splitBundleRef, resolveSecretsContextForRun },
        { resolveHostSshTarget },
        { getConfiguredRunStrategy, normalizeRunStrategy, resolveRunVersion, rotationFailoverChain, DEFAULT_ROTATION_FAILOVER_LIMIT, shouldArmRotationFailover, preflightFallbackHandoff, preflightHandoffEligible, RUN_STRATEGIES, collectHarnessCandidates, pickHarnessWeighted, classifyHarnessCandidates, formatHarnessPickBanner, formatNoHealthyHarnessError, formatNoHealthyAccountError, formatNoVerifiedUsageError, signInRecoverableCandidates },
        { getGlobalDefault, getVersionHomePath, resolveVersion, resolveVersionAlias, ensureAgentRunnable },
        { resolveRunDefaults },
        { capableAgents },
        { shareRuntimeEnv },
      ] = await Promise.all([
        import('../lib/exec.js'),
        import('../lib/agents.js'),
        import('../lib/profiles.js'),
        import('../lib/secrets-client.js'),
        import('../lib/secrets-policy.js'),
        import('../lib/hosts/credential-transport.js'),
        import('../lib/accounting/rotate.js'),
        import('../lib/installations/versions.js'),
        import('../lib/run-defaults.js'),
        import('../lib/capabilities.js'),
        import('../lib/share-runtime.js'),
      ]);
      bootMark('run-deps:imported');
      const isValidAgent = (agent: string): agent is AgentId => ALL_AGENT_IDS.includes(agent as AgentId);

      const labelParts = normalizedAgentSpec.split('#');
      if (labelParts.length > 2 || labelParts[1] === '') {
        console.error(chalk.red(`Invalid account label in '${normalizedAgentSpec}'.`));
        process.exit(1);
      }
      const [rawAgent, rawVersion] = labelParts[0].split('@');
      const specAccountLabel = labelParts[1];
      if (resolveAgentName(rawAgent)) {
        const parsed = parseAgentVersionSpec(normalizedAgentSpec);
        if ('error' in parsed) {
          console.error(chalk.red(parsed.error));
          process.exit(1);
        }
      }
      if (specAccountLabel && options.account && specAccountLabel !== options.account) {
        console.error(chalk.red(`Account '${specAccountLabel}' from the agent spec conflicts with --account '${options.account}'.`));
        process.exit(1);
      }
      if (specAccountLabel) options.account = specAccountLabel;
      let agent: AgentId;
      let version: string | undefined = rawVersion || undefined;
      let profileEnv: Record<string, string> | undefined;
      let accountEnv: Record<string, string> | undefined;
      let accountConfigVersion: string | undefined;
      let execHome: string | undefined;
      let profileProvider: string | undefined;
      let fromProfile = false;
      let profileName: string | undefined;
      let profileFallbackModel: { envKey: string; model: string } | undefined;
      const cwd = options.cwd ?? process.cwd();

      if (accountPickerRequested && profileExists(rawAgent)) {
        console.error(chalk.red(
          `Account selection is not available for custom harness '${rawAgent}'. Run its concrete host agent with # instead.`,
        ));
        process.exit(1);
      }

      if (autoHarnessRequested) {
        const byHarness = await collectHarnessCandidates();
        const interactive = prompt === undefined && options.headless !== true;
        const replCapable = interactive ? new Set(capableAgents('interactiveRepl')) : null;
        const candidateHarness = replCapable
          ? new Map([...byHarness].filter(([id]) => replCapable.has(id)))
          : byHarness;
        const harnessPick = pickHarnessWeighted(candidateHarness);
        if (!harnessPick) {
          if (replCapable && byHarness.size > 0 && candidateHarness.size === 0) {
            const installed = [...byHarness.keys()].join(', ');
            console.error(chalk.red(
              `No installed harness supports a prompt-less interactive REPL (installed: ${installed}). Pass a prompt (-p) or install claude, codex, or another REPL-capable harness.`,
            ));
          } else {
            console.error(chalk.red(formatNoHealthyHarnessError(classifyHarnessCandidates(candidateHarness))));
          }
          process.exit(1);
        }
        agent = harnessPick.picked.agent;
        if (!options.quiet) {
          process.stderr.write(chalk.gray(formatHarnessPickBanner(harnessPick) + '\n'));
        }
        if (options.sessionId && agent !== 'claude' && !options.quiet) {
          process.stderr.write(chalk.yellow(`[agents] --session-id ignored: auto picked ${agent} (only claude accepts a forced session id)\n`));
        }
      } else if (profileExists(rawAgent)) {
        try {
          const resolved = resolveProfileForRun(rawAgent, options.model);
          agent = resolved.agent;
          if (!version) version = resolved.version;
          profileEnv = resolved.env;
          profileProvider = readProfile(rawAgent).provider;
          profileFallbackModel = resolved.fallbackModel;
          fromProfile = true;
          profileName = resolved.profileName;
          process.stderr.write(chalk.gray(`Resolved custom harness '${resolved.profileName}' -> ${agent}${version ? `@${version}` : ''}\n`));
          if (resolved.tierNote) {
            process.stderr.write(chalk.gray(`[agents] ${resolved.tierNote}\n`));
          }
          if (resolved.resolvedModel !== undefined) {
            options.model = resolved.resolvedModel;
          }
        } catch (err) {
          console.error(chalk.red((err as Error).message));
          process.exit(1);
        }
      } else if (isValidAgent(rawAgent)) {
        agent = rawAgent;
      } else {
        const { fuzzyMatch, FUZZY_PRESETS } = await import('../lib/fuzzy.js');
        const suggested = fuzzyMatch(rawAgent, ALL_AGENT_IDS, FUZZY_PRESETS.agents);
        if (suggested && isValidAgent(suggested)) {
          process.stderr.write(chalk.gray(`Resolved '${rawAgent}' -> '${suggested}' (single-edit match)\n`));
          agent = suggested;
        } else {
          console.error(chalk.red(`Unknown agent: ${rawAgent}`));
          console.error(chalk.gray(`Available agents: ${ALL_AGENT_IDS.join(', ')}`));
          console.error(chalk.gray(`Or add a custom harness: agents harness add <name>`));
          process.exit(1);
        }
      }

      if (accountPickerRequested && !upFrontAccountPick) {
        if (!supportsAccountInspection(agent)) {
          console.error(chalk.red(
            `${agentLabel(agent)} does not expose local account state, so agents-cli cannot safely select an account.`,
          ));
          console.error(chalk.gray(
            `Supported account pickers: ${ACCOUNT_INSPECTION_AGENT_IDS.join(', ')}`,
          ));
          process.exit(1);
        }
        try {
          const { pickRunAccountCandidate } = await import('./run-account-picker.js');
          const selected = await pickRunAccountCandidate(agent);
          if (!selected) return;
          version = selected.version;
          if (selected.nativeAccount) options.account = selected.nativeAccount;
          if (selected.slotDir) execHome = selected.slotDir;
          if (!options.quiet) {
            const identity = selected.accountLabel || 'signed-in account';
            process.stderr.write(chalk.gray(
              `[agents] selected ${identity} · ${agent}@${selected.version} for this run\n`,
            ));
          }
        } catch (err) {
          console.error(chalk.red((err as Error).message));
          process.exit(1);
        }
      }
      if (upFrontAccountPick) {
        version = upFrontAccountPick.version;
        if (upFrontAccountPick.slotDir) execHome = upFrontAccountPick.slotDir;
      }

      version = resolveVersionAlias(agent, version);

      const { resolveSpawnAccount } = await import('../lib/account-registry.js');
      let spawnAccount: import('../lib/account-registry.js').SpawnAccount | null = null;
      let launchAccount: import('../lib/accounting/account-launch.js').ResolvedLocalAccountLaunch | undefined;
      if (resolvedRecoveryTarget) {
        const { resolveLocalAccountLaunch } = await import('../lib/accounting/account-launch.js');
        launchAccount = await resolveLocalAccountLaunch({
          agent,
          executableVersion: resolvedRecoveryTarget.version,
          candidate: resolvedRecoveryTarget.candidate,
          useDefault: false,
        });
        execHome = resolvedRecoveryTarget.mode === 'native' ? (resolvedRecoveryTarget.execHome ?? launchAccount.execHome) : launchAccount.execHome;
        accountConfigVersion = resolvedRecoveryTarget.mode === 'native' ? (resolvedRecoveryTarget.configVersion ?? launchAccount.configVersion) : launchAccount.configVersion;
        accountEnv = { ...accountEnv, ...launchAccount.env };
      } else {
        const bindingTarget = fromProfile ? rawAgent : (version ? `${agent}@${version}` : `${agent}@${getGlobalDefault(agent) ?? ''}`);
        try {
          spawnAccount = resolveSpawnAccount(options.account, agent, version, readMeta(), { useDefault: !fromProfile, provider: profileProvider, target: bindingTarget });
        } catch (err) { console.error(chalk.red((err as Error).message)); process.exit(1); }
        if (spawnAccount) {
          if (spawnAccount.kind === 'native') {
            const remoteTarget = options.host || options.device;
            if (!remoteTarget) {
              const {
                adoptedConfigPointsAtHome,
                adoptedSymlinkMismatchError,
                durableSlotEnv,
                isSymlinkAdoptedHarness,
                resolveNativeSpawnHome,
              } = await import('../lib/exec-account-home.js');
              const { readMeta } = await import('../lib/state.js');
              const meta = readMeta();
              try {
                const resolved = await resolveNativeSpawnHome(agent, spawnAccount, meta);
                if (isSymlinkAdoptedHarness(agent) && !adoptedConfigPointsAtHome(agent, resolved.execHome)) {
                  console.error(chalk.red(adoptedSymlinkMismatchError(agent, spawnAccount.name, resolved.execHome)));
                  process.exit(1);
                }
                execHome = resolved.execHome;
                const durable = durableSlotEnv(agent, spawnAccount, resolved, meta);
                if (Object.keys(durable).length > 0) accountEnv = { ...accountEnv, ...durable };
                if (resolved.source === 'legacy-home') {
                  accountConfigVersion = resolved.label;
                  if (!version && !fromProfile && resolved.label) version = resolved.label;
                }
              } catch (err) {
                console.error(chalk.red((err as Error).message));
                process.exit(1);
              }
              if (!version && !fromProfile) {
                const { ensureHarnessInstallation } = await import('../lib/installations/store.js');
                const { installation } = await ensureHarnessInstallation(agent);
                version = installation.label;
              }
              if (!options.quiet && !options.json) process.stderr.write(chalk.gray(`[agents] account '${spawnAccount.name}' · ${agent}\n`));
            }
          } else {
            accountEnv = spawnAccount.env;
          }
        }

      }
      const configuredAccount = launchAccount?.account?.name ?? spawnAccount?.name;

      let resumeNative = false;
      let resumeSessionId: string | undefined;
      let forceInteractive = false;
      if (options.resume !== undefined) {
        if (options.sessionId) {
          console.error(chalk.red('--resume and --session-id are mutually exclusive. --session-id CREATES a session with a fixed id; --resume continues an existing one.'));
          process.exit(1);
        }
        if (options.fallback) {
          console.error(chalk.red('--resume cannot be combined with --fallback (they are separate continuation mechanisms).'));
          process.exit(1);
        }

        const session = resolvedResumeSource;
        if (!session || !resolvedRecoveryTarget) {
          throw new Error('Session recovery did not resolve a conversation on this device.');
        }
        if (!options.cwd) options.cwd = resolvedRecoveryTarget.mode === 'native'
          ? resolvedRecoveryTarget.cwd ?? session.cwd
          : session.cwd;
        forceInteractive = resolveInteractive({ interactive: options.interactive, headless: options.headless, prompt });
        if (resolvedRecoveryTarget.agent !== agent) {
          console.error(chalk.red(
            `Session ${session.shortId} belongs to ${resolvedRecoveryTarget.agent}, not ${agent}. ` +
            `Use: agents run auto --resume ${session.id}`,
          ));
          process.exit(1);
        }
        version = resolvedRecoveryTarget.version;
        if (resolvedRecoveryTarget.mode === 'native') {
          resumeNative = true;
          resumeSessionId = session.id;
          if (!options.cwd && resolvedRecoveryTarget.cwd) options.cwd = resolvedRecoveryTarget.cwd;
          if (!options.quiet) process.stderr.write(chalk.gray(
            `Resuming ${agent} ${session.shortId} (native) in ${options.cwd ?? cwd}\n`,
          ));
        } else {
          if (!isInteractiveTerminal() || options.headless) {
            console.error(chalk.red(`Native resume is unavailable: ${resolvedRecoveryTarget.reason}. To start a new conversation with this context, explicitly run: agents run ${agent} "/continue ${session.id}"`));
            process.exit(1);
          }
          const { confirm } = await import('@inquirer/prompts');
          const replay = await confirm({ message: `${resolvedRecoveryTarget.reason}. Start a new conversation using this transcript?`, default: false }).catch(() => false);
          if (!replay) return;
          if (!prompt?.trim()) forceInteractive = true;
          prompt = buildReplayPrompt(session.id, prompt);
          if (!options.quiet) process.stderr.write(chalk.gray(`Resuming ${agent} ${session.shortId} (/continue replay)\n`));
        }
      }

      const configuredStrategy = getConfiguredRunStrategy(agent, cwd);
      const explicitStrategy = options.strategy ? normalizeRunStrategy(options.strategy) : null;
      let rotationResult: import('../lib/accounting/rotate.js').RotateResult | null = null;
      let handoffRunDefaults: ResolvedRunDefaults | undefined;
      let launchSignedIn: boolean | null | undefined;
      let launchEmail: string | null | undefined;
      let signInLaunch = false;
      if (options.strategy && !explicitStrategy) {
        console.error(chalk.red(`Invalid strategy: ${options.strategy}. Use ${RUN_STRATEGIES.join(', ')}.`));
        process.exit(1);
      }
      const strategy = explicitStrategy ?? configuredStrategy;

      const applyPickedCandidate = async (candidate: import('../lib/accounting/rotate.js').RotateCandidate): Promise<void> => {
        if (!candidate.nativeAccount || options.host || options.device) return;
        const { resolveLocalAccountLaunch } = await import('../lib/accounting/account-launch.js');
        try {
          launchAccount = await resolveLocalAccountLaunch({
            agent,
            executableVersion: version ?? candidate.version,
            candidate,
            useDefault: false,
          });
        } catch (err) {
          console.error(chalk.red((err as Error).message));
          process.exit(1);
        }
        if (launchAccount.execHome) execHome = launchAccount.execHome;
        if (launchAccount.configVersion) accountConfigVersion = launchAccount.configVersion;
        if (Object.keys(launchAccount.env).length > 0) accountEnv = { ...accountEnv, ...launchAccount.env };
      };
      preflight: for (;;) {
      if (!accountPickerRequested && !configuredAccount && (!version || strategy !== 'pinned' || explicitStrategy)) {
        if (version) {
          process.stderr.write(chalk.yellow(`[agents] strategy ${strategy} ignored: version ${version} is pinned\n`));
        } else if (fromProfile) {
          process.stderr.write(chalk.yellow(`[agents] strategy ${strategy} ignored: custom harness pins its own version/auth\n`));
        } else {
          try {
            const { collectRunCandidatesForRun } = await import('../lib/accounting/account-pool-collect.js');
            writeRunStage('Picking an account…', options);
            bootMark('resolve-version:start');
            const routingModel = options.model ?? resolvedResumeSource?.model
              ?? (options.fallback ? undefined : resolveRunDefaults(agent, resolveVersion(agent, cwd), cwd).model);
            const resolved = await resolveRunVersion(agent, strategy, cwd, collectRunCandidatesForRun, routingModel);
            bootMark('resolve-version:done');
            if (resolved.exhausted) {
              const recoverable = signInRecoverableCandidates(resolved.exhausted);
              const { signInLaunchDecision } = await import('./run-account-picker.js');
              const decision = signInLaunchDecision({
                recoverable: recoverable.length,
                tty: isInteractiveTerminal(),
                json: options.json === true,
              });
              if (decision === 'launch') {
                const { pickSignInLaunchVersion } = await import('./run-account-picker.js');
                const signInVersion = await pickSignInLaunchVersion(agent, recoverable, !!options.quiet);
                if (!signInVersion) return;
                version = signInVersion;
                signInLaunch = true;
              } else {
                const handoff = preflightHandoffEligible({
                  hasPrompt: prompt !== undefined,
                  interactive: options.interactive === true,
                  resume: !!options.resume,
                })
                  ? preflightFallbackHandoff(options.fallback, agent, resolved.exhausted)
                  : null;
                if (handoff) {
                  process.stderr.write(chalk.yellow(
                    `[agents] every ${agent} account is exhausted — handing off to ${handoff.agent}${handoff.version ? `@${handoff.version}` : ''}\n`,
                  ));
                  handoffRunDefaults ??= fromProfile ? undefined : resolveRunDefaults(agent, version ?? resolveVersion(agent, cwd), cwd);
                  agent = handoff.agent;
                  version = resolveVersionAlias(agent, handoff.version);
                  options.fallback = handoff.remainingSpec;
                  rotationResult = null;
                  continue preflight;
                }
                console.error(chalk.red(formatNoHealthyAccountError(agent, strategy, resolved.exhausted)));
                if (recoverable.length > 0) {
                  const { loginHint } = await import('../lib/signin-badge.js');
                  console.error(chalk.gray(
                    `To sign in: ${loginHint(agent)} — or run \`agents run ${agent}\` from a terminal.`,
                  ));
                }
                process.exit(1);
              }
            } else if (resolved.noVerifiedUsage) {
              const { noVerifiedUsageDecision, pickRunAccountCandidate } = await import('./run-account-picker.js');
              const decision = noVerifiedUsageDecision({
                tty: isInteractiveTerminal(),
                json: options.json === true,
                headless: options.headless === true,
              });
              if (decision === 'picker') {
                const selected = await pickRunAccountCandidate(agent);
                if (!selected) return;
                version = selected.version;
                launchSignedIn = selected.signedIn;
                launchEmail = selected.email;
                rotationResult = resolved.rotation;
                await applyPickedCandidate(selected);
                if (!options.quiet) {
                  const identity = selected.accountLabel || 'signed-in account';
                  process.stderr.write(chalk.gray(
                    `[agents] no fresh usage for any ${agent} account — you picked ${identity} · ${agent}@${selected.version}\n`,
                  ));
                }
              } else {
                console.error(chalk.red(
                  formatNoVerifiedUsageError(agent, strategy, resolved.rotation?.healthy ?? []),
                ));
                process.exit(1);
              }
            } else if (resolved.version) {
              version = resolved.version;
              rotationResult = resolved.rotation;
              if (resolved.rotation) {
                launchSignedIn = resolved.rotation.picked.signedIn;
                launchEmail = resolved.rotation.picked.email;
                await applyPickedCandidate(resolved.rotation.picked);
              }
              const pickedProviderAccount = resolved.rotation?.picked.providerAccount;
              if (pickedProviderAccount) {
                try {
                  const picked = resolveSpawnAccount(pickedProviderAccount, agent, resolved.version, readMeta(), { useDefault: false });
                  if (picked?.kind === 'provider') {
                    accountEnv = picked.env;
                    spawnAccount = picked;
                  }
                } catch (err) {
                  console.error(chalk.red((err as Error).message));
                  process.exit(1);
                }
              }
              if (resolved.rotation && !options.quiet && !options.json) {
                const banner = formatRotationBanner(resolved.rotation, strategy);
                process.stderr.write(chalk.gray(banner + '\n'));
              }
            } else if (!options.quiet) {
              process.stderr.write(chalk.yellow(`[agents] strategy ${strategy} found no usable ${agent} version; falling back to defaults\n`));
            }
          } catch (err) {
            if (!options.quiet) {
              process.stderr.write(chalk.yellow(`[agents] strategy ${strategy} skipped: ${(err as Error).message}\n`));
            }
          }
        }
      }
      break;
      }

      {
        const launchTarget = version ?? resolveVersion(agent, cwd) ?? undefined;
        if (launchTarget) {
          writeRunStage(`Starting ${agent}@${launchTarget}…`, options);
          const healed = await ensureAgentRunnable(
            agent,
            launchTarget,
            options.quiet ? undefined : (m) => process.stderr.write(chalk.yellow(`[agents] ${m}\n`)),
          );
          if (healed === null) {
            const { isVersionIsolated } = await import('../lib/installations/versions.js');
            const hint = isVersionIsolated(agent, launchTarget)
              ? `agents add ${agent}@${launchTarget} --isolated`
              : `agents add ${agent}@latest`;
            console.error(chalk.red(`agents: ${agent}@${launchTarget} is not runnable and could not be repaired. Try: ${hint}`));
            process.exit(1);
          }
          version = healed;
        }
      }
      bootMark('ensure-runnable:done');

      {
        const { resolveLaunchBinary } = await import('../lib/exec.js');
        if (!resolveLaunchBinary(agent, version)) {
          const target = version ? `${agent}@${version}` : agent;
          console.error(chalk.red(`agents: ${target} is not installed on this machine.`));
          console.error(chalk.yellow(`Install it with: agents add ${target}`));
          process.exit(1);
        }
      }

      const defaultVersion = version ?? resolveVersion(agent, cwd);

      if (defaultVersion) {
        applyActiveRulesPresetAtRun(agent, defaultVersion, getVersionHomePath(agent, defaultVersion));
        applySystemResourcesAtRun(agent, defaultVersion, getVersionHomePath(agent, defaultVersion));
      }
      bootMark('rules-sync:done');

      {
        const { shouldCheckLoginBeforeLaunch, loginHint } = await import('../lib/signin-badge.js');
        const preflight = shouldCheckLoginBeforeLaunch({
          interactive: options.interactive,
          forceInteractive,
          headless: options.headless,
          hasPrompt: prompt !== undefined,
          json: options.json,
          quiet: options.quiet,
          authCheckDisabled: options.authCheck === false || process.env.AGENTS_NO_AUTH_CHECK === '1',
          rotated: !!rotationResult || accountPickerRequested || signInLaunch || (launchAccount?.account?.kind ?? spawnAccount?.kind) === 'provider',
        });
        if (preflight) {
          try {
            const { getAccountInfo } = await import('../lib/agents.js');
            const authVersion = accountConfigVersion ?? version;
            const info = await getAccountInfo(agent, execHome ?? (authVersion ? getVersionHomePath(agent, authVersion) : undefined));
            let authedViaSetupToken = false;
            if (!info.signedIn && agent === 'claude' && version) {
              const { resolveClaudeSetupToken } = await import('../lib/claude-account-token.js');
              const { getVersionHomePath } = await import('../lib/installations/versions.js');
              authedViaSetupToken = resolveClaudeSetupToken(getVersionHomePath('claude', version)) !== null;
            }
            if (!info.signedIn && !authedViaSetupToken) {
              const { addSupported } = await import('../lib/accounts/add.js');
              const hint = (launchAccount?.account?.kind ?? spawnAccount?.kind) === 'native'
                ? `agents accounts login ${agent}#${configuredAccount}`
                : addSupported(agent)
                  ? `agents accounts add ${agent} <name>`
                  : loginHint(agent);
              process.stderr.write(
                chalk.yellow(`${agent} looks logged out — sign in with: ${hint}. Launching anyway...\n`),
              );
            }
          } catch {
          }
        }
      }

      const runDefaults: ResolvedRunDefaults = fromProfile
        ? { sources: {} }
        : resolveRunDefaults(agent, defaultVersion, cwd);

      let mode = options.mode as ExecMode;
      const modeSource = runCmd.getOptionValueSource('mode');
      const configuredMode = handoffRunDefaults?.mode ?? runDefaults.mode;
      const modeFromRunDefault = modeSource === 'default' && !!configuredMode;
      if (modeFromRunDefault) {
        mode = configuredMode as ExecMode;
      }
      if (!['plan', 'edit', 'auto', 'skip', 'full'].includes(mode)) {
        console.error(chalk.red(`Invalid mode: ${mode}. Use plan, edit, auto, or skip ('full' accepted as alias for skip).`));
        process.exit(1);
      }

      let requestedMode = normalizeMode(mode);
      const { modeWasImplicit } = await import('../lib/codex-policy.js');
      const wasModeImplicit = modeWasImplicit(modeSource, modeFromRunDefault);
      if (wasModeImplicit) requestedMode = implicitModeFor(agent);
      let resolvedMode: ReturnType<typeof resolveMode>;
      try {
        resolvedMode = resolveMode(agent, requestedMode);
      } catch (err) {
        console.error(chalk.red((err as Error).message));
        process.exit(1);
      }
      mode = resolvedMode as ExecMode;

      const stallCmd = headlessPlanStallCommand({
        prompt,
        interactive: resolveInteractive({ prompt, headless: options.headless, interactive: options.interactive || forceInteractive }),
        mode: resolvedMode as ExecMode,
        modeIsDefault: modeFromRunDefault,
      });
      if (stallCmd) {
        console.error(
          chalk.red(`Refusing to run ${stallCmd} headless in read-only 'plan' mode — it would hang at ExitPlanMode (no TTY to approve the plan).`)
        );
        console.error(
          chalk.yellow(`Re-run with an explicit mode: --mode auto (recommended — auto-approves safe ops, blocks risky ones), --mode edit, or --mode full.`)
        );
        console.error(
          chalk.gray(`Pass --mode plan explicitly if you really want a read-only run.`)
        );
        process.exit(1);
      }

      const effortSource = runCmd.getOptionValueSource('effort');
      const configuredEffort = handoffRunDefaults?.effort ?? runDefaults.effort;
      const effort = (effortSource === 'default' && configuredEffort ? configuredEffort : options.effort) as ExecEffort;
      if (!['low', 'medium', 'high', 'xhigh', 'max', 'auto'].includes(effort)) {
        console.error(chalk.red(`Invalid effort: ${effort}. Use 'low', 'medium', 'high', 'xhigh', 'max', or 'auto'`));
        process.exit(1);
      }

      let userEnv: Record<string, string> | undefined;
      try {
        userEnv = parseExecEnv(options.env);
      } catch (err) {
        console.error(chalk.red((err as Error).message));
        process.exit(1);
      }

      const secretsKeysSubset = options.secretsKeys
        ? options.secretsKeys.split(',').map((k: string) => k.trim()).filter(Boolean)
        : undefined;
      let secretsEnv: Record<string, string> = {};
      const secretsContext = await resolveSecretsContextForRun(agent);
      for (const bundleRef of options.secrets) {
        try {
          const { bundle: bundleName, host } = splitBundleRef(bundleRef);
          if (host) {
            assertRemoteBundleFlagsUnsupported(
              bundleName,
              host,
              { keys: secretsKeysSubset, allowExpired: options.allowExpired },
              { keysFlag: '--secrets-keys', allowExpiredFlag: '--allow-expired' },
            );
            const target = await resolveHostSshTarget(host);
            const bundleEnv = await remoteResolveEnv(target, bundleName, { osLookupName: host });
            console.log(chalk.gray(`[secrets] Resolved ${bundleName}@${host}: ${Object.keys(bundleEnv).length} keys (remote, ephemeral)`));
            secretsEnv = { ...secretsEnv, ...bundleEnv };
          } else {
            const { bundle, env: bundleEnv } = await readAndResolveBundleEnv(bundleName, {
              caller: `agent ${agent}`,
              agent,
              keys: secretsKeysSubset,
              allowExpired: options.allowExpired,
              agentOnly: true,
            }, secretsContext);
            const entries = await describeBundle(bundle, secretsContext);
            const counts: Record<string, number> = {};
            for (const e of entries) {
              counts[e.kind] = (counts[e.kind] || 0) + 1;
            }
            const breakdown = Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(', ');
            console.log(chalk.gray(`[secrets] Resolved ${bundleName}: ${entries.length} keys (${breakdown})`));
            secretsEnv = { ...secretsEnv, ...bundleEnv };
          }
        } catch (err) {
          console.error(chalk.red((err as Error).message));
          process.exit(1);
        }
      }

      const autoShareEnv = options.autoSecrets !== false
        ? shareRuntimeEnv()
        : undefined;

      const hasOverrides = profileEnv || accountEnv || autoShareEnv || options.secrets.length > 0 || userEnv;
      const env: Record<string, string> | undefined = hasOverrides
        ? { ...(profileEnv ?? {}), ...(accountEnv ?? {}), ...(autoShareEnv ?? {}), ...secretsEnv, ...(userEnv ?? {}) }
        : undefined;

      const modelSource = runCmd.getOptionValueSource('model');
      let model = options.model
        ?? resolvedResumeSource?.model
        ?? (!fromProfile && modelSource === undefined
          ? (options.fallback ? undefined : runDefaults.model)
          : undefined);

      if (fromProfile && model && isTierToken(model)) {
        process.stderr.write(chalk.yellow(
          `[agents] --model ${model}: cost tiers don't apply to custom harness '${rawAgent}' ` +
          `(its model comes from the endpoint) — ignoring the tier, using the custom harness's configured model\n`,
        ));
        model = undefined;
      }

      const execOptions: ExecOptions = {
        agent,
        harnessName: profileName,
        accountId: launchAccount?.account?.kind === 'legacy-native' ? undefined : (launchAccount?.account?.id ?? spawnAccount?.id),
        version,
        configVersion: accountConfigVersion,
        execHome,
        prompt,
        interactive: options.interactive || forceInteractive,
        mode: requestedMode,
        modeWasImplicit: wasModeImplicit,
        effort,
        cwd: options.cwd,
        model,
        addDirs: options.addDir,
        json: options.json,
        headless: options.headless,
        sessionId: resumeSessionId ?? options.sessionId,
        name: options.name,
        resume: resumeNative,
        verbose: options.verbose,
        modeWarningState: { quiet: options.quiet },
        raw: options.raw === true,
        timeout: options.timeout,
        env,
        passthroughArgs,
        emitSessionId: options.emitSessionId === true,
        strategy,
        resolvedVia: rawVersion
          ? 'explicit-pin'
          : rotationResult
            ? 'rotated'
            : 'pinned-default',
        launchSignedIn,
        launchEmail,
      };

      if (options.interactive && options.headless) {
        console.error(chalk.red('--interactive and --headless are mutually exclusive. Pass one, or neither (mode is inferred from prompt presence).'));
        process.exit(1);
      }

      if (options.interactive) {
        if (options.fallback) {
          console.error(chalk.red('--interactive is not compatible with --fallback. Fallback only works for headless prompt runs.'));
          process.exit(1);
        }
      }

      const fallback: FallbackEntry[] = [];
      if (options.fallback) {
        if (prompt === undefined) {
          console.error(chalk.red('--fallback requires a prompt. Fallback hands off headless runs only — interactive sessions can\'t be resumed on a different CLI.'));
          process.exit(1);
        }
        const entries = options.fallback.split(',').map(s => s.trim()).filter(Boolean);
        const { fuzzyMatch: fuzzyFb, FUZZY_PRESETS: PRESETS_FB } = await import('../lib/fuzzy.js');
        for (const entry of entries) {
          const [rawFbAgent, fbVersion] = entry.split('@');
          let fbAgent: AgentId;
          if (isValidAgent(rawFbAgent)) {
            fbAgent = rawFbAgent;
          } else {
            const suggested = fuzzyFb(rawFbAgent, ALL_AGENT_IDS, PRESETS_FB.agents);
            if (suggested && isValidAgent(suggested)) {
              process.stderr.write(chalk.gray(`Resolved fallback '${rawFbAgent}' -> '${suggested}' (single-edit match)\n`));
              fbAgent = suggested;
            } else {
              console.error(chalk.red(`Unknown fallback agent: ${rawFbAgent}`));
              console.error(chalk.gray(`Available: ${ALL_AGENT_IDS.join(', ')}`));
              process.exit(1);
            }
          }
          if (fbAgent === agent) {
            console.error(chalk.red(`Fallback cannot include the primary agent (${agent}). Rate-limit fallback only helps when switching providers.`));
            process.exit(1);
          }
          fallback.push({ agent: fbAgent, version: resolveVersionAlias(fbAgent, fbVersion || undefined) });
        }
      }

      if (fromProfile && profileFallbackModel && prompt !== undefined && !options.interactive) {
        fallback.unshift({
          agent,
          version,
          envOverride: { [profileFallbackModel.envKey]: profileFallbackModel.model },
        });
      }

      if (
        shouldArmRotationFailover({
          hasRotation: !!rotationResult,
          hasVersion: !!version,
          hasPrompt: prompt !== undefined,
          interactive: !!options.interactive,
        })
      ) {
        const failover = rotationFailoverChain(
          rotationResult!,
          version!,
          fallback.length > 0 ? (rotationResult!.healthy.length || DEFAULT_ROTATION_FAILOVER_LIMIT) : undefined,
        );
        if (failover.length > 0) {
          fallback.unshift(...failover);
          if (!options.quiet) {
            const accounts = failover.map(f => `${f.agent}@${f.version}`).join(', ');
            process.stderr.write(chalk.gray(`[agents] rate-limit failover armed: ${accounts}\n`));
          }
        }
      }

      {
        const { runPreflightGate } = await import('../lib/budget/preflight.js');
        const { resolveEffectiveModel } = await import('../lib/models.js');
        const effectiveModel = resolveEffectiveModel(agent, version ?? '', model) ?? `${agent}-default`;
        const gate = runPreflightGate({
          agent,
          model: effectiveModel,
          mode,
          prompt,
          project: cwd,
          cwd,
        });
        if (!gate.dormant) {
          if (!options.quiet) {
            process.stderr.write(chalk.gray(gate.banner + '\n'));
          }
          if (!gate.decision.allow) {
            console.error(chalk.red(`[budget] BLOCKED: ${gate.decision.reason}`));
            console.error(chalk.gray(`Raise the cap in agents.yaml budget: or set on_exceed: warn to proceed.`));
            process.exit(2);
          }
          if (gate.decision.needsConfirm && !options.yes) {
            if (!process.stdin.isTTY) {
              console.error(chalk.red(`[budget] ${gate.decision.reason}`));
              console.error(chalk.gray(`Re-run with --yes to confirm the spend, or lower require_confirm_over.`));
              process.exit(2);
            }
            const { confirm } = await import('@inquirer/prompts');
            const proceed = await confirm({
              message: `${gate.decision.reason}. Proceed?`,
              default: false,
            });
            if (!proceed) {
              console.error(chalk.yellow('[budget] aborted by user.'));
              process.exit(2);
            }
          } else if (gate.decision.blockedCap && gate.decision.allow && !options.quiet) {
            process.stderr.write(chalk.yellow(`[budget] WARN: ${gate.decision.reason}\n`));
          }
        }
      }

      const cmd = buildExecCommand(execOptions);
      if (!options.quiet && !options.json) {
        process.stderr.write(chalk.gray(`Running: ${cmd.join(' ')}\n\n`));
      }

      if (inferredInteractiveWithoutTty(execOptions, isInteractiveTerminal())) {
        requireInteractiveSelection(`Launching ${agent} interactively`, [
          `agents run ${agent} "<your task>"   # headless: prints the agent's result`,
          `agents run ${agent} --headless        # headless: reads the prompt from stdin`,
        ]);
      }

      try {
        let exitCode: number;
        let ranAgent = agent;
        let ranVersion = defaultVersion;
        if (fallback.length > 0 || (rotationResult !== null && prompt !== undefined && !options.interactive)) {
          const sink: { agent?: AgentId; version?: string } = {};
          exitCode = await runWithFallback({ ...execOptions, prompt: prompt!, fallback, dispatchSink: sink });
          ranAgent = sink.agent ?? agent;
          ranVersion = sink.version ?? defaultVersion;
        } else {
          exitCode = await execAgent(execOptions);
        }
        if (shouldWarnUnpushed(mode, resolveInteractive(execOptions))) {
          await warnUnpushedWork(cwd);
          await warnOrphanedOpenPr(cwd);
        }
        recordDispatchedRun({ agent: ranAgent, version: ranVersion ?? 'unknown', mode, cwd, exitCode });
        if (exitCode === 0) maybeShowStarNudge({ quiet: options.json || options.quiet });
        process.exit(exitCode);
      } catch (err) {
        if (shouldWarnUnpushed(mode, resolveInteractive(execOptions))) {
          await warnUnpushedWork(cwd);
          await warnOrphanedOpenPr(cwd);
        }
        console.error(chalk.red(`Failed to execute ${agent}: ${(err as Error).message}`));
        process.exit(1);
      }
    });
}
