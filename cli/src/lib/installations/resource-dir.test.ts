import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ensureSharedResourceDir } from './resource-dir.js';

let tmp: string;
let realHome: string;
let home: string;
const savedRealHome = process.env.AGENTS_REAL_HOME;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'resource-dir-'));
  realHome = path.join(tmp, 'real');
  home = path.join(tmp, 'version-home');
  fs.mkdirSync(realHome, { recursive: true });
  process.env.AGENTS_REAL_HOME = realHome;
});

afterEach(() => {
  if (savedRealHome === undefined) delete process.env.AGENTS_REAL_HOME;
  else process.env.AGENTS_REAL_HOME = savedRealHome;
  fs.rmSync(tmp, { recursive: true, force: true });
});

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

describe('ensureSharedResourceDir', () => {
  it('links a managed home to the real ~/.gemini/config and keeps both sides of the data', () => {
    write(path.join(realHome, '.gemini/config/hooks.json'), '{"orca-status":{}}');
    write(path.join(realHome, '.gemini/config/skills/shared/SKILL.md'), 'real');
    write(path.join(home, '.gemini/config/skills/shared/SKILL.md'), 'stale copy');
    write(path.join(home, '.gemini/config/agents/reviewer.md'), 'only here');

    ensureSharedResourceDir('antigravity', home);

    const local = path.join(home, '.gemini/config');
    expect(fs.lstatSync(local).isSymbolicLink()).toBe(true);
    expect(fs.realpathSync(local)).toBe(fs.realpathSync(path.join(realHome, '.gemini/config')));
    expect(fs.readFileSync(path.join(realHome, '.gemini/config/hooks.json'), 'utf-8')).toBe('{"orca-status":{}}');
    expect(fs.readFileSync(path.join(realHome, '.gemini/config/skills/shared/SKILL.md'), 'utf-8')).toBe('real');
    expect(fs.readFileSync(path.join(realHome, '.gemini/config/agents/reviewer.md'), 'utf-8')).toBe('only here');
  });

  it('removes what older releases wrote into antigravity-cli and keeps auth and settings', () => {
    const cfg = path.join(home, '.gemini/antigravity-cli');
    write(path.join(cfg, 'antigravity-oauth-token'), 'token');
    write(path.join(cfg, 'AGENTS.md'), 'rules');
    write(path.join(cfg, 'skills/x/SKILL.md'), 'x');
    write(path.join(cfg, 'commands/c.md'), 'c');
    write(path.join(cfg, 'settings.json'), JSON.stringify({ hooks: { before_tool_call: [] }, enabledPlugins: {}, model: 'keep' }));

    ensureSharedResourceDir('antigravity', home);

    expect(fs.readFileSync(path.join(cfg, 'antigravity-oauth-token'), 'utf-8')).toBe('token');
    const shared = path.join(realHome, '.gemini/config');
    expect(fs.readFileSync(path.join(shared, 'AGENTS.md'), 'utf-8')).toBe('rules');
    expect(fs.readFileSync(path.join(shared, 'skills/x/SKILL.md'), 'utf-8')).toBe('x');
    expect(fs.readFileSync(path.join(shared, 'commands/c.md'), 'utf-8')).toBe('c');
    expect(fs.existsSync(path.join(cfg, 'AGENTS.md'))).toBe(false);
    expect(fs.existsSync(path.join(cfg, 'skills'))).toBe(false);
    expect(fs.existsSync(path.join(cfg, 'commands'))).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(cfg, 'settings.json'), 'utf-8'))).toEqual({ model: 'keep' });
  });

  it('keeps the shared copy when both sides have an entry, and never moves through a linked legacy dir', () => {
    const cfg = path.join(home, '.gemini/antigravity-cli');
    const central = path.join(tmp, 'central-skills');
    write(path.join(central, 'mine/SKILL.md'), 'central');
    write(path.join(realHome, '.gemini/config/skills/keep/SKILL.md'), 'shared');
    write(path.join(cfg, 'skills/keep/SKILL.md'), 'legacy');
    write(path.join(realHome, '.gemini/config/AGENTS.md'), 'current');
    write(path.join(cfg, 'AGENTS.md'), 'old');
    fs.symlinkSync(central, path.join(cfg, 'commands'));

    ensureSharedResourceDir('antigravity', home);

    expect(fs.readFileSync(path.join(realHome, '.gemini/config/skills/keep/SKILL.md'), 'utf-8')).toBe('shared');
    expect(fs.readFileSync(path.join(realHome, '.gemini/config/AGENTS.md'), 'utf-8')).toBe('current');
    expect(fs.readFileSync(path.join(central, 'mine/SKILL.md'), 'utf-8')).toBe('central');
    expect(fs.existsSync(path.join(cfg, 'commands'))).toBe(false);
    expect(fs.existsSync(path.join(realHome, '.gemini/config/commands'))).toBe(false);
  });

  it('is idempotent and repoints a link that names another directory', () => {
    ensureSharedResourceDir('antigravity', home);
    ensureSharedResourceDir('antigravity', home);
    const local = path.join(home, '.gemini/config');
    fs.unlinkSync(local);
    fs.symlinkSync(path.join(tmp, 'elsewhere'), local);

    ensureSharedResourceDir('antigravity', home);
    expect(fs.realpathSync(local)).toBe(fs.realpathSync(path.join(realHome, '.gemini/config')));
  });

  it('leaves the real directory alone when a home reaches it through a linked .gemini', () => {
    write(path.join(realHome, '.gemini/config/hooks.json'), '{}');
    fs.mkdirSync(home, { recursive: true });
    fs.symlinkSync(path.join(realHome, '.gemini'), path.join(home, '.gemini'));

    ensureSharedResourceDir('antigravity', home);
    expect(fs.lstatSync(path.join(realHome, '.gemini/config')).isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(realHome, '.gemini/config/hooks.json'), 'utf-8')).toBe('{}');
  });

  it('does nothing for a harness without a machine-wide resource dir', () => {
    ensureSharedResourceDir('claude', home);
    expect(fs.existsSync(home)).toBe(false);
  });
});
