import { Chalk } from 'chalk';
import { createsDeviceDoc, writeSetting } from '../config-write.js';
import { configKeySpec, deviceConfigMigrationPending } from '../device-config.js';
import { writeDeviceInput } from '../device-input.js';

process.once('message', async ({ key, value, cwd, target, json, color }: {
  key: string; value?: string; cwd?: string; target?: string | null; json?: boolean; color?: boolean;
}) => {
  const lines: string[] = [];
  try {
    if (deviceConfigMigrationPending() || createsDeviceDoc(key, target, value)) return process.send!({ status: 'handover' });
    if (target === undefined) return process.send!(writeSetting(key, value, cwd));
    await writeDeviceInput(configKeySpec(key), target, value, !!json, new Chalk({ level: color ? 1 : 0 }), line => lines.push(line));
    process.send!({ status: 'device', output: lines.join('\n') });
  } catch (error) {
    process.send!({ status: 'error', message: (error as Error).message, output: lines.join('\n') });
  }
});
