#!/usr/bin/env node
// Edits every member of every YAML file in a folder with the Blood editor and with the `yaml` package the CLI uses.
// Usage: node blood/yaml_edit_compare.mjs <yaml-edit binary> [folder of copies]   (needs cli/node_modules)
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const here = import.meta.dirname;
const yaml = createRequire(path.join(here, '../cli/package.json'))('yaml');
const [binary, folder = path.join(here, 'testdata/edit')] = process.argv.slice(2);
if (!binary) { console.error('usage: yaml_edit_compare.mjs <yaml-edit binary> [folder]'); process.exit(2); }

const VALUES = ['plain', 'needs: quoting #x', "it's", 'say "hi"', '', 'true', '12', 7, -1.5, true, null, [], {}, ['x', 'y: z'],
  { k: 'v', n: { m: [1, { q: 2 }] } }, '- dash', 'a, b', 'é', 'line\nbreak', '0x10'];
const isMap = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const members = (v, at = []) => (isMap(v) ? Object.keys(v).flatMap((k) => [[...at, k], ...members(v[k], [...at, k])]) : []);
const get = (v, at) => at.reduce((a, k) => a?.[k], v);
const put = (v, at, value) => {
  const out = structuredClone(v);
  const parent = at.slice(0, -1).reduce((a, k) => (a[k] ??= {}), out);
  if (value === undefined) delete parent[at.at(-1)]; else parent[at.at(-1)] = value;
  return out;
};
const comments = (text) => (text.match(/#[^\n]*/g) ?? []).length;

const count = {};
const add = (key) => { count[key] = (count[key] ?? 0) + 1; };
const scratch = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'yaml-edit-')), 'copy.yaml');
for (const name of fs.readdirSync(folder)) {
  const text = fs.readFileSync(path.join(folder, name), 'utf8');
  const old = yaml.parse(text);
  const edits = [[['zz'], 'new'], [['zz', 'yy'], 5]];
  for (const at of members(old)) {
    const v = get(old, at);
    edits.push([at, undefined], ...VALUES.map((value) => [at, value]));
    if (isMap(v)) edits.push([[...at, 'zz'], 'new']);
    if (Array.isArray(v)) edits.push([at, [...v, 'new']], [at, ['new', ...v]], [at, v.slice(1)], [at, v.slice(0, -1)]);
  }
  for (const [at, value] of edits) {
    const want = put(old, at, value);
    if (JSON.stringify(want) === JSON.stringify(old) || Object.keys(want).length === 0) continue;
    fs.writeFileSync(scratch, text);
    const r = spawnSync(binary, [scratch, JSON.stringify(at), ...(value === undefined ? [] : [JSON.stringify(value)])], { encoding: 'utf8' });
    if (r.status === 4) { add('refused'); continue; }
    let got;
    try { got = JSON.stringify(yaml.parse(r.stdout)); } catch { got = 'invalid YAML'; }
    if (r.status !== 0 || got !== JSON.stringify(want)) {
      add('WRONG');
      console.log(`WRONG ${name} ${JSON.stringify([at, value])}`);
      continue;
    }
    add('right');
    const doc = yaml.parseDocument(text);
    if (want[at[0]] === undefined) doc.delete(at[0]); else doc.set(at[0], want[at[0]]);
    const theirs = doc.toString({ flowCollectionPadding: false });
    if (theirs === r.stdout) add('same bytes as TypeScript');
    if (comments(theirs) < comments(r.stdout)) add('keeps a comment TypeScript drops');
    if (comments(theirs) > comments(r.stdout)) add('drops a comment TypeScript keeps');
  }
}
console.log(count);
process.exit(count.WRONG ? 1 : 0);
