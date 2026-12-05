import { loadMongoEnvironment } from "../database/mongodb/settings.js";
import { preflightRollbackTarget } from "./rollback-target.js";

try {
  console.log(JSON.stringify(await preflightRollbackTarget(loadMongoEnvironment())));
} catch (error) {
  const msg = error instanceof Error ? error.message : "";
  const safe =
    /^(Missing explicit rollback settings|Rollback (settings|media root|storage is|MySQL (?:identity|server is|connection failed)|schema gaps)|Missing approved migrations|ROLLBACK_DB_SERVER_UUID)/.test(
      msg,
    );
  console.error(
    safe
      ? msg
      : "Rollback destination validation failed. Check explicit configuration, TLS, and read permissions.",
  );
  process.exitCode = 1;
}
