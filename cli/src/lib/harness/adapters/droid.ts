import type { HarnessAdapter } from '../adapter.js';
import { capEffortAtHigh } from '../models.js';

export const droidAdapter: HarnessAdapter = {
  id: 'droid',

  models: {
    reasoningFlags: (level) => (level === 'auto' ? [] : ['-r', capEffortAtHigh(level)]),
  },
};
