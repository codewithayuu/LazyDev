import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';

/**
 * Atomically writes UTF-8 text to `filePath` via a sibling temp file, fsync, and rename.
 */
export async function writeAtomicFile(filePath: string, content: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${randomUUID()}.tmp`;
  const handle = await open(tmpPath, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(content, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmpPath, filePath);
  } catch (error) {
    await unlink(tmpPath).catch(() => undefined);
    throw error;
  }
}

/**
 * Atomically writes a JSON-serializable payload to `filePath`.
 */
export async function writeAtomicJson(filePath: string, payload: unknown): Promise<void> {
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  await writeAtomicFile(filePath, serialized);
}

/**
 * Reads and parses a JSON file, returning `undefined` if the file does not exist.
 */
export async function readJsonIfExists<T>(filePath: string): Promise<T | undefined> {
  try {
    const raw = await readFile(filePath, 'utf8');
    return JSON.parse(raw) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}
