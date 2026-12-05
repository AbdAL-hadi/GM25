import { ConfigurationError } from "../config/environment.js";
import { CatalogOperationError } from "../catalog/mongo-catalog.schema.js";
import { MongoConnection } from "../database/mongodb/connection.js";
import { loadMongoEnvironment, testMongoSettings } from "../database/mongodb/settings.js";
import { editorialPlan, initializeEditorial } from "./mongo-editorial.schema.js";

async function main(args: string[]) {
  if (!args.length || (args.length === 1 && args[0] === "--dry-run")) {
    console.log(JSON.stringify({ dryRun: true, collections: editorialPlan() }, null, 2));
    return;
  }
  if (args.length !== 1 || args[0] !== "--apply-test")
    throw new ConfigurationError("Use --dry-run or --apply-test");
  const connection = new MongoConnection(testMongoSettings(loadMongoEnvironment()));
  try {
    await connection.ping();
    await connection.run((db, _client, signal, maxTimeMS) =>
      initializeEditorial(db, signal, maxTimeMS),
    );
    console.log("Editorial schema ready (GM25_test).");
  } finally {
    await connection.onApplicationShutdown();
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  process.stderr.write(
    (error instanceof CatalogOperationError || error instanceof ConfigurationError
      ? error.message
      : "MongoDB editorial schema command failed. Check GM25_test connectivity and schema.") + "\n",
  );
  process.exitCode = 1;
});
