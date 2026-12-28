import { afterEach, beforeEach, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

let home: string;
const migration = path.resolve(import.meta.dirname, 'migrate.ts');
const activity = path.resolve(import.meta.dirname, '../installations/active-check.ts');
const shims = path.resolve(import.meta.dirname, '../installations/shims.ts');
const prefix = `import * as fs from 'node:fs'; const {applyAccountMigration}=await import(process.env.MIGRATION_MODULE); const {isInstallationLikelyActive}=await import(process.env.ACTIVITY_MODULE);`;
const accounts = () => path.join(home, '.agents/.history/accounts');
const originalHome = (version: string) => path.join(home, '.agents/.history/versions/claude', version, 'home');
const env = () => ({ ...process.env, HOME: home, AGENTS_REAL_HOME: home, AGENTS_SYNC_MACHINE_ID: 'fixture', AGENTS_SKIP_MIGRATION: '1', MIGRATION_MODULE: migration, ACTIVITY_MODULE: activity, SHIMS_MODULE: shims, READY_PATH: path.join(home, 'ready'), RELEASE_PATH: path.join(home, 'release'), MOVED_PATH: path.join(home, 'moved'), ACCOUNTS_DIR: accounts() });

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'account-recovery-'));
  fs.mkdirSync(path.join(home, '.agents/.system/.git'), { recursive: true });
  for (const version of ['2.0.1', '2.0.2']) {
    const native = path.join(originalHome(version), '.claude');
    fs.mkdirSync(native, { recursive: true });
    fs.mkdirSync(path.join(native, 'projects/fixture'), { recursive: true });
    fs.writeFileSync(path.join(native, 'projects/fixture/session.jsonl'), 'transcript fixture\n');
    fs.writeFileSync(path.join(native, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'fixture', refreshToken: 'fixture', expiresAt: Date.now() + 86400000 } }));
    fs.writeFileSync(path.join(originalHome(version), '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: `fixture-${version}@example.com`, accountUuid: `fixture-${version}`, organizationUuid: 'fixture' } }));
  }
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

function launch(body: string) {
  const child = spawn('bun', ['-e', prefix + body], { cwd: home, env: env(), stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', (data) => { stdout += data; });
  child.stderr.on('data', (data) => { stderr += data; });
  const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
  const done = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => child.on('close', (code) => {
    clearTimeout(timer); resolve({ code, stdout, stderr });
  }));
  return { child, done };
}
async function ready(file: string) {
  for (let i = 0; i < 500; i++) {
    if (fs.existsSync(file)) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Migration did not reach its filesystem checkpoint');
}
const apply = `const result=await applyAccountMigration(['claude']); console.log(JSON.stringify({status:result.manifest.status,slots:result.manifest.harnesses.claude?.slots.length}));`;

it('excludes a second process while the first migration owns the lock', async () => {
  const marker = path.join(home, 'ready');
  const release = path.join(home, 'release');
  const first = launch(`await applyAccountMigration(['claude'], {isActive: async (item)=>{fs.writeFileSync(process.env.READY_PATH,'ready'); for(let i=0;i<1000 && !fs.existsSync(process.env.RELEASE_PATH);i++) await new Promise(r=>setTimeout(r,10)); return isInstallationLikelyActive(item);}});`);
  try {
    await ready(marker);
    const second = await launch(apply).done;
    expect(second.code, second.stderr).toBe(1);
    expect(second.stderr).toContain('Could not acquire lock');
    expect(fs.existsSync(originalHome('2.0.1'))).toBe(true);
  } finally {
    fs.writeFileSync(release, 'release');
    expect((await first.done).code).toBe(0);
  }
});

it('finishes a killed migration from the journal, including rename-before-slot-record recovery', async () => {
  const marker = path.join(home, 'moved');
  const first = launch(`await applyAccountMigration(['claude'], {afterRename: async ()=>{
    fs.writeFileSync(process.env.MOVED_PATH,'moved'); await new Promise(r=>setTimeout(r,20000));
  }});`);
  try { await ready(marker); } finally { first.child.kill('SIGKILL'); await first.done; }
  const file = fs.readdirSync(accounts()).find((file) => /^migration-.*\.json$/.test(file))!;
  const manifestPath = path.join(accounts(), file);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  expect(manifest.moves).toHaveLength(1);
  expect(manifest.moves[0].done).toBe(false);
  expect(fs.existsSync(manifest.moves[0].from)).toBe(false);
  expect(fs.existsSync(manifest.moves[0].to)).toBe(true);
  const locked = await launch(apply).done;
  expect(locked.stderr).toContain(path.join(accounts(), 'migration-lock.lock'));
  expect(locked.stderr).toContain('10 minutes after its last heartbeat');
  const notice = await launch(`const {reportAccountSlotMigrationOnUpgrade,previewAccountMigration,formatMigrationPlan}=await import(process.env.MIGRATION_MODULE); await reportAccountSlotMigrationOnUpgrade(); console.log(formatMigrationPlan(await previewAccountMigration()));`).done;
  expect(notice.stderr).toContain(manifestPath);
  expect(notice.stderr).toContain('agents doctor --fix accounts');
  expect(notice.stdout).toContain(manifestPath);
  for (const args of [['--fix', 'accounts', '--dry-run'], ['--teams', '--json']]) {
    const doctor = spawnSync('bun', [path.resolve(import.meta.dirname, '../../index.ts'), 'doctor', ...args], { cwd: home, env: { ...env(), AGENTS_CLI_DISABLE_AUTO_UPDATE: '1', AGENTS_NO_AUTOPULL: '1' }, encoding: 'utf8', timeout: 15000 });
    expect(doctor.status, doctor.stderr).toBe(0);
    expect(doctor.stdout + doctor.stderr).toContain(manifestPath);
    if (args.includes('--json')) expect(() => JSON.parse(doctor.stdout)).not.toThrow();
  }
  const expired = new Date(Date.now() - 11 * 60000);
  fs.utimesSync(path.join(accounts(), 'migration-lock.lock'), expired, expired);
  const recovered = await launch(apply).done;
  expect(recovered.code, recovered.stderr).toBe(0);
  expect(JSON.parse(recovered.stdout)).toMatchObject({ status: 'complete', slots: 2 });
  const complete = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  expect(complete.moves.every((step: { done: boolean }) => step.done)).toBe(true);
  for (const slot of complete.harnesses.claude.slots) {
    expect(fs.readFileSync(path.join(slot.slotDir, '.claude/.credentials.json'), 'utf8')).toContain('fixture');
    expect(fs.readFileSync(path.join(slot.slotDir, '.claude/projects/fixture/session.jsonl'), 'utf8')).toBe('transcript fixture\n');
  }
  expect(fs.readdirSync(accounts()).filter((file) => /^migration-.*\.json$/.test(file))).toHaveLength(1);
});

it('rechecks a live launch lease just before renaming, then resumes after the lease ends', async () => {
  const result = await launch(`const {recordLaunchLease}=await import(process.env.SHIMS_MODULE);
    const seen=new Set(); let release;
    try { await applyAccountMigration(['claude'], {isActive:async(item)=>{
      if(seen.has(item.label) && !release) release=recordLaunchLease(item.agent,item.label,process.pid);
      seen.add(item.label); return isInstallationLikelyActive(item);
    }}); } catch(error){console.error(error.message);process.exitCode=1;} finally{release?.();}` ).done;
  expect(result.code, result.stderr).toBe(1);
  expect(result.stderr).toContain('is in use');
  expect(fs.existsSync(originalHome('2.0.1'))).toBe(true);
  expect(fs.existsSync(originalHome('2.0.2'))).toBe(true);
  const retried = await launch(apply).done;
  expect(retried.code, retried.stderr).toBe(0);
  expect(JSON.parse(retried.stdout)).toMatchObject({ status: 'complete', slots: 2 });
});

it('defers a later installation that becomes busy after the first move, then resumes', async () => {
  const interrupted = await launch(`const {recordLaunchLease}=await import(process.env.SHIMS_MODULE); let release;
    try { await applyAccountMigration(['claude'], {afterRename:async()=>{release ??= recordLaunchLease('claude','2.0.2',process.pid);}}); }
    catch(error){console.error(error.message);process.exitCode=1;} finally{release?.();}`).done;
  expect(interrupted.code, interrupted.stderr).toBe(1);
  expect(interrupted.stderr).toContain('claude@2.0.2 is in use');
  expect(fs.existsSync(originalHome('2.0.1'))).toBe(false);
  expect(fs.existsSync(originalHome('2.0.2'))).toBe(true);
  const resumed = await launch(apply).done;
  expect(resumed.code, resumed.stderr).toBe(0);
  expect(JSON.parse(resumed.stdout)).toMatchObject({ status: 'complete', slots: 2 });
});

it.each(['directory', 'identity'])('refuses to resume when a later source %s no longer matches the plan', async (change) => {
  const stopped = await launch(`await applyAccountMigration(['claude'], {afterRename:async()=>{throw new Error('Interrupted fixture');}});`).done;
  expect(stopped.code).toBe(1);
  const laterHome = originalHome('2.0.2');
  if (change === 'directory') {
    fs.renameSync(laterHome, laterHome + '-original');
    fs.cpSync(laterHome + '-original', laterHome, { recursive: true });
  } else {
    const config = path.join(laterHome, '.claude.json');
    const data = JSON.parse(fs.readFileSync(config, 'utf8'));
    data.oauthAccount.accountUuid = 'changed-identity';
    fs.writeFileSync(config, JSON.stringify(data));
  }
  const resumed = await launch(apply).done;
  expect(resumed.code, resumed.stderr).toBe(1);
  expect(resumed.stderr).toContain('claude@2.0.2: migration source changed since preview');
  expect(resumed.stderr).not.toContain('changed-identity');
  expect(fs.readFileSync(path.join(laterHome, '.claude/projects/fixture/session.jsonl'), 'utf8')).toBe('transcript fixture\n');
});
