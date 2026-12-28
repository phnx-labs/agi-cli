import { describe, expect, it } from 'vitest';
import { DEFAULT_CF_BUNDLE, readCloudflareCreds } from './creds.js';

describe('readCloudflareCreds', () => {
  it('defaults to the `cloudflare` bundle', () => {
    expect(DEFAULT_CF_BUNDLE).toBe('cloudflare');
  });

  it('a missing bundle fails loud naming the bundle', () => {
    expect(() => readCloudflareCreds('agents-test-no-such-bundle')).toThrow(
      /'agents-test-no-such-bundle' bundle does not exist.*secrets add agents-test-no-such-bundle CLOUDFLARE_API_TOKEN/,
    );
  });
});
