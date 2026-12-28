import * as fs from 'fs';
import * as path from 'path';
import { getTrashFilesDir } from './state.js';

export function moveFileToTrash(file: string): string {
  const dir = getTrashFilesDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const ext = path.extname(file);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = path.join(dir, `${path.basename(file, ext)}-${stamp}${ext}`);
  fs.renameSync(file, dest);
  return dest;
}
