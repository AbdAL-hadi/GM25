import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DataSource } from "typeorm";
import { ConfigurationError, loadEnvironment } from "../config/environment.js";
import { databaseOptions } from "../database/options.js";
import { MongoConnection } from "../database/mongodb/connection.js";
import { loadMongoEnvironment, testMongoSettings } from "../database/mongodb/settings.js";
import {
  CatalogPackage,
  CatalogProduct,
  CatalogTerm,
  CatalogTranslation,
} from "./catalog.entities.js";
import { compareCatalogReaders } from "./catalog-parity.js";
import {
  catalogDocuments,
  parseCatalogTransfer,
  transferToMongo,
  type CatalogTransfer,
} from "./catalog-transfer.js";
import { MongoCatalogReader } from "./mongo-catalog.reader.js";
import { CatalogOperationError } from "./mongo-catalog.schema.js";
import { readPublishedMySqlCatalog } from "./mysql-catalog.reader.js";

const localDir = ".tmp/mongodb-catalog";
const modes = ["development", "production"] as const;

async function report(label: string, data: object) {
  const file = join(localDir, `${label}-${randomUUID()}.json`);
  await writeFile(file, JSON.stringify(data, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  console.log(`Report: ${file}`);
}

async function exportMySql(file: string) {
  const source = new DataSource(databaseOptions(loadEnvironment()));
  let stage = "connect";
  try {
    await source.initialize();
    const runner = source.createQueryRunner();
    try {
      stage = "start read-only repeatable-read snapshot";
      await runner.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
      await runner.query("START TRANSACTION WITH CONSISTENT SNAPSHOT");
      stage = "read catalog tables";
      const manager = runner.manager;
      const dates = await runner.query(`SELECT COUNT(*) AS count FROM INFORMATION_SCHEMA.COLUMNS
        WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('catalog_products','catalog_translations','catalog_terms','catalog_packages')
        AND DATA_TYPE IN ('date','datetime','timestamp')`);
      if (Number(dates[0]?.count) !== 0)
        throw new CatalogOperationError(
          "Map temporal catalog columns explicitly before exporting this schema.",
        );
      const snapshot: CatalogTransfer = {
        version: 1,
        capturedAt: new Date().toISOString(),
        source: {
          rows: await manager
            .getRepository(CatalogProduct)
            .createQueryBuilder("product")
            .addSelect("product.privateNotes")
            .orderBy("product.id", "ASC")
            .getMany(),
          translations: await manager.find(CatalogTranslation, {
            order: { productId: "ASC", locale: "ASC" },
          }),
          terms: await manager.find(CatalogTerm, { order: { kind: "ASC", id: "ASC" } }),
          packages: await manager.find(CatalogPackage, { order: { productId: "ASC", id: "ASC" } }),
        },
        published: {
          development: await readPublishedMySqlCatalog(manager, false),
          production: await readPublishedMySqlCatalog(manager, true),
        },
      };
      stage = "validate and save snapshot";
      catalogDocuments(snapshot);
      await writeFile(file, JSON.stringify(snapshot, null, 2) + "\n", { flag: "wx", mode: 0o600 });
      console.log(
        JSON.stringify({
          snapshot: file,
          products: snapshot.source.rows.length,
          translations: snapshot.source.translations.length,
          terms: snapshot.source.terms.length,
          packages: snapshot.source.packages.length,
          dateColumns: 0,
        }),
      );
    } finally {
      try {
        await runner.query("ROLLBACK");
      } finally {
        await runner.release();
      }
    }
  } catch (error) {
    if (error instanceof CatalogOperationError) throw error;
    const code =
      error &&
      typeof error === "object" &&
      "code" in error &&
      typeof error.code === "string" &&
      /^[A-Z0-9_]{1,48}$/.test(error.code)
        ? ` (${error.code})`
        : "";
    throw new CatalogOperationError(`MySQL catalog export failed at ${stage}${code}.`);
  } finally {
    if (source.isInitialized) await source.destroy();
  }
}

async function main([command, label, ...rest]: string[]) {
  if (
    !command ||
    !label ||
    !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(label) ||
    rest.length ||
    !["export-mysql", "dry-run-test", "import-test", "compare-test"].includes(command)
  )
    throw new ConfigurationError(
      "Use export-mysql, dry-run-test, import-test or compare-test with a snapshot label.",
    );
  await mkdir(localDir, { recursive: true });
  const file = join(localDir, `${label}.json`);
  if (command === "export-mysql") return exportMySql(file);
  const snapshot = parseCatalogTransfer(JSON.parse(await readFile(file, "utf8")));
  const documents = catalogDocuments(snapshot);
  const connection = new MongoConnection(testMongoSettings(loadMongoEnvironment()));
  try {
    const result = await connection.run((db, client, signal, timeout) =>
      transferToMongo(db, client, documents, command === "import-test", signal, timeout),
    );
    await report(command, { snapshot: label, capturedAt: snapshot.capturedAt, ...result });
    console.log(JSON.stringify({ ...result, conflicts: result.conflicts.length }));
    if (result.conflicts.length) {
      process.exitCode = 1;
      return;
    }
    if (command !== "compare-test") return;
    if (
      result.missingCollections.length ||
      Object.values(result.counts).some(({ planned, targetOnly }) => planned || targetOnly)
    )
      throw new CatalogOperationError(
        "Target catalog differs from the snapshot. See the local comparison report.",
      );
    const parity = {} as Record<
      (typeof modes)[number],
      Awaited<ReturnType<typeof compareCatalogReaders>>
    >;
    for (const mode of modes) {
      const reader = new MongoCatalogReader(connection, { nodeEnv: mode });
      parity[mode] = await compareCatalogReaders(snapshot.published[mode], await reader.read());
    }
    await report("reader-parity", { snapshot: label, ...parity });
    console.log(
      JSON.stringify(
        Object.fromEntries(
          modes.map((mode) => [
            mode,
            {
              checks: parity[mode].checks,
              differences: parity[mode].differences.length,
            },
          ]),
        ),
      ),
    );
    if (modes.some((mode) => parity[mode].differences.length)) process.exitCode = 1;
  } finally {
    await connection.onApplicationShutdown();
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  process.stderr.write(
    (error instanceof ConfigurationError || error instanceof CatalogOperationError
      ? error.message
      : "Catalog rehearsal failed. Check the local snapshot, test connection and permissions.") +
      "\n",
  );
  process.exitCode = 1;
});
