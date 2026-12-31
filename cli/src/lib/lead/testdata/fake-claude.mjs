import * as fs from 'node:fs';
import * as net from 'node:net';
import * as readline from 'node:readline';

const argv = process.argv.slice(2);
const log = process.env.FAKE_LEAD_LOG;
const record = (obj) => { if (log) fs.appendFileSync(log, `${JSON.stringify(obj)}\n`); };
const flag = (name) => { const i = argv.indexOf(name); return i === -1 ? undefined : argv[i + 1]; };
const resume = flag('--resume');
const sessionId = resume ?? flag('--session-id') ?? 'no-session';
record({ argv, cwd: process.cwd(), envKeys: Object.keys(process.env).sort() });
if (!resume && process.env.FAKE_LEAD_FRESH_ERROR) {
  process.stderr.write(`${process.env.FAKE_LEAD_FRESH_ERROR}\n`);
  process.exit(1);
}
if (resume && process.env.FAKE_LEAD_RESUME_ERROR) {
  await new Promise((r) => setTimeout(r, Number(process.env.FAKE_LEAD_RESUME_DELAY_MS ?? 0)));
  process.stderr.write(`${process.env.FAKE_LEAD_RESUME_ERROR}\n`);
  process.exit(1);
}

const out = (obj) => process.stdout.write(`${JSON.stringify({ ...obj, session_id: sessionId })}\n`);
const result = (text, tokens = 50_000) => out({
  type: 'result', subtype: 'success', is_error: false, result: text,
  usage: { input_tokens: 1, cache_read_input_tokens: tokens, cache_creation_input_tokens: 0, output_tokens: 10,
    iterations: [{ input_tokens: 1, cache_read_input_tokens: tokens, cache_creation_input_tokens: 0, output_tokens: 10 }] },
  modelUsage: { 'claude-sonnet-test': { contextWindow: 1_000_000 } },
});
const streamText = (text) => {
  out({ type: 'stream_event', event: { type: 'message_start' } });
  for (const piece of text.match(/[\s\S]{1,12}/g)) {
    out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: piece } } });
  }
  out({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
};
const hostCall = (req) => new Promise((resolve, reject) => {
  const socket = net.connect(process.env.FAKE_LEAD_SOCKET);
  let buf = '';
  socket.on('data', (d) => { buf += d; });
  socket.on('end', () => resolve(JSON.parse(buf.trim().split('\n')[0])));
  socket.on('error', reject);
  socket.write(`${JSON.stringify(req)}\n`);
});
const toolCall = async (id, command, run) => {
  out({ type: 'stream_event', event: { type: 'message_start' } });
  out({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } });
  const reply = await run();
  out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: false, content: reply }] } });
};

let turns = 0;
let inited = false;
let interrupted = false;
let running = false;
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'control_request' && msg.request?.subtype === 'interrupt') {
    if (running) interrupted = true;
    out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id } });
    return;
  }
  const content = msg.message.content;
  record({ input: content });
  turns++;
  if (!inited) { inited = true; out({ type: 'system', subtype: 'init', model: 'claude-sonnet-test', tools: ['Bash'] }); }
  if (content.includes('CRASH')) process.exit(3);
  if (resume && process.env.FAKE_LEAD_RESUME_SIGN_IN_FAILS) {
    await new Promise((r) => setTimeout(r, Number(process.env.FAKE_LEAD_SIGN_IN_DELAY_MS ?? 0)));
    out({ type: 'assistant', message: { content: [{ type: 'text', text: 'Failed to authenticate: OAuth session expired and could not be refreshed' }] }, error: 'authentication_failed' });
    out({ type: 'result', subtype: 'success', is_error: true, result: 'Failed to authenticate: OAuth session expired and could not be refreshed' });
    return;
  }
  if (content.includes('SLOW')) {
    interrupted = false;
    await new Promise((r) => setTimeout(r, Number(process.env.FAKE_LEAD_BOOT_MS ?? 0)));
    running = true;
    out({ type: 'stream_event', event: { type: 'message_start' } });
    for (let i = 0; i < 100 && !interrupted; i++) await new Promise((r) => setTimeout(r, 50));
    running = false;
    if (interrupted) { out({ type: 'result', subtype: 'error_during_execution', is_error: true, result: '' }); return; }
    streamText('Slow turn done.'); result('Slow turn done.');
    return;
  }
  if (content.includes('context is about to be rotated')) { streamText('- remembered: PHNX-1 goes to Claude'); result('- remembered: PHNX-1 goes to Claude'); return; }
  const stop = /STOP (\S+)/.exec(content);
  if (stop) {
    await toolCall('toolu_stop', `agents lead tool stop --session ${stop[1]}`, async () => (await hostCall({ op: 'hold-stop', session: stop[1] })).label);
    streamText('Stopping it needs your Confirm.');
    result('Stopping it needs your Confirm.');
    return;
  }
  const send = /SEND (\S+) (.+)$/m.exec(content);
  if (send) {
    await toolCall('toolu_send', `agents lead tool send --session ${send[1]} -- ${send[2]}`, async () => {
      const r = await hostCall({ op: 'resolve', session: send[1] });
      const text = `[Lead] ${send[2]}`;
      return (await hostCall({ op: 'hold', held: { action: 'send', argv: ['send', '--channel', 'session', '--to', r.id, '--text', text], sessionId: r.id, label: `Send to “${r.title}”`, detail: text } })).label;
    });
    streamText('Queued the message. Send it?');
    result('Queued the message. Send it?');
    return;
  }
  const open = /OPEN (\S+)/.exec(content);
  if (open) {
    const label = await new Promise((resolve) => {
      toolCall('toolu_open', `agents lead tool open --session ${open[1]}`, async () => {
        const r = await hostCall({ op: 'open', session: open[1] });
        resolve(r.label ?? r.message);
        return r.label ?? r.message;
      });
    });
    streamText(`Opened ${label}.`);
    result(`Opened ${label}.`);
    return;
  }
  const remember = /REMEMBER (.+)$/m.exec(content);
  if (remember) {
    let said = '';
    await toolCall('toolu_remember', `agents lead tool remember -- ${remember[1]}`, async () => {
      const r = await hostCall({ op: 'remember', note: remember[1] });
      said = r.text ?? r.message;
      return said;
    });
    streamText(said);
    result(said);
    return;
  }
  if (content.includes('BANNED')) {
    const said = 'Let me check that. Two sessions are running.\n- Fix the flaky login test: running\nOn it.';
    streamText(said);
    result(said);
    return;
  }
  if (content.includes('ROSTER')) {
    await toolCall('toolu_roster', 'agents lead tool roster', async () => (await hostCall({ op: 'roster' })).text);
    streamText('One session is running.');
    result('One session is running.');
    return;
  }
  const text = `Turn ${turns}. See PHNX-4365, GPT-4 and #3607 (not #12) for “Fix the flaky login test”.`;
  streamText(text);
  result(text, content.includes('BIG') ? 700_000 : 50_000);
});
rl.on('close', () => process.exit(0));
