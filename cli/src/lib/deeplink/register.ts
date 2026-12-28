import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { getAgentsBinPath } from '../cli-entry.js';

export const AGENTS_URL_SCHEME = 'agents';
const MAC_BUNDLE_ID = 'dev.agents.urlhandler';
const LINUX_DESKTOP_FILE = 'agents-url-handler.desktop';
const MAC_APP_NAME = 'AgentsURLHandler.app';

interface SchemeStatus {
  registered: boolean;
  platform: NodeJS.Platform;
  detail: string;
}


export function shQuote(p: string): string {
  return `'${p.replace(/'/g, `'\\''`)}'`;
}

function resolveAgentsInvocation(platform: NodeJS.Platform = os.platform()): string {
  const onPath = whichAgents(platform);
  if (onPath) return platform === 'win32' ? `"${onPath}"` : shQuote(onPath);
  const entry = getAgentsBinPath();
  if (platform === 'win32') return `"${process.execPath}" "${entry}"`;
  return `${shQuote(process.execPath)} ${shQuote(entry)}`;
}

function whichAgents(platform: NodeJS.Platform): string | null {
  try {
    const cmd = platform === 'win32' ? 'where' : 'which';
    const out = execFileSync(cmd, ['agents'], { encoding: 'utf8' }).trim();
    const first = out.split(/\r?\n/)[0]?.trim();
    return first && fs.existsSync(first) ? first : null;
  } catch {
    return null;
  }
}


export function linuxDesktopEntry(invocation: string): string {
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=Agents URL Handler',
    'Comment=Resume an agents session from an agents:// deep link',
    `Exec=${invocation} _callback %u`,
    'Terminal=false',
    'NoDisplay=true',
    'MimeType=x-scheme-handler/agents;',
    '',
  ].join('\n');
}

export function macAppleScriptSource(invocation: string): string {
  const literal = invocation.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return [
    'on open location this_URL',
    `\tdo shell script "${literal} _callback " & quoted form of this_URL`,
    'end open location',
  ].join('\n');
}

export function macPlistBuddyCommands(plistPath: string): string[][] {
  const b = ['/usr/libexec/PlistBuddy', '-c'];
  return [
    [...b, 'Add :CFBundleIdentifier string ' + MAC_BUNDLE_ID, plistPath],
    [...b, 'Add :CFBundleURLTypes array', plistPath],
    [...b, 'Add :CFBundleURLTypes:0 dict', plistPath],
    [...b, 'Add :CFBundleURLTypes:0:CFBundleURLName string ' + MAC_BUNDLE_ID, plistPath],
    [...b, 'Add :CFBundleURLTypes:0:CFBundleURLSchemes array', plistPath],
    [...b, `Add :CFBundleURLTypes:0:CFBundleURLSchemes:0 string ${AGENTS_URL_SCHEME}`, plistPath],
  ];
}

export function windowsRegistryCommands(invocation: string): string[][] {
  const base = 'HKCU\\Software\\Classes\\agents';
  return [
    ['add', base, '/ve', '/d', 'URL:agents Protocol', '/f'],
    ['add', base, '/v', 'URL Protocol', '/d', '', '/f'],
    ['add', `${base}\\shell\\open\\command`, '/ve', '/d', `${invocation} _callback "%1"`, '/f'],
  ];
}


export function linuxDesktopPath(home = os.homedir()): string {
  return path.join(home, '.local', 'share', 'applications', LINUX_DESKTOP_FILE);
}

function macAppPath(home = os.homedir()): string {
  return path.join(home, 'Applications', MAC_APP_NAME);
}


export function agentsUrlSchemeStatus(platform: NodeJS.Platform = os.platform(), home = os.homedir()): SchemeStatus {
  if (platform === 'linux') {
    const p = linuxDesktopPath(home);
    return fs.existsSync(p)
      ? { registered: true, platform, detail: `handler: ${p}` }
      : { registered: false, platform, detail: `no handler (${p}) — run: agents setup` };
  }
  if (platform === 'darwin') {
    const p = macAppPath(home);
    return fs.existsSync(p)
      ? { registered: true, platform, detail: `handler: ${p}` }
      : { registered: false, platform, detail: `no handler (${p}) — run: agents setup` };
  }
  if (platform === 'win32') {
    const ok = windowsSchemeRegistered();
    return ok
      ? { registered: true, platform, detail: 'handler: HKCU\\Software\\Classes\\agents' }
      : { registered: false, platform, detail: 'no handler — run: agents setup' };
  }
  return { registered: false, platform, detail: `unsupported platform: ${platform}` };
}

function windowsSchemeRegistered(): boolean {
  try {
    execFileSync('reg', ['query', 'HKCU\\Software\\Classes\\agents\\shell\\open\\command'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

export function foreignUrlSchemeHandler(platform: NodeJS.Platform = os.platform()): string | null {
  if (platform === 'linux') {
    const handler = query('xdg-mime', ['query', 'default', `x-scheme-handler/${AGENTS_URL_SCHEME}`]);
    return handler && handler !== LINUX_DESKTOP_FILE ? handler : null;
  }
  if (platform === 'darwin') {
    const app = query('osascript', ['-l', 'JavaScript', '-e', MAC_HANDLER_QUERY]);
    return app && path.basename(app) !== MAC_APP_NAME ? app : null;
  }
  return null;
}

const MAC_HANDLER_QUERY = [
  'ObjC.import("AppKit")',
  `var app = $.NSWorkspace.sharedWorkspace.URLForApplicationToOpenURL($.NSURL.URLWithString("${AGENTS_URL_SCHEME}://x"))`,
  'app.isNil() ? "" : ObjC.unwrap(app.path)',
].join(';');

function query(cmd: string, args: string[]): string {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

interface RegisterOptions {
  platform?: NodeJS.Platform;
  home?: string;
  ifMissing?: boolean;
}

export function registerAgentsUrlScheme(opts: RegisterOptions = {}): SchemeStatus {
  const platform = opts.platform ?? os.platform();
  const home = opts.home ?? os.homedir();
  if (opts.ifMissing) {
    const status = agentsUrlSchemeStatus(platform, home);
    if (status.registered) return status;
    const other = foreignUrlSchemeHandler(platform);
    if (other) return { registered: false, platform, detail: `left alone, ${other} already handles agents:// links` };
  }
  try {
    if (platform === 'linux') return registerLinux(home);
    if (platform === 'darwin') return registerMac(home);
    if (platform === 'win32') return registerWindows(platform);
    return { registered: false, platform, detail: `unsupported platform: ${platform}` };
  } catch (err) {
    return { registered: false, platform, detail: `registration failed: ${(err as Error).message}` };
  }
}

