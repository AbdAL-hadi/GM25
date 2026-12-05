import { MongoServerError, MongoServerSelectionError } from "mongodb";
import { ConfigurationError } from "../../config/environment.js";
import {
  CatalogOperationError,
  catalogSchema,
  initializeTestCatalog,
  inspectTestCatalog,
} from "../../catalog/mongo-catalog.schema.js";
import { MongoConnection } from "./connection.js";
import { atlasMongoSettings, loadMongoEnvironment, testMongoSettings } from "./settings.js";

async function main([command, ...args]: string[]) {
  if (command === "catalog" && (!args.length || (args.length === 1 && args[0] === "--dry-run"))) {
    console.log(JSON.stringify({ dryRun: true, collections: catalogSchema }, null, 2));
    return;
  }
  const ping = command === "ping" && !args.length;
  const inspect = command === "catalog" && args.length === 1 && args[0] === "--inspect-test";
  const apply = command === "catalog" && args.length === 1 && args[0] === "--apply-test";
  if (!ping && !inspect && !apply)
    throw new ConfigurationError("Use ping or catalog --dry-run, --inspect-test, --apply-test");

  const input = loadMongoEnvironment();
  const settings = ping ? atlasMongoSettings(input) : testMongoSettings(input);
  const connection = new MongoConnection(settings);
  try {
    await connection.ping();
    if (!ping) {
      const inventory = await connection.run((db, _client, signal, maxTimeMS) =>
        inspectTestCatalog(db, signal, maxTimeMS),
      );
      console.log(JSON.stringify({ ping: "ok", ...inventory }));
      if (apply)
        await connection.run((db, _client, signal, maxTimeMS) =>
          initializeTestCatalog(db, signal, maxTimeMS),
        );
    }
  } finally {
    await connection.onApplicationShutdown();
  }
  if (ping || apply)
    console.log(
      ping
        ? `MongoDB ping OK (${settings.database}).`
        : `Catalog schema ready (${settings.database}).`,
    );
}

function failureMessage(error: unknown): string {
  if (error instanceof ConfigurationError || error instanceof CatalogOperationError)
    return error.message;
  if (error instanceof MongoServerError && (error.code === 18 || error.code === 8000))
    return "MongoDB authentication was rejected.";
  const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
  if (code && ["ENOTFOUND", "ENODATA", "EAI_AGAIN", "ESERVFAIL", "EREFUSED"].includes(code))
    return "MongoDB DNS lookup failed. Verify the connection string from Atlas and local DNS.";
  if (error instanceof MongoServerSelectionError)
    return "MongoDB server selection failed. Check network access, DNS and the Atlas IP access list.";
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError"))
    return "MongoDB operation timed out.";
  return "MongoDB operation failed. Check connection permissions and the requested command.";
}

main(process.argv.slice(2)).catch((error: unknown) => {
  process.stderr.write(`${failureMessage(error)}\n`);
  process.exitCode = 1;
});
