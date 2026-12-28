import chalk from 'chalk';
import { machineId } from '../session/sync/config.js';
import { loadDevices } from './registry.js';
import { planFleetTargets, runFleet, skipLabel, upgradeCommand, type FleetRunResult } from './fleet.js';
import { isRolloutSuccess, verifyFleetRollout, type RolloutVerification } from './rollout-verify.js';

export async function runOnEveryDevice(cmd: string[], opts: { upgradeTo?: string | null; argv?: boolean } = {}): Promise<void> {
  const reg = await loadDevices();
  const targets = planFleetTargets(reg);
  if (targets.length === 0) {
    console.log(chalk.gray("No devices. Run 'agents devices sync' first."));
    return;
  }
  console.log(chalk.gray(`Running \`${cmd.join(' ')}\` on ${targets.filter((t) => !t.skip).length} online device(s)…`));
  const self = machineId();
  const results = runFleet(targets, cmd, { self, argv: opts.argv });
  const verifications = opts.upgradeTo === undefined
    ? undefined
    : verifyFleetRollout(targets, results, opts.upgradeTo ?? undefined, { self });
  printFleetResults(results, verifications);
}

export async function upgradeEveryDevice(version: string | undefined): Promise<void> {
  await runOnEveryDevice(upgradeCommand(version), { upgradeTo: version ?? null });
}

export function printFleetResults(
  results: FleetRunResult[],
  verifications?: Map<string, RolloutVerification>,
): void {
  const nameW = Math.max(8, ...results.map((r) => r.name.length));
  console.log(
    chalk.bold('DEVICE'.padEnd(nameW)) + '  ' +
    chalk.bold('STATUS'.padEnd(10)) + '  ' +
    chalk.bold('DETAIL'),
  );
  let notUpgraded = 0;
  for (const r of results) {
    const verified = r.status === 'ok' ? verifications?.get(r.name) : undefined;
    if (verified && !isRolloutSuccess(verified.verdict)) notUpgraded++;
    const label =
      r.status === 'skipped' ? chalk.gray('skipped'.padEnd(10)) :
      r.status === 'failed' ? chalk.red('failed'.padEnd(10)) :
      verified === undefined ? chalk.green('ok'.padEnd(10)) :
      verified.verdict === 'on-target' ? chalk.green('ok'.padEnd(10)) :
      verified.verdict === 'unverified' ? chalk.yellow('unverified'.padEnd(10)) :
      chalk.red('stale'.padEnd(10));
    const detail =
      r.status === 'skipped' ? chalk.gray(skipLabel(r.reason as 'offline' | 'no-address')) :
      r.status === 'failed' ? chalk.red(r.detail || `exit ${r.code ?? '?'}`) :
      verified === undefined ? chalk.gray(r.code === 0 ? 'exit 0' : '') :
      verified.verdict === 'on-target' ? chalk.gray(verified.detail) :
      verified.verdict === 'unverified' ? chalk.yellow(verified.detail) :
      chalk.red(verified.detail);
    console.log(`${r.name.padEnd(nameW)}  ${label}  ${detail}`);
  }
  const failed = results.filter((r) => r.status === 'failed').length;
  const skipped = results.filter((r) => r.status === 'skipped').length;
  const ok = results.filter((r) => r.status === 'ok').length - notUpgraded;
  const parts = [`${ok} ok`, `${failed} failed`, `${skipped} skipped`];
  if (verifications) parts.splice(1, 0, `${notUpgraded} not upgraded`);
  console.log(chalk.gray(parts.join(' · ')));
  if (notUpgraded > 0) {
    console.log(chalk.yellow('A box that upgraded but still resolves elsewhere runs OLD code — remove the stale install that owns the `agents` name on that box, or reorder PATH. `agents doctor` names it.'));
  }
  if (failed > 0 || notUpgraded > 0) process.exitCode = 1;
}
