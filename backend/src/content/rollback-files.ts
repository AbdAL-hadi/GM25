import { createHash, randomUUID } from "node:crypto";
import { link, lstat, open, realpath, unlink } from "node:fs/promises";
import path from "node:path";

export type RollbackFile = { filename: string; sha256: string; bytes: number };
const namePattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.webp$/;
const maxBytes = 32 * 1024 * 1024;

export function fileEvidence(filename: string, bytes: Buffer): RollbackFile {
  return {
    filename,
    bytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

export async function rollbackMediaRoot(directory: string): Promise<string> {
  if (
    !path.isAbsolute(directory) ||
    path.resolve(directory) !== directory ||
    (await realpath(directory)) !== directory ||
    !(await lstat(directory)).isDirectory()
  )
    throw new Error("Rollback media requires a canonical persistent directory");
  return directory;
}

async function readFile(root: string, filename: string): Promise<Buffer> {
  if (!namePattern.test(filename)) throw new Error("Invalid rollback media identity");
  const full = path.join(await rollbackMediaRoot(root), filename);
  const stat = await lstat(full);
  if (!stat.isFile() || stat.size < 1 || stat.size > maxBytes || (await realpath(full)) !== full)
    throw new Error("Rollback media must be a bounded regular file");
  const file = await open(full, "r");
  try {
    const bytes = await file.readFile();
    if (bytes.length !== stat.size) throw new Error("Rollback media changed during read");
    return bytes;
  } finally {
    await file.close();
  }
}

export async function verifyRollbackFile(root: string, expected: RollbackFile) {
  const bytes = await readFile(root, expected.filename);
  const actual = fileEvidence(expected.filename, bytes);
  if (actual.bytes !== expected.bytes || actual.sha256 !== expected.sha256)
    throw new Error("Rollback media does not match its recorded fingerprint");
  return bytes;
}

export async function storeRollbackBytes(
  root: string,
  filename: string,
  bytes: Buffer,
): Promise<RollbackFile> {
  if (!namePattern.test(filename) || !bytes.length || bytes.length > maxBytes)
    throw new Error("Invalid rollback media");
  const directory = await rollbackMediaRoot(root);
  const destination = path.join(directory, filename);
  const staged = path.join(directory, `.rollback-${randomUUID()}.pending`);
  const expected = fileEvidence(filename, bytes);
  const handle = await open(staged, "wx", 0o600);
  try {
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    // The immutable destination becomes visible all at once. Existing files are accepted only at the same hash.
    await link(staged, destination).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    await verifyRollbackFile(directory, expected);
    return expected;
  } finally {
    await unlink(staged);
  }
}

export async function restoreRollbackFile(source: string, target: string, expected: RollbackFile) {
  return storeRollbackBytes(target, expected.filename, await verifyRollbackFile(source, expected));
}
