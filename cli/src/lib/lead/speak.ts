import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { configKeySpec, getConfigValue } from '../device-config.js';
import { stripMarks, type LeadEvent } from './events.js';

export const VOICE_MODEL = 'eleven_turbo_v2_5';
export const VOICE_ID = 'JBFqnCBsd6RMkjVDRZzb';
export const VOICE_KEY = 'ELEVENLABS_API_KEY';
const ELEVENLABS_URL = 'https://api.elevenlabs.io';
const SYNTH_TIMEOUT_MS = 20_000;
const PLAY_TIMEOUT_MS = 60_000;

const BOUNDARY = /[.!?…]+["”’')\]]*(?=\s)|\n+/g;
const ABBREVIATION = /(?:^|\s)(?:e\.g|i\.e|etc|vs|approx|Mr|Mrs|Ms|Dr|St|No)\.$/i;
const LIST_MARKER = /^\W*(?:\d+|[a-z])[.)]$/i;

function count(text: string, mark: string): number {
  return text.replace(/`[^`\n]*`/g, '').split(mark).length - 1;
}

function insideMark(before: string, boundary: string): boolean {
  if (count(before, '==') % 2 === 1) return true;
  if (count(before, '!!') % 2 === 0) return false;
  return !boundary.startsWith('!!') || !/[.!?…]/.test(boundary.slice(2));
}

export class SentenceSplitter {
  private buf = '';

  push(delta: string): string[] {
    return this.pushRaw(delta).map((s) => s.trim()).filter(Boolean);
  }

  flush(): string[] {
    return this.flushRaw().map((s) => s.trim()).filter(Boolean);
  }

  pushRaw(delta: string): string[] {
    this.buf += delta;
    const out: string[] = [];
    let from = 0;
    BOUNDARY.lastIndex = 0;
    for (let m = BOUNDARY.exec(this.buf); m; m = BOUNDARY.exec(this.buf)) {
      const end = m.index + m[0].length;
      const candidate = this.buf.slice(from, end).trim();
      if (!m[0].startsWith('\n') && (ABBREVIATION.test(candidate) || LIST_MARKER.test(candidate) || insideMark(this.buf.slice(from, m.index), m[0]))) continue;
      out.push(this.buf.slice(from, end));
      from = end;
    }
    this.buf = this.buf.slice(from);
    return out;
  }

  flushRaw(): string[] {
    const rest = this.buf;
    this.buf = '';
    return rest ? [rest] : [];
  }
}

export const EMPTY_REPLY = 'Okay.';
const QUOTE_CLOSE: Record<string, string> = { '“': '”', '"': '"', '`': '`' };
const LEAD_IN_END = /^(?:\s*:|\s*[—–]|\s+-)\s*/;

function phraseRegex(phrase: string): RegExp {
  const words = phrase.trim().split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/['‘’ʼ]/g, "['‘’ʼ]"));
  return new RegExp(`(?<![\\p{L}\\p{N}'’])${words.join('\\s+')}(?![\\p{L}\\p{N}'’])`, 'iu');
}

export function maskQuotes(text: string, open: string | null = null): { masked: string; open: string | null } {
  let masked = '';
  let prev = '';
  for (const ch of text) {
    if (ch === '\n') {
      open = null;
      masked += ch;
    } else if (open === null) {
      if (QUOTE_CLOSE[ch] && !(ch === '"' && /\d/.test(prev))) open = QUOTE_CLOSE[ch];
      masked += ch;
    } else if (ch === open) {
      open = null;
      masked += ch;
    } else masked += ch.length === 1 ? '_' : '__';
    prev = ch;
  }
  return { masked, open };
}

function firstHit(text: string, phrases: readonly string[], open: string | null): { index: number; end: number } | undefined {
  const { masked } = maskQuotes(text, open);
  let best: { index: number; end: number } | undefined;
  for (const p of phrases) {
    if (!p.trim()) continue;
    const m = phraseRegex(p).exec(masked);
    if (m && (!best || m.index < best.index)) best = { index: m.index, end: m.index + m[0].length };
  }
  return best;
}

export function cleanSentence(segment: string, phrases: readonly string[], open: string | null = null): string | null {
  let text = segment;
  for (let hit = firstHit(text, phrases, open); hit; hit = firstHit(text, phrases, open)) {
    const lead = /^\s*/.exec(text)![0];
    const after = hit.index === lead.length ? LEAD_IN_END.exec(text.slice(hit.end)) : null;
    const rest = after ? text.slice(hit.end + after[0].length) : '';
    if (!after || !/[\p{L}\p{N}]/u.test(rest)) return null;
    text = `${lead}${rest.charAt(0).toUpperCase()}${rest.slice(1)}`;
  }
  return text;
}

class SentenceCleaner {
  private open: string | null = null;

  constructor(private readonly phrases: readonly string[]) {}

  clean(segment: string): string | null {
    const out = cleanSentence(segment, this.phrases, this.open);
    this.open = maskQuotes(segment, this.open).open;
    return out;
  }
}

export function stripBanned(text: string, phrases: readonly string[]): string {
  const splitter = new SentenceSplitter();
  const cleaner = new SentenceCleaner(phrases);
  const segments = [...splitter.pushRaw(text), ...splitter.flushRaw()];
  const cleaned = segments.map((s) => cleaner.clean(s));
  if (cleaned.every((c, i) => c === segments[i])) return text;
  const kept = cleaned.filter((c): c is string => c !== null).join('').replace(/(^|\n)[ \t]+/g, '$1').replace(/\n{3,}/g, '\n\n').trim();
  return kept || EMPTY_REPLY;
}

export class BannedPhraseFilter {
  private readonly splitter = new SentenceSplitter();
  private cleaner: SentenceCleaner;
  private kept = false;
  private dropped = false;

  constructor(private readonly phrases: readonly string[], private readonly out: (e: LeadEvent) => void) {
    this.cleaner = new SentenceCleaner(phrases);
  }

  readonly emit = (e: LeadEvent): void => {
    if (e.type === 'text') { this.send(this.splitter.pushRaw(e.delta)); return; }
    this.flush();
    if (e.type === 'done' && this.dropped && !this.kept) this.out({ type: 'text', delta: EMPTY_REPLY });
    if (e.type !== 'status') { this.kept = false; this.dropped = false; this.cleaner = new SentenceCleaner(this.phrases); }
    this.out(e);
  };

  flush(): void {
    this.send(this.splitter.flushRaw());
  }

  private send(segments: string[]): void {
    const cleaned = segments.map((s) => this.cleaner.clean(s));
    if (cleaned.some((c) => c === null)) this.dropped = true;
    const delta = cleaned.filter((c): c is string => c !== null).join('');
    if (/[\p{L}\p{N}]/u.test(delta)) this.kept = true;
    if (delta) this.out({ type: 'text', delta });
  }
}

export function speakable(sentence: string): string | null {
  const text = stripMarks(sentence).split(/(`[^`\n]*`)/).map((part, i) => (i % 2 ? part : part.replace(/==|!!/g, ' '))).join('')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/[*_>|~]+|#+(?!\d)/g, ' ')
    .replace(/^\s*[-•]\s+/, '')
    .replace(/\s+/g, ' ')
    .trim();
  return /[\p{L}\p{N}]/u.test(text) ? text : null;
}

