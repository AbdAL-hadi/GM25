import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { GridFSBucket, ObjectId, type Db } from "mongodb";

const filenamePattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.webp$/;
const maxBytes = 5 * 1024 * 1024;

/** Immutable processed uploads. Original /assets files remain part of the frontend build. */
export class GridFsMediaStorage {
  private readonly bucket: GridFSBucket;

  constructor(db: Db, bucketName = "media_bytes") {
    if (!/^[a-z][a-z0-9_]{0,59}$/.test(bucketName)) throw new Error("Invalid media bucket");
    this.bucket = new GridFSBucket(db, { bucketName, chunkSizeBytes: 255 * 1024 });
  }

  async put(filename: string, bytes: Buffer): Promise<{ sha256: string; bytes: number }> {
    this.validate(filename);
    const id = this.fileId(filename);
    if (!bytes.length || bytes.length > maxBytes) throw new Error("Invalid processed media size");
    const proof = { sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length };
    const existing = await this.bucket.find({ _id: id }).next();
    if (existing) {
      await this.verify(filename, proof);
      return proof;
    }
    try {
      await pipeline(
        Readable.from([bytes]),
        this.bucket.openUploadStreamWithId(id, filename, {
          metadata: { ...proof, contentType: "image/webp" },
        }),
      );
    } catch (error) {
      // A concurrent retry may have completed first. Accept only byte-identical content.
      if (await this.bucket.find({ _id: id }).next()) {
        await this.verify(filename, proof);
        return proof;
      }
      throw error;
    }
    await this.verify(filename, proof);
    return proof;
  }

  async get(filename: string): Promise<Buffer> {
    this.validate(filename);
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const chunk of this.bucket.openDownloadStream(this.fileId(filename))) {
      const bytes = Buffer.from(chunk);
      length += bytes.length;
      if (length > maxBytes) throw new Error("Stored media exceeds size limit");
      chunks.push(bytes);
    }
    return Buffer.concat(chunks);
  }

  async verify(filename: string, expected?: { sha256: string; bytes: number }) {
    this.validate(filename);
    const document = await this.bucket.find({ _id: this.fileId(filename) }).next();
    if (!document) throw new Error("Media file is unavailable");
    const bytes = await this.get(filename);
    const proof = { sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length };
    const metadata = document.metadata as { sha256?: unknown; bytes?: unknown; contentType?: unknown } | undefined;
    if (
      document.filename !== filename ||
      document.length !== proof.bytes ||
      metadata?.contentType !== "image/webp" ||
      metadata?.sha256 !== proof.sha256 ||
      metadata.bytes !== proof.bytes ||
      (expected && (expected.sha256 !== proof.sha256 || expected.bytes !== proof.bytes))
    ) throw new Error("Stored media fingerprint differs");
    return proof;
  }

  private validate(filename: string) {
    if (!filenamePattern.test(filename)) throw new Error("Invalid media identity");
  }

  private fileId(filename: string): ObjectId {
    return new ObjectId(createHash("sha256").update(filename).digest().subarray(0, 12));
  }
}
