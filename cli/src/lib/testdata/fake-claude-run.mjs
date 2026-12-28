const emit = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
emit({ type: 'system', subtype: 'init', session_id: 's-1' });
if (process.env.FAKE_CLAUDE_SIGN_IN === 'fails') {
  const text = 'Failed to authenticate: OAuth session expired and could not be refreshed';
  emit({ type: 'assistant', message: { content: [{ type: 'text', text }] }, error: 'authentication_failed' });
  emit({ type: 'result', subtype: 'success', is_error: true, result: text, terminal_reason: 'completed' });
} else {
  emit({ type: 'result', subtype: 'success', is_error: false, result: 'ok' });
}
process.exit(0);
