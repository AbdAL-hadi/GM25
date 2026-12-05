import { existsSync } from "node:fs";
import { loadEnvFile } from "node:process";
import { ConfigurationError } from "../../config/environment.js";

export const ATLAS_DATABASE = "GM25";
export const CATALOG_TEST_DATABASE = "GM25_test";

export function isCatalogTestDatabase(database: string): boolean {
  return database === CATALOG_TEST_DATABASE;
}

export type MongoSettings = Readonly<{
  uri: string;
  database: string;
  timeoutMs: number;
  requireTls: boolean;
}>;

function settings(input: NodeJS.ProcessEnv, test: boolean): MongoSettings {
  const key = test ? "MONGODB_TEST_URI" : "MONGODB_URI";
  const uri = input[key];
  const match = uri?.match(/^mongodb(?:\+srv)?:\/\/[^/?#\s]+\/([^/?#\s]+)(?:\?([^#\s]*))?$/);
  const invalid = () =>
    new ConfigurationError(
      test
        ? "MONGODB_TEST_URI must explicitly name GM25_test"
        : "MONGODB_URI must explicitly name GM25 and use verified TLS",
    );
  if (!uri || !match) throw invalid();
  let database: string;
  try {
    database = decodeURIComponent(match[1]!);
  } catch {
    throw invalid();
  }
  if (test ? !isCatalogTestDatabase(database) : database !== ATLAS_DATABASE) throw invalid();
  for (const [name, value] of new URLSearchParams(match[2])) {
    const option = name.toLowerCase();
    if (
      ["tlsinsecure", "tlsallowinvalidcertificates", "tlsallowinvalidhostnames"].includes(option) ||
      ((!test || uri.startsWith("mongodb+srv://")) &&
        ["tls", "ssl"].includes(option) &&
        value.toLowerCase() !== "true")
    )
      throw invalid();
  }
  const timeout = input.MONGODB_TIMEOUT_MS ?? "8000";
  if (!/^\d+$/.test(timeout) || Number(timeout) < 500 || Number(timeout) > 15000)
    throw new ConfigurationError("MONGODB_TIMEOUT_MS must be an integer between 500 and 15000");
  return {
    uri,
    database,
    timeoutMs: Number(timeout),
    requireTls: !test || uri.startsWith("mongodb+srv://"),
  };
}

export function optionalMongoSettings(input: NodeJS.ProcessEnv): MongoSettings | undefined {
  if (input.MONGODB_ENABLED === undefined || input.MONGODB_ENABLED === "false") return undefined;
  if (input.MONGODB_ENABLED !== "true")
    throw new ConfigurationError("MONGODB_ENABLED must be true or false");
  return atlasMongoSettings(input);
}

export function atlasMongoSettings(input: NodeJS.ProcessEnv): MongoSettings {
  return settings(input, false);
}

export function testMongoSettings(input: NodeJS.ProcessEnv): MongoSettings {
  return settings(input, true);
}

export function loadMongoEnvironment(): NodeJS.ProcessEnv {
  if (existsSync(".env")) loadEnvFile(".env");
  return process.env;
}
