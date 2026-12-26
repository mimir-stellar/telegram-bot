import { randomUUID } from "node:crypto";
import { rename, unlink, writeFile } from "node:fs/promises";

/**
 * Replace a cursor backup only after its complete contents have been written.
 * The temporary file lives beside the destination so the rename stays on the
 * same filesystem and readers never observe a partially written backup.
 */
export async function writeCursorBackup(backupFile: string, contents: string): Promise<void> {
  const temporaryPath = `${backupFile}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await writeFile(temporaryPath, contents, "utf8");
    await rename(temporaryPath, backupFile);
  } finally {
    await unlink(temporaryPath).catch(() => undefined);
  }
}
