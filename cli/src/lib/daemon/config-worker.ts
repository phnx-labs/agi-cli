import { writeSetting } from '../config-write.js';

process.once('message', ({ key, value, cwd }: { key: string; value?: string; cwd?: string }) => {
  try {
    process.send!(writeSetting(key, value, cwd));
  } catch (error) {
    process.send!({ status: 'error', message: (error as Error).message });
  }
});
