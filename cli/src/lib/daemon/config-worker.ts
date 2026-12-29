import { writeSetting } from '../config-write.js';

process.once('message', ({ key, value }: { key: string; value?: string }) => {
  try {
    process.send!(writeSetting(key, value));
  } catch (error) {
    process.send!({ status: 'error', message: (error as Error).message });
  }
});
