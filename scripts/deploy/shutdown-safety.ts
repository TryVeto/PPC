import { execFileSync } from "node:child_process";
import { isIP } from "node:net";
import { createDb } from "../../packages/db/src/index.js";
import { loadConfig } from "../../server/src/config.js";

function processStart(pid: number) {
  return execFileSync("/bin/ps", ["-p", String(pid), "-o", "lstart="], {
    encoding: "utf8", env: { ...process.env, LC_ALL: "C" }, timeout: 2_000,
  }).trim();
}

function endpoint(value: string) {
  const separator = value.lastIndexOf(":");
  const addr = value.slice(0, separator).replace(/^\[|\]$/g, "");
  const port = Number(value.slice(separator + 1));
  if (!isIP(addr) || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { addr, port };
}

function serverSockets(pid: number) {
  let output: string;
  try {
    output = execFileSync("lsof", ["-nP", "-a", "-p", String(pid), "-iTCP", "-sTCP:ESTABLISHED", "-Fn"], {
      encoding: "utf8", timeout: 2_000, stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    const detail = error as { status?: number; stderr?: string; stdout?: string };
    if (detail.status === 1 && !detail.stderr && !detail.stdout) return [];
    throw error;
  }
  return output.split("\n").flatMap((line) => {
    if (!line.startsWith("n")) return [];
    const [local, remote] = line.slice(1).split("->");
    const client = endpoint(local);
    const server = remote && endpoint(remote);
    return client && server ? [{
      client_addr: client.addr, client_port: client.port,
      server_addr: server.addr, server_port: server.port,
    }] : [];
  });
}

async function main() {
  const pid = Number(process.argv[2]);
  const start = process.argv[3]?.trim();
  if (!Number.isSafeInteger(pid) || pid < 1 || !start || process.env.PPC_DEPLOYER !== "1") {
    throw new Error("invalid_shutdown_safety_invocation");
  }
  if (processStart(pid) !== start) throw new Error("listener_identity_changed");

  const config = loadConfig();
  const url = config.databaseUrl ||
    `postgres://paperclip:paperclip@127.0.0.1:${config.embeddedPostgresPort}/paperclip`;
  const db = createDb(url, { maxConnections: 1, connectTimeoutSeconds: 3, statementTimeoutMs: 4_000 });
  const sql = db.$client;
  try {
    // Keep stdout reserved for the result if a target exits before signaling.
    await sql`set client_min_messages = error`;
    // Take the database timestamp before inspecting sockets. A newly opened
    // backend must never inherit a stale match if a client port gets reused.
    const [snapshot] = await sql<{ cutoff: string }[]>`select clock_timestamp()::text as cutoff`;
    const sockets = serverSockets(pid);
    if (processStart(pid) !== start) throw new Error("listener_identity_changed");

    const [result] = await sql<{ running: number; terminated: number[]; failed: number[] }[]>`
      with run_count as materialized (
        select count(*)::int as running from heartbeat_runs where status = 'running'
      ), targets as materialized (
        select distinct activity.pid
        from pg_stat_activity activity
        join jsonb_to_recordset(${JSON.stringify(sockets)}::jsonb)
          as socket(client_addr inet, client_port int, server_addr inet, server_port int)
          on activity.client_addr = socket.client_addr and activity.client_port = socket.client_port
          and inet_server_addr() = socket.server_addr and inet_server_port() = socket.server_port
        where activity.datname = current_database()
          and activity.backend_type = 'client backend'
          and activity.pid <> pg_backend_pid()
          and activity.backend_start <= ${snapshot.cutoff}::timestamptz
          and activity.state = 'idle in transaction'
      ), signals as materialized (
        select pid, case when running = 0 then pg_terminate_backend(pid) end as terminated
        from targets cross join run_count
      )
      select running,
        array(select pid from signals where terminated) as terminated,
        array(select pid from signals where terminated = false) as failed
      from run_count
    `;
    if (result.running > 0) {
      console.log(`${result.running} heartbeat runs still running`);
      process.exitCode = 1;
    } else {
      if (result.failed.length) console.error(`PostgreSQL refused termination for backend PIDs: ${result.failed.join(" ")}`);
      if (result.terminated.length) console.log(result.terminated.join(" "));
      else if (result.failed.length) {
        console.log("PostgreSQL refused to terminate matched backends");
        process.exitCode = 1;
      }
    }
  } finally {
    await sql.end({ timeout: 1 });
  }
}

const deadline = setTimeout(() => {
  console.log("shutdown safety check timed out");
  process.exit(1);
}, 12_000);
main().catch((error: unknown) => {
  // Driver errors may include connection parameters. Show only diagnostic codes.
  const code = error instanceof Error && "code" in error ? error.code : "probe_failed";
  console.error("Shutdown safety probe failed", code);
  console.log("could not verify shutdown safety");
  process.exitCode = 1;
}).finally(() => clearTimeout(deadline));