export function unregisterAgentsUrlScheme(opts: { platform?: NodeJS.Platform; home?: string } = {}): SchemeStatus {
  const platform = opts.platform ?? os.platform();
  const home = opts.home ?? os.homedir();
  try {
    if (platform === 'linux') {
      fs.rmSync(linuxDesktopPath(home), { force: true });
      run('update-desktop-database', [path.dirname(linuxDesktopPath(home))], true);
      return { registered: false, platform, detail: 'handler removed' };
    }
    if (platform === 'darwin') {
      fs.rmSync(macAppPath(home), { recursive: true, force: true });
      return { registered: false, platform, detail: 'handler removed' };
    }
    if (platform === 'win32') {
      run('reg', ['delete', 'HKCU\\Software\\Classes\\agents', '/f'], true);
      return { registered: false, platform, detail: 'handler removed' };
    }
    return { registered: false, platform, detail: `unsupported platform: ${platform}` };
  } catch (err) {
    return { registered: agentsUrlSchemeStatus(platform, home).registered, platform, detail: `removal failed: ${(err as Error).message}` };
  }
}

function registerLinux(home: string): SchemeStatus {
  const invocation = resolveAgentsInvocation('linux');
  const dest = linuxDesktopPath(home);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, linuxDesktopEntry(invocation), 'utf8');
  run('xdg-mime', ['default', LINUX_DESKTOP_FILE, 'x-scheme-handler/agents'], true);
  run('update-desktop-database', [path.dirname(dest)], true);
  return { registered: true, platform: 'linux', detail: `handler: ${dest}` };
}

function registerMac(home: string): SchemeStatus {
  const invocation = resolveAgentsInvocation('darwin');
  const app = macAppPath(home);
  fs.mkdirSync(path.dirname(app), { recursive: true });
  fs.rmSync(app, { recursive: true, force: true });

  const scriptFile = path.join(os.tmpdir(), `agents-url-handler-${process.pid}.applescript`);
  fs.writeFileSync(scriptFile, macAppleScriptSource(invocation), 'utf8');
  try {
    run('osacompile', ['-o', app, scriptFile], false);
  } finally {
    fs.rmSync(scriptFile, { force: true });
  }
  const plist = path.join(app, 'Contents', 'Info.plist');
  for (const cmd of macPlistBuddyCommands(plist)) run(cmd[0], cmd.slice(1), false);
  const lsregister = '/System/Library/Frameworks/CoreServices.framework/Versions/A/Frameworks/LaunchServices.framework/Versions/A/Support/lsregister';
  run(lsregister, ['-f', app], true);
  return { registered: true, platform: 'darwin', detail: `handler: ${app}` };
}

function registerWindows(platform: NodeJS.Platform): SchemeStatus {
  const invocation = resolveAgentsInvocation('win32');
  for (const args of windowsRegistryCommands(invocation)) run('reg', args, false);
  return { registered: true, platform, detail: 'handler: HKCU\\Software\\Classes\\agents' };
}

function run(cmd: string, args: string[], optional: boolean): void {
  try {
    execFileSync(cmd, args, { stdio: 'ignore' });
  } catch (err) {
    if (!optional) throw err;
  }
}
