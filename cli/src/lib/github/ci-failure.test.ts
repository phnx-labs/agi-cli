import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import {
  actionsIds,
  excerptFromLog,
  EXCERPT_LIMIT,
  parsePrWaitTimeoutSec,
  pendingCheckNames,
  readCiFailure,
  rerunFailedJobs,
  waitForPrChecks,
  type CiFailureReport,
} from './ci-failure.js';
import { enrichPr, type ProjectPr } from './project-prs.js';

const testdata = (name: string) => fs.readFileSync(path.join(__dirname, 'testdata', name), 'utf-8');

const SHA = '4b709a7e5c7026f4dcc56336235180386a992b03';
const REPO = 'phnx-labs/agi-cli';
const WINDOWS_EXCERPT = [
  'No test files found, exiting with code 1',
  '⎯⎯⎯⎯⎯⎯ Unhandled Error ⎯⎯⎯⎯⎯⎯⎯',
  'Error: Installing @phnx-labs/secrets-cli@0.1.5 into C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\agents-secrets-cli-0.1.5 failed (exit 0). The suite needs the real standalone; set AGENTS_TEST_SECRETS_BIN to a built secrets-cli entrypoint to skip the install.',
  '    118|     if (result.status !== 0 || !fs.existsSync(entry)) {',
  '    119|       throw new Error(',
  '       |             ^',
  'error: script "test" exited with code 1',
  'Process completed with exit code 1.',
];

function recordedGh(routes: Record<string, string | Error>) {
  const asked: string[][] = [];
  const gh = async (args: string[]) => {
    asked.push(args);
    const endpoint = args.find((a) => a.startsWith('repos/'));
    const hit = endpoint === undefined ? undefined : routes[endpoint];
    if (hit === undefined) throw new Error(`unexpected gh ${args.join(' ')}`);
    if (hit instanceof Error) throw hit;
    return hit;
  };
  return { gh, asked };
}

const ghError = (stderr: string) => Object.assign(new Error('Command failed: gh'), { stderr });

describe('excerptFromLog', () => {
  it('keeps the error lines of a real failed job and none of the runner setup or cleanup', () => {
    const excerpt = excerptFromLog(testdata('actions-job-windows.txt'));
    expect(excerpt).toEqual(WINDOWS_EXCERPT);
    expect(excerpt.join('\n')).not.toMatch(/includeif|ErrorActionPreference|\x1b|^\d{4}-\d\d-\d\dT/m);
  });

  it('strips every escape sequence and control character a job could print', () => {
    const hostile = [
      '2026-10-04T23:18:06.0000000Z \x1b]52;c;ZWNobyBwd25lZA==\x07Error: build failed',
      '2026-10-04T23:18:06.0000000Z \x1b]0;fake title\x1b\\\x9b2JError: \x1b[31mred\x1b[0m\rexit code 2\x07',
      '2026-10-04T23:18:06.0000000Z \x1bPq#0;2;0;0;0\x1b\\FAIL tests/x.test.ts',
    ].join('\n');
    const excerpt = excerptFromLog(hostile);
    expect(excerpt).toEqual(['Error: build failed', 'Error: redexit code 2', 'FAIL tests/x.test.ts']);
    expect(excerpt.join('')).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
  });

  it('does not take an all-clear summary for an error', () => {
    expect(excerptFromLog('Tests  0 failed | 12 passed\nerrors: 0\nall good')).toEqual([]);
  });

  it('caps a long run of errors at the first seven and the last four lines', () => {
    const log = Array.from({ length: 30 }, (_, i) => `2026-10-04T23:18:06.0000000Z FAIL test ${i}`).join('\n');
    const excerpt = excerptFromLog(log);
    expect(excerpt).toHaveLength(EXCERPT_LIMIT);
    expect(excerpt.slice(0, 7)).toEqual(['FAIL test 0', 'FAIL test 1', 'FAIL test 2', 'FAIL test 3', 'FAIL test 4', 'FAIL test 5', 'FAIL test 6']);
    expect(excerpt[7]).toBe('…');
    expect(excerpt.slice(8)).toEqual(['FAIL test 26', 'FAIL test 27', 'FAIL test 28', 'FAIL test 29']);
  });
});

describe('actionsIds', () => {
  it('reads the run and job from an Actions job page and nothing from another check page', () => {
    expect(actionsIds('https://github.com/phnx-labs/agi-cli/actions/runs/37243157132/job/111568802006'))
      .toEqual({ runId: 37243157132, jobId: 111568802006 });
    expect(actionsIds('https://ci.example.com/build/42')).toEqual({ runId: null, jobId: null });
    expect(actionsIds(null)).toEqual({ runId: null, jobId: null });
  });
});

