import { Resolver } from "node:dns/promises";
import { connect as connectTcp } from "node:net";
import { connect as connectTls } from "node:tls";
import { createMongoClient } from "./connection.js";
import { loadMongoEnvironment, testMongoSettings } from "./settings.js";

type NetworkProbe = { ok: boolean; result: string; certificate?: boolean };
const category = (code?: string): string => {
  if (code === "ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR") return "peer TLS internal alert";
  if (code && /CERT|VERIFY/.test(code)) return "certificate verification failed";
  if (code === "ECONNREFUSED" || code === "ECONNRESET") return code;
  return "connection error";
};

function probe(host: string, port: number, tls: boolean, timeout: number) {
  return new Promise<NetworkProbe>((resolve) => {
    const target = { host, port };
    const socket = tls
      ? connectTls({ ...target, servername: host, rejectUnauthorized: true })
      : connectTcp(target);
    const finish = (value: NetworkProbe) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => finish({ ok: false, result: "timeout" }), timeout);
    socket.once("error", (error: NodeJS.ErrnoException) =>
      finish({ ok: false, result: category(error.code) }),
    );
    socket.once(tls ? "secureConnect" : "connect", () => {
      if ("getPeerCertificate" in socket)
        finish({
          ok: true,
          result: socket.getProtocol() ?? "TLS",
          certificate: !!socket.getPeerCertificate().raw,
        });
      else finish({ ok: true, result: "TCP connected" });
    });
  });
}

async function main() {
  const settings = testMongoSettings(loadMongoEnvironment());
  if (!settings.uri.startsWith("mongodb+srv://")) throw new Error("Expected a test SRV URI");
  const hostname = new URL(settings.uri).hostname;
  const resolver = new Resolver({ timeout: 3000, tries: 1 });
  const [srv, txt] = await Promise.allSettled([
    resolver.resolveSrv(`_mongodb._tcp.${hostname}`),
    resolver.resolveTxt(hostname),
  ]);
  const nodes = srv.status === "fulfilled" ? srv.value : [];
  const checks = await Promise.all(
    nodes.map(async ({ name, port }) => {
      const records = await Promise.allSettled([resolver.resolve4(name), resolver.resolve6(name)]);
      const resolved = records.reduce(
        (n, result) => n + (result.status === "fulfilled" ? result.value.length : 0),
        0,
      );
      const tcp = await probe(name, port, false, 3500);
      const tls = tcp.ok ? await probe(name, port, true, 3500) : null;
      return { resolved, tcp, tls };
    }),
  );
  let ping = false;
  let authentication = "not reached";
  if (nodes.length) {
    const client = createMongoClient(settings);
    try {
      await client
        .db(settings.database)
        .command({ ping: 1 }, { signal: AbortSignal.timeout(settings.timeoutMs) });
      ping = true;
      authentication = "ping accepted";
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === 18)
        authentication = "authentication rejected";
      else if (checks.some((node) => node.tls?.ok))
        authentication = "MongoDB ping failed after TLS probe";
    } finally {
      await client.close();
    }
  }
  console.log(
    JSON.stringify({
      database: settings.database,
      dns: { srv: nodes.length, txt: txt.status === "fulfilled" ? txt.value.length : 0 },
      checks,
      authentication,
      ping,
    }),
  );
  if (!ping) process.exitCode = 1;
}

try {
  await main();
} catch {
  console.error("Atlas diagnostics require MONGODB_TEST_URI with explicit GM25_test SRV settings.");
  process.exitCode = 1;
}