export function playerArgv(file: string, platform: NodeJS.Platform = process.platform): string[] {
  return platform === 'darwin' ? ['afplay', file] : ['ffplay', '-nodisp', '-autoexit', '-loglevel', 'quiet', file];
}

export function voiceBundle(): string {
  const value = getConfigValue('lead.voice.bundle').value;
  return typeof value === 'string' && value.length > 0 ? value : String(configKeySpec('lead.voice.bundle').defaultValue);
}

async function readVoiceKey(bundle: string): Promise<string> {
  const [{ readAndResolveBundleEnv }, { resolveSecretsContextForRun }] = await Promise.all([
    import('../secrets-client.js'),
    import('../secrets-policy.js'),
  ]);
  const { env } = await readAndResolveBundleEnv(bundle, { caller: 'agents lead ask --speak', keys: [VOICE_KEY] }, await resolveSecretsContextForRun());
  const key = env[VOICE_KEY];
  if (!key) throw new Error(`secrets bundle '${bundle}' has no ${VOICE_KEY}`);
  return key;
}

export interface SpeakerOptions {
  apiKey: Promise<string>;
  baseUrl?: string;
  player?: (file: string) => string[];
  onError?: (line: string) => void;
}

export class LeadSpeaker {
  private readonly splitter = new SentenceSplitter();
  private readonly dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-lead-speak-'));
  private chain: Promise<void> = Promise.resolve();
  private clips = 0;
  private sawText = false;
  private dead = false;

