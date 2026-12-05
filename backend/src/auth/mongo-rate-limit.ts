import { createHash } from "node:crypto";
import { HttpException, ServiceUnavailableException } from "@nestjs/common";
import { MongoServerError, type Db, type Document } from "mongodb";

/** One atomic counter per hashed scope/identity, shared across application replicas. */
export async function takeMongoRateLimit(
  db: Db,
  scope: string,
  identity: string,
  limit: number,
  windowMs = 15 * 60_000,
  collection = "operational_rate_limits",
) {
  if (!scope || !identity || !Number.isSafeInteger(limit) || limit < 1 || limit > 100_000 ||
      !Number.isSafeInteger(windowMs) || windowMs < 1000 || windowMs > 86_400_000)
    throw new Error("Invalid rate limit configuration");
  const bucket = createHash("sha256").update(`${scope}:${identity}`).digest("hex");
  const now = new Date();
  const expired = { $lte: [{ $ifNull: ["$expiresAt", new Date(0)] }, now] };
  const next = [
    { $set: {
      bucket,
      hits: { $cond: [expired, 1, { $min: [{ $add: ["$hits", 1] }, limit + 1] }] },
      expiresAt: { $cond: [expired, new Date(now.getTime() + windowMs), "$expiresAt"] },
    } },
  ];
  let row: Document | null = null;
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        row = await db.collection(collection).findOneAndUpdate(
          { bucket }, next,
          { upsert: true, returnDocument: "after", projection: { hits: 1, _id: 0 }, maxTimeMS: 8000 },
        );
        break;
      } catch (error) {
        if (!(error instanceof MongoServerError && error.code === 11000 && attempt === 0)) throw error;
      }
    }
  } catch {
    throw new ServiceUnavailableException();
  }
  if (!row || typeof row.hits !== "number") throw new ServiceUnavailableException();
  if (row.hits > limit) throw new HttpException("Too many requests", 429);
}
