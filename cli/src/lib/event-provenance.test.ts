import { afterEach, describe, expect, it } from 'vitest';
import { resetActorCache } from './actor.js';
import { resetEventProvenanceForTest, stampProvenance } from './event-provenance.js';
import { resolvePostIdentity } from './feed-post.js';

afterEach(() => {
  delete process.env.AGENTS_ACTOR;
  delete process.env.AGENTS_ACTOR_KIND;
  resetActorCache();
  resetEventProvenanceForTest();
});

describe('stampProvenance', () => {
  it('combines actor identity with the execution lineage env', () => {
    process.env.AGENTS_ACTOR = 'ada@example.com';
    process.env.AGENTS_ACTOR_KIND = 'human';
    resetActorCache();
    resetEventProvenanceForTest();

    const provenance = stampProvenance({
      AGENTS_SESSION_ID: 'child-session',
      AGENTS_AGENT_NAME: 'codex',
      AGENT_LAUNCH_ID: 'launch-1',
      AGENTS_PARENT_SESSION_ID: 'parent-session',
      AGENTS_PARENT_LAUNCH_ID: 'parent-launch',
      AGENTS_ORIGIN_TERMINAL_ID: 'origin-tab',
      AGENTS_ORIGIN_DEVICE: 'zion',
    });

    expect(provenance).toMatchObject({
      actor: 'ada@example.com',
      kind: 'human',
      sessionId: 'child-session',
      agent: 'codex',
      launchId: 'launch-1',
      parentSessionId: 'parent-session',
      parentLaunchId: 'parent-launch',
      originTerminalId: 'origin-tab',
      originDevice: 'zion',
    });
  });

  it('names the same session and agent a feed post does inside an OpenCode shell that inherited a Claude launch', () => {
    const env = {
      AGENT_SESSION_ID: '11111111-1111-4111-8111-111111111111',
      AGENTS_AGENT_NAME: 'claude',
      OPENCODE_SESSION_ID: 'ses_d70b9c6c2ffe5M9XEcYB5ZSRka',
    };
    const post = resolvePostIdentity({ env, listEntries: () => [], readEntry: () => undefined, startPid: 1 });
    expect(stampProvenance(env)).toMatchObject({ sessionId: post?.sessionId, agent: post?.agent });
    expect(post).toMatchObject({ sessionId: 'ses_d70b9c6c2ffe5M9XEcYB5ZSRka', agent: 'opencode' });
  });
});
