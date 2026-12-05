import type { OnApplicationShutdown } from "@nestjs/common";
import { addAbortListener } from "node:events";
import { MongoClient, type Db } from "mongodb";
import { ConfigurationError } from "../../config/environment.js";
import type { MongoSettings } from "./settings.js";

export function createMongoClient(settings: MongoSettings): MongoClient {
  const timeout = settings.timeoutMs;
  try {
    return new MongoClient(settings.uri, {
      ...(settings.requireTls ? { tls: true } : {}),
      connectTimeoutMS: timeout,
      serverSelectionTimeoutMS: timeout,
      socketTimeoutMS: timeout,
      waitQueueTimeoutMS: timeout,
      maxPoolSize: 5,
      readPreference: "primary",
    });
  } catch {
    throw new ConfigurationError("MongoDB connection settings are invalid");
  }
}

export class MongoConnection implements OnApplicationShutdown {
  private connected?: Promise<MongoClient>;
  private closing?: Promise<void>;
  private probe?: Promise<void>;

  constructor(
    private readonly settings: MongoSettings | undefined,
    private readonly client = settings && createMongoClient(settings),
    private readonly ownsClient = true,
  ) {}

  async run<T>(
    operation: (db: Db, client: MongoClient, signal: AbortSignal, maxTimeMS: number) => Promise<T>,
  ): Promise<T> {
    if (!this.settings || !this.client || this.closing) throw new Error("MongoDB is unavailable");
    const { database, timeoutMs } = this.settings;
    const signal = AbortSignal.timeout(timeoutMs);
    this.connected ??= this.client.connect().catch((error: unknown) => {
      this.connected = undefined;
      throw error;
    });
    // SRV lookup precedes server selection in the driver. Bound caller wait during both.
    let listener: ReturnType<typeof addAbortListener> | undefined;
    const expired = new Promise<never>((_, reject) => {
      listener = addAbortListener(signal, () => reject(signal.reason));
    });
    try {
      await Promise.race([this.connected, expired]);
    } finally {
      listener?.[Symbol.dispose]();
    }
    if (this.closing) throw new Error("MongoDB is unavailable");
    return operation(this.client.db(database), this.client, signal, timeoutMs);
  }

  ping(): Promise<void> {
    this.probe ??= this.run(async (db, _client, signal) => {
      await db.command({ ping: 1 }, { signal });
    }).finally(() => {
      this.probe = undefined;
    });
    return this.probe;
  }

  onApplicationShutdown(): Promise<void> {
    // Wait for in-flight DNS or handshake before closing, so a late topology cannot outlive shutdown.
    this.closing ??= this.close();
    return this.closing;
  }

  private async close(): Promise<void> {
    await this.connected?.catch(() => undefined);
    if (this.ownsClient) await this.client?.close();
  }
}