  constructor(private readonly opts: SpeakerOptions) {
    opts.apiKey.catch((err) => this.fail(err));
  }

  static start(): LeadSpeaker | null {
    try {
      return new LeadSpeaker({ apiKey: readVoiceKey(voiceBundle()) });
    } catch (err) {
      process.stderr.write(`voice: ${err instanceof Error ? err.message : String(err)}; the reply is not spoken.\n`);
      return null;
    }
  }

  onEvent(e: LeadEvent): void {
    if (e.type === 'text') {
      this.sawText = true;
      for (const s of this.splitter.push(e.delta)) this.say(s);
    } else if (e.type === 'done') {
      const rest = this.sawText ? this.splitter.flush() : [...this.splitter.push(e.text), ...this.splitter.flush()];
      for (const s of rest) this.say(s);
    } else if (e.type === 'error') {
      for (const s of this.splitter.flush()) this.say(s);
    }
  }

  async drain(): Promise<void> {
    await this.chain;
    fs.rmSync(this.dir, { recursive: true, force: true });
  }

  private fail(err: unknown): void {
    if (this.dead) return;
    this.dead = true;
    (this.opts.onError ?? ((line) => process.stderr.write(`${line}\n`)))(`voice: ${err instanceof Error ? err.message : String(err)}; the reply is not spoken.`);
  }

  private say(sentence: string): void {
    const text = speakable(sentence);
    if (!text || this.dead) return;
    const file = path.join(this.dir, `${String(++this.clips).padStart(3, '0')}.mp3`);
    const audio = this.synthesize(text, file);
    audio.catch(() => {});
    this.chain = this.chain.then(async () => {
      if (this.dead) return;
      try {
        await audio;
        await this.play(file);
      } catch (err) {
        this.fail(err);
      } finally {
        fs.rmSync(file, { force: true });
      }
    });
  }

  private async synthesize(text: string, file: string): Promise<void> {
    const key = await this.opts.apiKey;
    const url = `${this.opts.baseUrl ?? ELEVENLABS_URL}/v1/text-to-speech/${VOICE_ID}?output_format=mp3_44100_128`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'xi-api-key': key, 'content-type': 'application/json', accept: 'audio/mpeg' },
      body: JSON.stringify({ text, model_id: VOICE_MODEL }),
      signal: AbortSignal.timeout(SYNTH_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`ElevenLabs answered HTTP ${res.status}`);
    fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()), { mode: 0o600 });
  }

  private play(file: string): Promise<void> {
    const [command, ...args] = (this.opts.player ?? playerArgv)(file);
    return new Promise((resolve, reject) => {
      const child = spawn(command, args, { stdio: 'ignore' });
      const timer = setTimeout(() => child.kill('SIGKILL'), PLAY_TIMEOUT_MS);
      child.on('error', (err) => { clearTimeout(timer); reject((err as NodeJS.ErrnoException).code === 'ENOENT' ? new Error(`${command} is not installed`) : err); });
      child.on('exit', (code, signal) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error(signal === 'SIGKILL' ? `${command} did not finish within ${PLAY_TIMEOUT_MS / 1000}s` : `${command} exited ${code}`));
      });
    });
  }
}
