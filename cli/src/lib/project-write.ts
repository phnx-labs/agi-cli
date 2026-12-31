import { Command } from 'commander';
import type { ChalkInstance } from 'chalk';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { parseOwnerRepoFromRemote } from './git.js';
import { expandLocalHome, toHomeRelative } from './project-root.js';
import { isSafeProjectName, loadProjectDef, removeProjectDef, writeProjectDef, type ProjectGoal, type ProjectRepo } from './projects.js';

type Print = (line: string) => void;

export interface ProjectEditOptions {
  json?: boolean;
  repo?: string;
  root?: string;
  path?: string;
  description?: string;
  goal?: string[];
  addDir: string[];
  rmDir: string[];
  slug?: string;
}

export function parseGoalFlag(raw: string): ProjectGoal {
  const i = raw.indexOf(':');
  if (i === -1) return { objective: raw.trim() };
  const measure = raw.slice(i + 1).trim();
  const goal: ProjectGoal = { objective: raw.slice(0, i).trim() };
  if (measure) goal.measure = measure;
  return goal;
}

export function originSlug(cwd: string): string | undefined {
  try {
    const url = execFileSync('git', ['remote', 'get-url', 'origin'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return parseOwnerRepoFromRemote(url) ?? undefined;
  } catch {
    return undefined;
  }
}

export function projectRepoFromDir(
  dir: string,
  slugOverride?: string,
): { ok: true; repo: ProjectRepo } | { ok: false; error: string } {
  const abs = path.resolve(expandLocalHome(dir));
  if (!fs.existsSync(abs)) return { ok: false, error: `No such directory: ${abs}` };
  if (!fs.statSync(abs).isDirectory()) return { ok: false, error: `Not a directory: ${abs}` };

  const slug = slugOverride ?? originSlug(abs);
  if (!slug) {
    return {
      ok: false,
      error:
        `${abs} has no origin remote, so its slug cannot be inferred.\n` +
        `  Name it explicitly: --add-dir ${dir} --slug <owner/repo>`,
    };
  }
  return { ok: true, repo: { slug, path: toHomeRelative(abs) } };
}

export function projectEditCommand(parent: Command): Command {
  return parent
    .command('edit <name>')
    .description('Edit the YAML in $EDITOR, change fields, or replace the definition from stdin')
    .option('--json', 'Read a complete project definition from stdin and print the saved JSON')
    .option('--repo <owner/repo>', 'Primary GitHub slug')
    .option('--root <path>', 'Repo / monorepo root')
    .option('--path <subdir>', 'Default cwd for agents (a monorepo subdir)')
    .option('--description <text>', 'One-line description shown on the card')
    .option('--goal <objective:measure...>', 'Replace the goals this project serves; repeatable')
    .option('--add-dir <path>', 'Bind another directory to this project; repeatable', (val: string, prev: string[]) => [...prev, val], [])
    .option('--rm-dir <path>', 'Unbind a directory from this project; repeatable', (val: string, prev: string[]) => [...prev, val], [])
    .option('--slug <owner/repo>', 'Slug for a single --add-dir whose origin cannot be read');
}

export function projectRemoveCommand(parent: Command): Command {
  return parent
    .command('remove <name>')
    .alias('rm')
    .description('Remove a project definition. Never touches the repo.')
    .option('--json', 'Machine-readable success / error');
}

export function projectEditChanges(opts: ProjectEditOptions): boolean {
  return (['repo', 'root', 'path', 'description'] as const).some((k) => opts[k] !== undefined) ||
    !!opts.goal?.length || opts.addDir.length > 0 || opts.rmDir.length > 0 || !!opts.slug;
}

export function editProject(name: string, opts: ProjectEditOptions, chalk: ChalkInstance, out: Print, err: Print): number {
  const fields = (['repo', 'root', 'path', 'description'] as const).filter((k) => opts[k] !== undefined);
  const def = loadProjectDef(name);
  if (!def) {
    err(chalk.red(`No project named "${name}". List them: agents projects list`));
    return 1;
  }
  if (opts.slug && opts.addDir.length !== 1) {
    err(chalk.red('--slug names a single --add-dir; pass exactly one --add-dir with it.'));
    return 1;
  }
  if (opts.repo !== undefined) def.repo = opts.repo;
  if (opts.root !== undefined) def.root = opts.root;
  if (opts.description !== undefined) def.description = opts.description;
  if (opts.goal?.length) def.goals = opts.goal.map(parseGoalFlag);
  if (opts.path !== undefined) {
    const base = (opts.root ?? def.root ?? '').replace(/\/$/, '');
    if (!base) {
      err(chalk.red(`"${def.name}" has no root, so --path has nothing to resolve against.`));
      err(chalk.gray(`  Set one first: agents projects edit ${def.name} --root <path> --path ${opts.path}`));
      return 1;
    }
    def.defaultPath = `${base}/${opts.path.replace(/^\//, '')}`;
  }

  const removed: string[] = [];
  for (const d of opts.rmDir) {
    const target = path.resolve(expandLocalHome(d));
    const before = def.repos?.length ?? 0;
    def.repos = (def.repos ?? []).filter(
      (r) => !r.path || path.resolve(expandLocalHome(r.path)) !== target,
    );
    if ((def.repos.length ?? 0) === before) {
      err(chalk.red(`"${def.name}" does not bind ${target} — nothing to remove.`));
      return 1;
    }
    removed.push(target);
  }
  const added: ProjectRepo[] = [];
  for (const d of opts.addDir) {
    const r = projectRepoFromDir(d, opts.slug);
    if (!r.ok) {
      err(chalk.red(r.error));
      return 1;
    }
    const target = path.resolve(expandLocalHome(r.repo.path!));
    const dup = (def.repos ?? []).some(
      (x) => x.path && path.resolve(expandLocalHome(x.path)) === target,
    );
    if (dup) {
      err(chalk.red(`"${def.name}" already binds ${target}.`));
      return 1;
    }
    def.repos = [...(def.repos ?? []), r.repo];
    added.push(r.repo);
  }
  if (def.repos?.length === 0) delete def.repos;

  writeProjectDef(def);
  out(chalk.green(`Updated ${def.name}`));
  for (const f of fields) out(chalk.gray(`  ${f}  ${f === 'path' ? def.defaultPath : def[f]}`));
  if (opts.goal?.length) out(chalk.gray(`  goals  ${def.goals?.map((g) => g.objective).join(' · ')}`));
  for (const r of removed) out(chalk.gray(`  - dir  ${toHomeRelative(r)}`));
  for (const r of added) out(chalk.gray(`  + dir  ${r.path}  ·  ${r.slug}`));
  return 0;
}

export function removeProject(name: string, json: boolean, chalk: ChalkInstance, out: Print, err: Print): number {
  if (!isSafeProjectName(name)) {
    if (json) out(JSON.stringify({ ok: false, name, error: `Invalid project name: "${name}"` }));
    else err(chalk.red(`Invalid project name: "${name}"`));
    return 1;
  }
  const removed = removeProjectDef(name);
  if (json) {
    out(JSON.stringify(removed
      ? { ok: true, name, removed: true }
      : { ok: false, name, error: `No project named "${name}"` }
    ));
  } else if (removed) {
    out(chalk.green(`Removed project "${name}"`));
  } else {
    err(chalk.red(`No project named "${name}".`));
  }
  return removed ? 0 : 1;
}

export function runProjectWrite(argv: string[], chalk: ChalkInstance, out: Print, err: Print): number | 'handover' {
  let result: number | 'handover' = 'handover';
  const program = new Command().exitOverride().configureOutput({ writeOut: () => {}, writeErr: () => {} });
  projectEditCommand(program).action((name: string, opts: ProjectEditOptions) => {
    if (opts.json || !projectEditChanges(opts) || opts.addDir.length > 0 && !opts.slug) return;
    if (opts.addDir.some((d) => !fs.existsSync(path.resolve(expandLocalHome(d))))) return;
    result = editProject(name, opts, chalk, out, err);
  });
  projectRemoveCommand(program).action((name: string, opts: { json?: boolean }) => {
    result = removeProject(name, !!opts.json, chalk, out, err);
  });
  program.parse(argv, { from: 'user' });
  return result;
}
