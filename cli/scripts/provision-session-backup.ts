#!/usr/bin/env bun
import { parseArgs } from 'node:util';
import {
  DEFAULT_SESSIONS_BUCKET_NAME,
  DEFAULT_SESSIONS_DOMAIN,
  DEFAULT_SESSIONS_WORKER_NAME,
} from '@phnx-labs/sessions-cli/backup';
import { DEFAULT_CF_BUNDLE, readCloudflareCreds } from '../src/lib/cloudflare/creds.ts';
import { PHOENIX_ID_BASE } from '../src/lib/identity/client.ts';
import { provisionSessions } from '../src/lib/session/sync/provision.ts';

const USAGE = `Provision or redeploy the managed session-backup Worker + R2 bucket (operator only).

  secrets exec cloudflare -- bun cli/scripts/provision-session-backup.ts
  bun cli/scripts/provision-session-backup.ts --account <id> --domain sessions.example.com

Options:
  --bundle <name>   secrets bundle holding the Cloudflare API token (default ${DEFAULT_CF_BUNDLE})
  --token <token>   Cloudflare API token (else read from --bundle)
  --account <id>    Cloudflare account id (else read from the bundle, or prompted)
  --worker <name>   Worker name (default ${DEFAULT_SESSIONS_WORKER_NAME})
  --bucket <name>   R2 bucket name (default ${DEFAULT_SESSIONS_BUCKET_NAME})
  --domain <host>   custom domain to map (default ${DEFAULT_SESSIONS_DOMAIN})

Idempotent: re-running redeploys the current Worker template in place.`;

const { values } = parseArgs({
  options: {
    bundle: { type: 'string', default: DEFAULT_CF_BUNDLE },
    token: { type: 'string' },
    account: { type: 'string' },
    worker: { type: 'string', default: DEFAULT_SESSIONS_WORKER_NAME },
    bucket: { type: 'string', default: DEFAULT_SESSIONS_BUCKET_NAME },
    domain: { type: 'string', default: DEFAULT_SESSIONS_DOMAIN },
    help: { type: 'boolean', short: 'h' },
  },
});

if (values.help) {
  console.log(USAGE);
  process.exit(0);
}

try {
  const creds = readCloudflareCreds(values.bundle, { apiToken: values.token, accountId: values.account });
  let accountId = values.account ?? creds.accountId;
  if (!accountId && process.stdin.isTTY) {
    const { input } = await import('@inquirer/prompts');
    accountId = await input({ message: 'Cloudflare account id' });
  }
  if (!accountId) throw new Error('A Cloudflare account id is required: pass --account <id> or add CLOUDFLARE_ACCOUNT_ID to the bundle.');
  const result = await provisionSessions({
    apiToken: creds.apiToken,
    accountId,
    workerName: values.worker,
    bucketName: values.bucket,
    domain: values.domain,
    phoenixIdBase: PHOENIX_ID_BASE,
  });
  console.log(`Managed session-backup endpoint ready: ${result.baseUrl}`);
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}