describe('readCiFailure', () => {
  const routes = {
    [`repos/${REPO}/commits/${SHA}/check-runs`]: testdata('check-runs-main-windows-red.ndjson'),
    [`repos/${REPO}/commits/${SHA}/status`]: testdata('status-main-windows-red.ndjson'),
    [`repos/${REPO}/actions/jobs/111568802006/logs`]: testdata('actions-job-windows.txt'),
  };

  it('names only the failing check, with its run, job and the error lines of its log', async () => {
    const { gh, asked } = recordedGh(routes);
    expect(await readCiFailure(REPO, SHA, gh)).toEqual({
      repo: REPO,
      sha: SHA,
      error: null,
      checks: [{
        name: 'windows',
        url: 'https://github.com/phnx-labs/agi-cli/actions/runs/37243157132/job/111568802006',
        runId: 37243157132,
        jobId: 111568802006,
        conclusion: 'FAILURE',
        excerpt: WINDOWS_EXCERPT,
        excerptError: null,
      }],
    });
    expect(asked.find((a) => a.includes(`repos/${REPO}/actions/jobs/111568802006/logs`))).toContain('--allow-escape-sequences');
  });

  it('reports an unreadable log on that check instead of failing the report', async () => {
    const { gh } = recordedGh({
      ...routes,
      [`repos/${REPO}/actions/jobs/111568802006/logs`]: ghError('gh: Not Found (HTTP 404)\n'),
    });
    const report = await readCiFailure(REPO, SHA, gh);
    expect(report.error).toBeNull();
    expect(report.checks[0]).toMatchObject({ name: 'windows', excerpt: [], excerptError: 'Not Found (HTTP 404)' });
  });

  it('says in plain words when gh is too old to read a log', async () => {
    const { gh } = recordedGh({
      ...routes,
      [`repos/${REPO}/actions/jobs/111568802006/logs`]: ghError('unknown flag: --allow-escape-sequences\n\nUsage:  gh api <endpoint> [flags]\n'),
    });
    expect((await readCiFailure(REPO, SHA, gh)).checks[0].excerptError).toMatch(/too old to read job logs/);
  });

  it('says the checks could not be read rather than reporting none failing', async () => {
    const { gh } = recordedGh({ ...routes, [`repos/${REPO}/commits/${SHA}/check-runs`]: ghError('gh: Bad credentials (HTTP 401)\n') });
    expect(await readCiFailure(REPO, SHA, gh)).toEqual({ repo: REPO, sha: SHA, checks: [], error: 'Bad credentials (HTTP 401)' });
  });
});

describe('rerunFailedJobs', () => {
  it('posts the rerun of the failed jobs and reports it requested', async () => {
    const { gh, asked } = recordedGh({ [`repos/${REPO}/actions/runs/37243157132/rerun-failed-jobs`]: '' });
    expect(await rerunFailedJobs(REPO, 37243157132, gh)).toEqual({
      repo: REPO, runId: 37243157132, requested: true, message: 'Re-run of the failed jobs requested',
    });
    expect(asked[0]).toEqual(['api', '-X', 'POST', `repos/${REPO}/actions/runs/37243157132/rerun-failed-jobs`]);
  });

  it('passes GitHub\'s refusal through', async () => {
    const { gh } = recordedGh({ [`repos/${REPO}/actions/runs/37243157132/rerun-failed-jobs`]: ghError(testdata('rerun-refused.stderr')) });
    const result = await rerunFailedJobs(REPO, 37243157132, gh);
    expect(result.requested).toBe(false);
    expect(result.message).toBe('This workflow is already running (HTTP 403)');
  });
});

function fakePr(overrides: Partial<ProjectPr> = {}): ProjectPr {
  return {
    number: 4355,
    title: 'Test PR',
    url: `https://github.com/${REPO}/pull/4355`,
    isDraft: false,
    state: 'OPEN',
    createdAt: '2026-12-30T00:00:00Z',
    updatedAt: '2026-12-30T00:00:00Z',
    author: { login: 'muqsitnawaz', avatarUrl: '' },
    headRefName: 'feat/test',
    baseRefName: 'main',
    headSha: SHA,
    body: '',
    scope: null,
    mergeable: true,
    mergeableState: 'clean',
    checks: [],
    reviewDecision: null,
    ciState: 'SUCCESS',
    failingChecks: [],
    autoMerge: null,
    ...overrides,
  };
}

