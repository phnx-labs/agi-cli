import { describe, it, expect, afterEach } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const repoRoot = process.cwd();
const entry = path.join(repoRoot, 'src', 'index.ts');

function writeFile(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function run(home: string, args: string[]) {
  return spawnSync('bun', [entry, ...args], {
    cwd: repoRoot,
    env: {
      ...process.env,
      HOME: home,
      AGENTS_SKIP_MIGRATION: '1',
      AGENTS_NO_AUTOPULL: '1',
      AGENTS_CLI_DISABLE_AUTO_UPDATE: '1',
    },
    encoding: 'utf-8',
  });
}

describe('agents setup tools declared CLIs', () => {
  const homes: string[] = [];
  afterEach(() => {
    while (homes.length > 0) fs.rmSync(homes.pop()!, { recursive: true, force: true });
  });

  it('prints the script it would run and refuses to run it without --yes', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-tools-'));
    homes.push(home);
    fs.mkdirSync(path.join(home, '.agents', '.system', '.git'), { recursive: true });
    const sentinel = path.join(home, 'ran');
    writeFile(
      path.join(home, '.agents', 'clis', 'samplecli.yaml'),
      [
        'name: samplecli',
        'check: samplecli-not-installed',
        'install:',
        '  - script: https://example.com/install-samplecli.sh',
        '',
      ].join('\n'),
    );

    const dry = run(home, ['setup', 'tools', '--tool', 'samplecli', '--dry-run']);
    expect(dry.stdout).toContain('https://example.com/install-samplecli.sh');
    expect(dry.stdout).toContain('[dry-run]');
    expect(fs.existsSync(sentinel)).toBe(false);

    const refused = run(home, ['setup', 'tools', '--tool', 'samplecli']);
    const text = `${refused.stdout}\n${refused.stderr}`;
    expect(refused.status).toBe(1);
    expect(text).toMatch(/--yes/);
    expect(fs.existsSync(sentinel)).toBe(false);

    const json = run(home, ['setup', 'tools', '--tool', 'samplecli', '--json']);
    expect(json.status).toBe(1);
    expect(JSON.parse(json.stdout)).toEqual([
      { kind: 'declared-cli', cli: 'samplecli', state: 'failed', error: 'confirmation required' },
    ]);
    expect(json.stderr).toContain('https://example.com/install-samplecli.sh');
  });
});
