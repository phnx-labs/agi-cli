import { Chalk } from 'chalk';
import { createsDeviceDoc, writeSetting } from '../config-write.js';
import { configKeySpec, deviceConfigMigrationPending } from '../device-config.js';
import { writeDeviceInput } from '../device-input.js';
import { runProjectWrite } from '../project-write.js';

process.once('message', async ({ key, value, cwd, target, json, color, argv }: {
  key: string; value?: string; cwd?: string; target?: string | null; json?: boolean; color?: boolean; argv?: string[];
}) => {
  const lines: string[] = [];
  const chalk = new Chalk({ level: color ? 1 : 0 });
  if (argv) {
    const errors: string[] = [];
    let code: number | 'handover' = 'handover';
    try {
      if (!deviceConfigMigrationPending()) {
        process.chdir(cwd!);
        code = runProjectWrite(argv, chalk, line => lines.push(line), line => errors.push(line));
      }
    } catch {
      code = 'handover';
    }
    return process.send!(code === 'handover' ? { status: 'handover' } : { status: 'project', output: lines.join('\n'), errors: errors.join('\n'), code });
  }
  try {
    if (deviceConfigMigrationPending() || createsDeviceDoc(key, target, value)) return process.send!({ status: 'handover' });
    if (target === undefined) return process.send!(writeSetting(key, value, cwd));
    await writeDeviceInput(configKeySpec(key), target, value, !!json, chalk, line => lines.push(line));
    process.send!({ status: 'device', output: lines.join('\n') });
  } catch (error) {
    process.send!({ status: 'error', message: (error as Error).message, output: lines.join('\n') });
  }
});