describe('waitForPrChecks', () => {
  it('validates --timeout bounds and lists pending checks accurately', () => {
    expect(parsePrWaitTimeoutSec('15')).toBe(15);
    expect(parsePrWaitTimeoutSec('3600')).toBe(3600);
    expect(() => parsePrWaitTimeoutSec('0')).toThrow();
    expect(() => parsePrWaitTimeoutSec('3601')).toThrow();
    expect(() => parsePrWaitTimeoutSec('abc')).toThrow();
    expect(pendingCheckNames([
      { name: 'test', status: 'IN_PROGRESS', conclusion: null, link: '' },
      { name: 'lint', status: 'COMPLETED', conclusion: 'SUCCESS', link: '' },
      { name: 'deploy', state: 'PENDING', link: '' },
      { name: 'gate', state: 'EXPECTED', link: '' },
    ])).toEqual(['test', 'deploy', 'gate']);
  });

  it('enrichPr with skipReview uses pure REST and skips GraphQL gh pr view', async () => {
    const { gh, asked } = recordedGh({
      [`repos/${REPO}/commits/${SHA}/check-runs`]: JSON.stringify({ check_runs: [] }),
      [`repos/${REPO}/commits/${SHA}/status`]: JSON.stringify({ statuses: [] }),
    });
    const { pr, reviewError } = await enrichPr(REPO, fakePr({ checks: null, ciState: null }), gh, { skipReview: true });
    expect(reviewError).toBeNull();
    expect(pr.reviewDecision).toBeNull();
    expect(asked.some((args) => args[0] === 'pr' && args[1] === 'view')).toBe(false);
  });

  it('polls REST-only and invokes finalize exactly once when checks settle', async () => {
    const states = [
      fakePr({ ciState: 'PENDING', checks: [{ name: 'test', status: 'IN_PROGRESS', conclusion: null, link: '' }] }),
      fakePr({ ciState: 'SUCCESS', checks: [{ name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS', link: '' }] }),
    ];
    let idx = 0;
    let clock = 0;
    let finalized = 0;
    const sleeps: number[] = [];
    const res = await waitForPrChecks(
      async () => ({ pr: states[idx++]!, review: null as string | null }),
      (e) => ({ repo: REPO, pr: e.pr }),
      { timeoutSec: 60, intervalMs: 5000 },
      {
        finalize: async (env) => {
          finalized++;
          return { ...env, review: 'APPROVED' };
        },
        now: () => clock,
        sleep: async (ms) => {
          sleeps.push(ms);
          clock += ms;
        },
      },
    );
    expect(res.failed).toBe(false);
    expect(res.timedOut).toBe(false);
    expect(res.failure).toBeNull();
    expect(res.pendingChecks).toEqual([]);
    expect(res.envelope.review).toBe('APPROVED');
    expect(finalized).toBe(1);
    expect(sleeps).toEqual([5000]);
  });

  it('with failFast stops on the first failing check while others are still pending and attaches excerpts', async () => {
    const report: CiFailureReport = {
      repo: REPO,
      sha: SHA,
      checks: [{ name: 'test', url: null, runId: 123, jobId: 456, conclusion: 'FAILURE', excerpt: ['FAIL boom'], excerptError: null }],
      error: null,
    };
    let fetches = 0;
    const res = await waitForPrChecks(
      async () => {
        fetches++;
        return fakePr({
          ciState: 'FAILURE',
          failingChecks: ['test'],
          checks: [
            { name: 'test', status: 'COMPLETED', conclusion: 'FAILURE', link: '' },
            { name: 'codeql', status: 'IN_PROGRESS', conclusion: null, link: '' },
          ],
        });
      },
      (pr) => ({ repo: REPO, pr }),
      { failFast: true, timeoutSec: 60, intervalMs: 5000 },
      { readFailure: async () => report, sleep: async () => {} },
    );
    expect(fetches).toBe(1);
    expect(res.failed).toBe(true);
    expect(res.timedOut).toBe(false);
    expect(res.pendingChecks).toEqual(['codeql']);
    expect(res.failure).toEqual(report);
  });

  it('without failFast waits for remaining pending checks before attaching failure excerpts', async () => {
    const states = [
      fakePr({
        ciState: 'FAILURE',
        failingChecks: ['test'],
        checks: [
          { name: 'test', status: 'COMPLETED', conclusion: 'FAILURE', link: '' },
          { name: 'codeql', status: 'IN_PROGRESS', conclusion: null, link: '' },
        ],
      }),
      fakePr({
        ciState: 'FAILURE',
        failingChecks: ['test'],
        checks: [
          { name: 'test', status: 'COMPLETED', conclusion: 'FAILURE', link: '' },
          { name: 'codeql', status: 'COMPLETED', conclusion: 'SUCCESS', link: '' },
        ],
      }),
    ];
    let idx = 0;
    let clock = 0;
    const report: CiFailureReport = { repo: REPO, sha: SHA, checks: [], error: null };
    const res = await waitForPrChecks(
      async () => states[idx++]!,
      (pr) => ({ repo: REPO, pr }),
      { failFast: false, timeoutSec: 60, intervalMs: 5000 },
      {
        readFailure: async () => report,
        now: () => clock,
        sleep: async (ms) => { clock += ms; },
      },
    );
    expect(idx).toBe(2);
    expect(res.failed).toBe(true);
    expect(res.timedOut).toBe(false);
    expect(res.pendingChecks).toEqual([]);
    expect(res.failure).toEqual(report);
  });

  it('returns timedOut with pendingChecks when the timeout expires', async () => {
    let clock = 0;
    const res = await waitForPrChecks(
      async () => fakePr({ ciState: 'PENDING', checks: [{ name: 'test', status: 'IN_PROGRESS', conclusion: null, link: '' }] }),
      (pr) => ({ repo: REPO, pr }),
      { timeoutSec: 10, intervalMs: 6000 },
      {
        now: () => clock,
        sleep: async (ms) => { clock += ms; },
      },
    );
    expect(res.timedOut).toBe(true);
    expect(res.failed).toBe(false);
    expect(res.pendingChecks).toEqual(['test']);
    expect(clock).toBe(10_000);
  });
});
