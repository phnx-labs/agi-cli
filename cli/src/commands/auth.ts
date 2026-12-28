import type { Command } from 'commander';
import chalk from 'chalk';

import {
  PhoenixApiError,
  clearSession,
  fetchWhoAmI,
  pollDeviceToken,
  readSession,
  refreshSessionProfile,
  startDeviceAuthorization,
  writeSession,
} from '../lib/identity/index.js';
import { setHelpSections } from '../lib/help.js';
import { runOrDie } from '../lib/format.js';


function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function login(): Promise<void> {
  const grant = await startDeviceAuthorization();
  console.log('');
  console.log(`  Your code:  ${chalk.bold.cyan(grant.user_code)}`);
  console.log(`  Open:       ${chalk.underline(grant.verification_uri_complete)}`);
  console.log('');
  console.log(chalk.gray('  Waiting for you to approve it in the browser…'));

  let interval = Math.max(1, grant.interval) * 1000;
  const deadline = Date.now() + grant.expires_in * 1000;

  while (Date.now() < deadline) {
    await sleep(interval);
    const poll = await pollDeviceToken(grant.device_code);
    if (poll.status === 'authorized') {
      const avatarUrl = poll.user.avatar_url ?? poll.user.picture;
      const name = poll.user.name?.trim();
      writeSession({
        access_token: poll.access_token,
        email: poll.user.email,
        userId: poll.user.id,
        ...(avatarUrl ? { avatarUrl } : {}),
        ...(name ? { name } : {}),
      });
      console.log(chalk.green(`\n  Signed in as ${poll.user.email}.`));
      return;
    }
    if (poll.status === 'slow_down') {
      interval += 5000;
      continue;
    }
    if (poll.status === 'denied') throw new Error('Sign-in was denied in the browser.');
    if (poll.status === 'expired') throw new Error("That code expired. Run 'agents auth login' again.");
  }
  throw new Error("Timed out waiting for approval. Run 'agents auth login' again.");
}

async function whoami(json: boolean): Promise<void> {
  const session = readSession();
  if (!session) {
    if (json) {
      console.log(JSON.stringify({ signedIn: false }, null, 2));
      return;
    }
    console.log(chalk.gray("Not signed in. Run 'agents auth login'."));
    process.exitCode = 1;
    return;
  }
  try {
    const me = await fetchWhoAmI();
    await refreshSessionProfile(me);
    if (json) {
      console.log(JSON.stringify({ signedIn: true, ...me }, null, 2));
      return;
    }
    console.log(`${chalk.bold(me.email)}  ${chalk.gray(me.userId)}`);
  } catch (err) {
    if (err instanceof PhoenixApiError && err.status === 401) {
      throw new Error("Your session is no longer valid. Run 'agents auth login' again.");
    }
    throw err;
  }
}

export function registerAuthCommand(program: Command): void {
  const auth = program
    .command('auth', { hidden: true })
    .description('Sign in to Phoenix ID, the account owner notifications go through');

  setHelpSections(auth, {
    examples: `agents auth login                         # device-code sign-in via your browser
agents auth whoami                        # who this machine is signed in as
agents auth logout                        # sign this machine out; revokes the worker tokens it minted`,
    notes: `Signing in is optional: every local feature works with no account. Owner notifications (agents send --to owner, important or blocked feed posts) need it.
Sign-in is Google-only and opens a Phoenix-branded page; the CLI never sees a password.
The session lives in this machine's agents state dir, so logging out here signs out no other device. It does revoke the owner-notify device tokens this machine minted for workers; the next signed-in personal device mints replacements.
Point at a different backend with PHOENIX_ID_BASE (defaults to the production service).
Harness worker credentials are minted by \`agents accounts add <harness> [name]\` / \`agents accounts login <harness>#<name>\`, not by this command.`,
  });

  auth
    .command('login')
    .description('Sign in with the device-code flow')
    .action(() => runOrDie(() => login()));

  auth
    .command('whoami')
    .description('Show the signed-in account')
    .option('--json', 'Machine-readable output')
    .action((o: { json?: boolean }, command: Command) => {
      const json = !!o.json || !!command.optsWithGlobals().json;
      return runOrDie(() => whoami(json), { json });
    });

  auth
    .command('logout')
    .description("Clear this machine's session and revoke the worker owner-notify tokens it minted")
    .action(() =>
      runOrDie(async () => {
        const session = readSession();
        if (session) {
          const { revokeMintedOwnerNotifyTokens } = await import('../lib/owner-notify-tokens.js');
          const tokens = await revokeMintedOwnerNotifyTokens();
          if (tokens.revoked.length > 0) console.log(chalk.gray(`Revoked the owner-notify device tokens this machine minted for ${tokens.revoked.join(', ')}.`));
          for (const err of tokens.errors) {
            console.error(chalk.yellow(`Could not revoke the owner-notify token for ${err.device}: ${err.message}. Revoke it in the account's API tokens.`));
          }
        }
        clearSession();
        console.log(session ? chalk.green(`Signed out ${session.email ?? 'this machine'}.`) : chalk.gray('Already signed out.'));
      }));
}
