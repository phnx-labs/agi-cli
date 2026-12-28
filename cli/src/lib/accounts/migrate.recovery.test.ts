import { afterEach, beforeEach, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

let home: string;
const migration = path.resolve(import.meta.dirname, 'migrate.ts');
const activity = path.resolve(import.meta.dirname, '../installations/active-check.ts');
const shims = path.resolve(import.meta.dirname, '../installations/shims.ts');
const slots = path.resolve(import.meta.dirname, 'slots.ts');
const prefix = `import * as fs from 'node:fs'; import {applyAccountMigration} from ${JSON.stringify(migration)}; import {isInstallationLikelyActive} from ${JSON.stringify(activity)};`;
const accounts = () => path.join(home, '.agents/.history/accounts');
const originalHome = (version: string) => path.join(home, '.agents/.history/versions/claude', version, 'home');
const env = () => ({ ...process.env, HOME: home, AGENTS_REAL_HOME: home, AGENTS_SYNC_MACHINE_ID: 'fixture', AGENTS_SKIP_MIGRATION: '1' });

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'account-recovery-'));
  for (const version of ['2.0.1', '2.0.2']) {
    const native = path.join(originalHome(version), '.claude');
    fs.mkdirSync(native, { recursive: true });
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
  const first = launch(`await applyAccountMigration(['claude'], {isActive: async (item)=>{fs.writeFileSync(process.env.HOME+'/ready','ready'); for(let i=0;i<1000 && !fs.existsSync(process.env.HOME+'/release');i++) await new Promise(r=>setTimeout(r,10)); return isInstallationLikelyActive(item);}});`);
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
  const first = launch(`await applyAccountMigration(['claude'], {isActive: async (item)=>{
    const dir=${JSON.stringify(accounts())};
    const files=fs.existsSync(dir)?fs.readdirSync(dir).filter(f=>/^migration-.*\\.json$/.test(f)):[];
    if(files.some(f=>JSON.parse(fs.readFileSync(dir+'/'+f,'utf8')).moves?.some(m=>m.done))){fs.writeFileSync(${JSON.stringify(marker)},'moved'); await new Promise(r=>setTimeout(r,20000));}
    return isInstallationLikelyActive(item);
  }});`);
  try { await ready(marker); } finally { first.child.kill('SIGKILL'); await first.done; }
  const file = fs.readdirSync(accounts()).find((file) => /^migration-.*\.json$/.test(file))!;
  const manifestPath = path.join(accounts(), file);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const moved = manifest.moves.find((step: { done: boolean }) => step.done);
  expect(fs.existsSync(moved.to)).toBe(true);
  moved.done = false;
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  const accountIds = manifest.harnesses.claude.slots.map((slot: { accountId: string }) => slot.accountId);
  const dropped = spawnSync('bun', ['-e', `import {dropSlots} from ${JSON.stringify(slots)}; dropSlots(${JSON.stringify(accountIds)});`], { cwd: home, env: env(), encoding: 'utf8' });
  expect(dropped.status, dropped.stderr).toBe(0);
  const expired = new Date(Date.now() - 11 * 60000);
  fs.utimesSync(path.join(accounts(), 'migration-lock.lock'), expired, expired);
  const recovered = await launch(apply).done;
  expect(recovered.code, recovered.stderr).toBe(0);
  expect(JSON.parse(recovered.stdout)).toMatchObject({ status: 'complete', slots: 2 });
  const complete = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  expect(complete.moves.every((step: { done: boolean }) => step.done)).toBe(true);
  for (const slot of complete.harnesses.claude.slots) {
    expect(fs.readFileSync(path.join(slot.slotDir, '.claude/.credentials.json'), 'utf8')).toContain('fixture');
  }
  expect(fs.readdirSync(accounts()).filter((file) => /^migration-.*\.json$/.test(file))).toHaveLength(1);
});

it('rechecks a live launch lease just before renaming, then resumes after the lease ends', async () => {
  const result = await launch(`import {recordLaunchLease} from ${JSON.stringify(shims)};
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
