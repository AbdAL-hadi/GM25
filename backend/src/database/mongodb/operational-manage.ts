import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { MongoConnection } from "./connection.js";
import { loadMongoEnvironment, testMongoSettings } from "./settings.js";
import { applyOperationalSchemas, operationalSchemas } from "./operational-schema.js";

async function main(command: string | undefined) {
  if (command === "dry-run") {
    process.stdout.write(JSON.stringify({
      collections: operationalSchemas.map(({ name, indexes }) => ({
        name,
        indexNames: indexes.map(({ options }) => options.name),
      })),
    }) + "\n");
    return;
  }
  if (command !== "apply-test") throw new Error("Use dry-run or apply-test");
  const connection = new MongoConnection(testMongoSettings(loadMongoEnvironment()));
  try {
    const result = await connection.run((db) => applyOperationalSchemas(db, false));
    process.stdout.write(JSON.stringify(result) + "\n");
  } finally {
    await connection.onApplicationShutdown();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  main(process.argv[2]).catch(() => {
    process.stderr.write("Operational MongoDB schema command failed; no credentials logged.\n");
    process.exitCode = 1;
  });
