import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Chalk } from 'chalk';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { editProject, removeProject, type ProjectEditOptions } from './project-write.js';

const chalk = new Chalk({ level: 0 });
let dir: string;
let projects: string;
const prior = process.env.AGENTS_PROJECTS_DIR;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-write-'));
  projects = path.join(dir, 'projects');
  fs.mkdirSync(projects);
  fs.writeFileSync(path.join(projects, 'rush.yaml'), `name: rush\nroot: /src/rush\nrepos:\n  - slug: org/infra\n    path: ${dir}/infra\n`);
  fs.writeFileSync(path.join(projects, 'atlas.yaml'), 'name: atlas\n');
  fs.mkdirSync(path.join(dir, 'infra'));
  process.env.AGENTS_PROJECTS_DIR = projects;
});

afterEach(() => {
  if (prior === undefined) delete process.env.AGENTS_PROJECTS_DIR;
  else process.env.AGENTS_PROJECTS_DIR = prior;
  fs.rmSync(dir, { recursive: true, force: true });
});

function edit(name: string, opts: Partial<ProjectEditOptions>) {
  const out: string[] = [];
  const err: string[] = [];
  const before = fs.readdirSync(projects).map((f) => fs.readFileSync(path.join(projects, f), 'utf-8'));
  const code = editProject(name, { addDir: [], rmDir: [], ...opts }, chalk, (l) => out.push(l), (l) => err.push(l));
  const after = fs.readdirSync(projects).map((f) => fs.readFileSync(path.join(projects, f), 'utf-8'));
  return { code, out, err, unchanged: JSON.stringify(before) === JSON.stringify(after) };
}

describe('editProject refuses an edit it cannot make and writes nothing', () => {
  it('refuses --path when the project has no root', () => {
    expect(edit('atlas', { path: 'web' })).toEqual({
      code: 1, out: [], unchanged: true,
      err: ['"atlas" has no root, so --path has nothing to resolve against.', '  Set one first: agents projects edit atlas --root <path> --path web'],
    });
  });

  it('refuses --slug without exactly one --add-dir', () => {
    expect(edit('rush', { slug: 'org/x', addDir: [path.join(dir, 'infra'), dir] })).toEqual({
      code: 1, out: [], unchanged: true, err: ['--slug names a single --add-dir; pass exactly one --add-dir with it.'],
    });
  });

  it('refuses to unbind a directory the project does not bind', () => {
    expect(edit('rush', { rmDir: [path.join(dir, 'other')] })).toEqual({
      code: 1, out: [], unchanged: true, err: [`"rush" does not bind ${path.join(dir, 'other')} — nothing to remove.`],
    });
  });

  it('refuses to bind a directory twice', () => {
    expect(edit('rush', { addDir: [path.join(dir, 'infra')], slug: 'org/infra' })).toEqual({
      code: 1, out: [], unchanged: true, err: [`"rush" already binds ${path.join(dir, 'infra')}.`],
    });
  });
});

describe('removeProject', () => {
  it('refuses an invalid name in both output forms and removes nothing', () => {
    const out: string[] = [];
    const err: string[] = [];
    expect(removeProject('../rush', true, chalk, (l) => out.push(l), (l) => err.push(l))).toBe(1);
    expect(removeProject('../rush', false, chalk, (l) => out.push(l), (l) => err.push(l))).toBe(1);
    expect(out).toEqual(['{"ok":false,"name":"../rush","error":"Invalid project name: \\"../rush\\""}']);
    expect(err).toEqual(['Invalid project name: "../rush"']);
    expect(fs.readdirSync(projects).sort()).toEqual(['atlas.yaml', 'rush.yaml']);
  });
});
