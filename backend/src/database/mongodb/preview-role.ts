import { ConfigurationError } from "../../config/environment.js";
import { MongoConnection } from "./connection.js";

/** Require a database-scoped Atlas account; never accept an admin or cross-database role. */
export async function verifyPreviewRole(connection: MongoConnection): Promise<void> {
  try {
    await connection.run(async (db, client, signal) => {
      if (db.databaseName !== "GM25") throw new Error("Wrong database");
      const status = await client.db("admin").command(
        { connectionStatus: 1, showPrivileges: false }, { signal });
      const roles = status.authInfo?.authenticatedUserRoles;
      if (!Array.isArray(roles) || roles.length !== 1 ||
        roles[0]?.db !== "GM25" || !["read", "readWrite"].includes(roles[0]?.role))
        throw new Error("Unexpected database role");
    });
  } catch {
    throw new ConfigurationError("MongoDB preview requires credentials scoped to GM25 only");
  }
}
