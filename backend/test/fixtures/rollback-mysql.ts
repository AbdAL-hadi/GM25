import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import mysql, { type Connection, type RowDataPacket } from "mysql2/promise";
import { DataSource } from "typeorm";
import type { Environment } from "../../src/config/environment.js";
import { databaseOptions } from "../../src/database/options.js";

async function freeLoopbackPort() {
  const server = net.createServer();
  return new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as net.AddressInfo).port;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

function exited(child: ChildProcess) {
  return new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", resolve);
  });
}

export async function startRollbackMySql(binary: string, runId: string, original: Environment) {
  if (!/^[a-f0-9]{32}$/.test(runId)) throw new Error("Invalid isolated MySQL run ID");
  const executable = await realpath(binary);
  assert.match(path.basename(executable), /^mysqld(?:\.exe)?$/i);
  const workspace = path.resolve(".tmp");
  await mkdir(workspace, { recursive: true });
  assert.equal(await realpath(workspace), workspace);
  const root = await mkdtemp(path.join(workspace, "rollback-mysql-"));
  const data = path.join(root, "data");
  const port = await freeLoopbackPort();
  const rootSecret = randomBytes(32).toString("hex");
  const appSecret = randomBytes(32).toString("hex");
  const connectAdmin = (password: string) =>
    mysql.createConnection({
      host: "127.0.0.1",
      port,
      user: "root",
      password,
      connectTimeout: 1000,
    });
  const base = [
    `--basedir=${path.resolve(path.dirname(executable), "..")}`,
    `--datadir=${data}`,
    "--innodb-buffer-pool-size=64M",
  ];
  // New process, new data directory and loopback-only listener. The Windows service and option files are outside this fixture.
  let server: ChildProcess | undefined;
  let stopped: Promise<number | null> | undefined;
  let rootPassword: string | undefined;
  const sources: DataSource[] = [];
  async function close() {
    for (const source of sources) if (source.isInitialized) await source.destroy();
    if (server && server.exitCode === null && server.signalCode === null) {
      if (rootPassword !== undefined) {
        let admin: Connection | undefined;
        try {
          admin = await connectAdmin(rootPassword);
          await admin.query("SHUTDOWN");
        } catch {
          server.kill();
        } finally {
          await admin?.end().catch(() => {});
        }
      } else server.kill();
      const ended = await Promise.race([stopped, delay(8000, "running", { ref: false })]);
      if (ended === "running") {
        server.kill();
        await stopped;
      }
    }
    const target = await realpath(root);
    assert.equal(target, root);
    assert.ok(
      path.dirname(target) === workspace && path.basename(target).startsWith("rollback-mysql-"),
    );
    await rm(target, { recursive: true, maxRetries: 4, retryDelay: 100 });
  }
  try {
    const setup = spawn(executable, ["--no-defaults", "--initialize-insecure", ...base], {
      cwd: root,
      windowsHide: true,
      stdio: "ignore",
    });
    if ((await exited(setup)) !== 0) throw new Error("Disposable MySQL initialization failed");
    server = spawn(
      executable,
      [
        "--no-defaults",
        ...base,
        `--port=${port}`,
        "--bind-address=127.0.0.1",
        "--mysqlx=OFF",
        "--skip-log-bin",
        "--innodb-redo-log-capacity=32M",
        `--log-error=${path.join(root, "server.log")}`,
        "--max-connections=20",
      ],
      { cwd: root, windowsHide: true, stdio: "ignore" },
    );
    stopped = exited(server);
    void stopped.catch(() => {});
    let admin: Connection | undefined;
    for (let attempt = 0; attempt < 90 && !admin; attempt++) {
      if (server.exitCode !== null || server.signalCode !== null) break;
      try {
        admin = await connectAdmin("");
      } catch {
        await delay(250);
      }
    }
    if (!admin) throw new Error("Disposable MySQL did not start");
    try {
      const [[settings]] = await admin.query<RowDataPacket[]>(
        "SELECT @@datadir AS directory, @@port AS port",
      );
      assert.equal(path.resolve(settings!.directory as string).toLowerCase(), data.toLowerCase());
      assert.equal(settings!.port, port);
      rootPassword = "";
      await admin.query("ALTER USER 'root'@'localhost' IDENTIFIED BY ?", [rootSecret]);
      rootPassword = rootSecret;
      const database = `voic_rollback_test_${runId}`;
      await admin.query(
        `CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`,
      );
      await admin.query("CREATE USER 'voic_rollback'@'127.0.0.1' IDENTIFIED BY ?", [appSecret]);
      await admin.query(`GRANT ALL ON \`${database}\`.* TO 'voic_rollback'@'127.0.0.1'`);
      const env: Environment = {
        ...original,
        nodeEnv: "test",
        dbHost: "127.0.0.1",
        dbPort: port,
        dbDatabase: database,
        dbUsername: "voic_rollback",
        dbPassword: appSecret,
        dbTls: false,
        dbTlsCa: undefined,
        trustProxy: [],
        dbTimeoutMs: 5000,
      };
      async function connect() {
        const source = new DataSource(databaseOptions(env));
        await source.initialize();
        sources.push(source);
        return source;
      }
      const source = await connect();
      return { source, env, connect, close };
    } finally {
      await admin.end();
    }
  } catch (error) {
    await close();
    throw error;
  }
}
