import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { access, chmod, mkdir, mkdtemp, rename, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { isAbsolute, join, resolve } from "node:path";

/**
 * Isolates the native Runner used by the OpenCode process-loss fixture inside a
 * macOS Seatbelt profile.
 *
 * The profile denies every network operation and re-allows only host-local,
 * TCP-only traffic. `localhost` is any address assigned to this host (loopback
 * and this Mac's own interface addresses), so an off-host destination has no
 * allow rule: the only outbound allowance is `(remote tcp "localhost:*")`. The
 * profile test asserts that exact rule set.
 *
 * The fixture binds the fake provider, the control-plane API and every listener
 * to 127.0.0.1 (see `assertHostLocalFixtureUrl`), keeps project and global
 * config out of the run, and uses only dummy credentials, so no host-external
 * destination exists to spend against.
 *
 * In production the fixture's Runner dials its host with `--connect-url` over
 * loopback TCP. It binds no Unix socket, so no Unix-socket network allowance is
 * added.
 */

export const OPENCODE_PROCESS_LOSS_SANDBOX_SCHEMA = "paperclip.opencode-process-loss-sandbox/v1";

const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const SHIM_RELATIVE_DIRECTORY = "bin";
const SHIM_NAME = "paperclip-runnerd";
const PROFILE_NAME = "opencode-process-loss.sb";
const PREFLIGHT_PREFIX = "opencode-process-loss-preflight-";

/** A PATH-only environment for preflight probes: no credentials, no fixture state. */
const PREFLIGHT_ENVIRONMENT = {
  PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
  LANG: "C.UTF-8",
} as const;

export type OpenCodeProcessLossSandboxInput = {
  /** Absolute fixture root. Owned by the caller; everything created lives below it. */
  root: string;
  /** Absolute path to the pinned `paperclip-runnerd` the fixture would otherwise spawn. */
  runnerBinary: string;
};

export function assertOpenCodeProcessLossSandboxPlatform(platform: NodeJS.Platform = process.platform): void {
  if (platform !== "darwin") {
    throw new Error(
      `The OpenCode process-loss sandbox requires macOS Seatbelt (sandbox-exec); this host is ${platform}`,
    );
  }
}

/**
 * The generated profile. Every operation is denied, then host-local traffic is
 * re-allowed with one directive per direction. There is deliberately no generic
 * `(allow network* ...)` and no `(allow local)`.
 */
export function buildOpenCodeProcessLossSandboxProfile(): string {
  return [
    "(version 1)",
    "(allow default)",
    "(deny network*)",
    // TCP only. The fixture provider, the control-plane API and OpenCode's serve
    // port are all loopback TCP. Keeping bind/inbound TCP-scoped also leaves UDP
    // networking switched off, which is what the UDP no-send preflight observes.
    '(allow network-bind (local tcp "localhost:*"))',
    '(allow network-inbound (local tcp "localhost:*"))',
    '(allow network-outbound (remote tcp "localhost:*"))',
    "",
  ].join("\n");
}

/** Negative control for preflight: the same profile with every network allow removed. */
function buildDenyAllNetworkProfile(): string {
  return ["(version 1)", "(allow default)", "(deny network*)", ""].join("\n");
}

/**
 * The fixture's fake provider and control-plane URLs must name 127.0.0.1
 * literally, so no resolver can select an address the fixture does not own.
 */
export function assertHostLocalFixtureUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`The fixture URL is not a valid URL: ${value}`);
  }
  if (url.hostname !== "127.0.0.1") {
    throw new Error(`The fixture URL must use 127.0.0.1, not ${url.hostname}: ${value}`);
  }
  return value;
}

export async function prepareOpenCodeProcessLossSandbox(
  input: OpenCodeProcessLossSandboxInput,
): Promise<string> {
  assertOpenCodeProcessLossSandboxPlatform();

  const root = requireAbsolutePath("The sandbox root", input.root);
  const runnerBinary = requireAbsolutePath("The pinned runner binary", input.runnerBinary);

  await access(SANDBOX_EXEC, fsConstants.X_OK).catch(() => {
    throw new Error(`The OpenCode process-loss sandbox requires an executable ${SANDBOX_EXEC}`);
  });

  const runnerIdentity = await stat(runnerBinary).catch(() => {
    throw new Error(`The pinned runner binary does not exist: ${runnerBinary}`);
  });
  if (!runnerIdentity.isFile()) {
    throw new Error(`The pinned runner binary is not a file: ${runnerBinary}`);
  }
  await access(runnerBinary, fsConstants.X_OK).catch(() => {
    throw new Error(`The pinned runner binary is not executable: ${runnerBinary}`);
  });

  const shimPath = join(root, SHIM_RELATIVE_DIRECTORY, SHIM_NAME);
  if (resolve(runnerBinary) === resolve(shimPath)) {
    throw new Error("The pinned runner binary cannot be the sandbox shim itself");
  }

  await mkdir(join(root, SHIM_RELATIVE_DIRECTORY), { recursive: true });
  const profilePath = join(root, PROFILE_NAME);
  await writeFileAtomically(profilePath, buildOpenCodeProcessLossSandboxProfile(), 0o644);

  await preflightNetworkProfile(root, profilePath);

  await writeFileAtomically(
    shimPath,
    [
      "#!/bin/bash -p",
      "# Generated by prepareOpenCodeProcessLossSandbox. Applying a macOS Seatbelt",
      "# profile to the pinned runner is this shim's only job. It embeds no secret",
      "# and reads no binary path from the environment. Privileged mode keeps an",
      "# inherited BASH_ENV from running code before the sandbox is applied.",
      "set -euo pipefail",
      `exec ${shellQuote(SANDBOX_EXEC)} -f ${shellQuote(profilePath)} ${shellQuote(runnerBinary)} "$@"`,
      "",
    ].join("\n"),
    0o755,
  );

  // The shim must survive a cold path check even on a filesystem that does not
  // carry the mode through the temporary rename.
  await chmod(shimPath, 0o755);
  return shimPath;
}

function requireAbsolutePath(label: string, value: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty path`);
  }
  if (value.includes("\0") || value.includes("\n") || value.includes("\r")) {
    throw new Error(`${label} contains control characters`);
  }
  if (!isAbsolute(value)) {
    throw new Error(`${label} must be an absolute path: ${value}`);
  }
  return resolve(value);
}

async function writeFileAtomically(path: string, contents: string, mode: number): Promise<void> {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, contents, { mode });
    await chmod(temporary, mode);
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** A POSIX single-quoted shell word; rejects characters a profile path cannot contain. */
function shellQuote(value: string): string {
  if (value.includes("\0") || value.includes("\n") || value.includes("\r")) {
    throw new Error("A sandbox path contains control characters");
  }
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

type ProbeResult = { code: number; stdout: string; stderr: string };

/**
 * Proves the profile on this host before any runner starts:
 *   1. host-local loopback TCP bind + inbound + outbound works under the profile;
 *   2. outbound TCP to a listener owned by this process on 127.0.0.1 works;
 *   3. the identical loopback probe is refused by the deny-all negative control,
 *      so a broken (allow-everything) profile cannot pass preflight;
 *   4. an off-host UDP `connect` to the reserved documentation address
 *      192.0.2.1 is refused with EPERM by the real profile. This only proves
 *      that UDP networking is not re-enabled; a UDP `connect` sets the peer in
 *      the kernel and sends nothing. It is not, and cannot be, proof that TCP
 *      egress is denied: a TCP egress probe would emit a SYN. TCP egress is
 *      constrained by the exact rule set the profile test asserts.
 */
async function preflightNetworkProfile(root: string, profilePath: string): Promise<void> {
  const scratch = await mkdtemp(join(root, PREFLIGHT_PREFIX));
  const denyAllProfilePath = join(scratch, "deny-all-network.sb");
  const probePath = join(scratch, "network-probe.mjs");
  const environment = { ...PREFLIGHT_ENVIRONMENT, HOME: scratch, TMPDIR: scratch };
  let externalListener: Server | undefined;
  try {
    await writeFile(denyAllProfilePath, buildDenyAllNetworkProfile(), { mode: 0o644 });
    await writeFile(probePath, NETWORK_PROBE_SOURCE, { mode: 0o644 });

    const selfProbe = await runSandboxedNode(profilePath, probePath, ["self"], environment);
    if (selfProbe.code !== 0 || !selfProbe.stdout.includes("CONNECTED")) {
      throw new Error(
        `The OpenCode process-loss sandbox profile cannot use a host-local socket: `
        + describeProbeFailure(selfProbe),
      );
    }

    externalListener = createServer((socket) => {
      socket.on("error", () => undefined);
      socket.end("ok");
    });
    const port = await listenOnLoopback(externalListener);

    const allowed = await runSandboxedNode(profilePath, probePath, ["connect", String(port)], environment);
    if (allowed.code !== 0 || !allowed.stdout.includes("CONNECTED")) {
      throw new Error(
        `The OpenCode process-loss sandbox profile cannot reach a host-local listener: `
        + describeProbeFailure(allowed),
      );
    }

    const denied = await runSandboxedNode(denyAllProfilePath, probePath, ["connect", String(port)], environment);
    if (denied.code === 0 || !denied.stdout.includes("DENIED:EPERM")) {
      throw new Error(
        "The OpenCode process-loss sandbox preflight cannot prove denial: the deny-all "
        + `negative control reached a host-local listener (${describeProbeFailure(denied)})`,
      );
    }

    const offHost = await runSandboxedNode(profilePath, probePath, ["udp-offhost"], environment);
    if (offHost.code === 0 || offHost.stdout.includes("CONNECTED-WITHOUT-SEND")
      || !offHost.stdout.includes("DENIED:EPERM")) {
      throw new Error(
        "The OpenCode process-loss sandbox could not prove UDP connect/bind is denied "
        + `(${describeProbeFailure(offHost)})`,
      );
    }
  } finally {
    if (externalListener) await closeServer(externalListener);
    await rm(scratch, { recursive: true, force: true });
  }
}

function describeProbeFailure(result: ProbeResult): string {
  const output = `${result.stdout} ${result.stderr}`.trim().replaceAll(/\s+/g, " ").slice(0, 400);
  return `exit ${result.code}${output ? `: ${output}` : ""}`;
}

function listenOnLoopback(server: Server): Promise<number> {
  return new Promise((resolvePort, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("The preflight listener did not bind a TCP port"));
        return;
      }
      resolvePort(address.port);
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolveClose) => {
    server.close(() => resolveClose());
  });
}

function runSandboxedNode(
  profilePath: string,
  probePath: string,
  args: readonly string[],
  environment: NodeJS.ProcessEnv,
): Promise<ProbeResult> {
  return runExecutable(SANDBOX_EXEC, ["-f", profilePath, process.execPath, probePath, ...args], {
    timeout: 30_000,
    env: environment,
  });
}

function runExecutable(
  file: string,
  args: readonly string[],
  options: { timeout: number; env: NodeJS.ProcessEnv },
): Promise<ProbeResult> {
  return new Promise((settle) => {
    execFile(file, [...args], {
      timeout: options.timeout,
      maxBuffer: 1024 * 1024,
      encoding: "utf8",
      env: options.env,
    }, (error, stdout, stderr) => {
      const rawCode = (error as { code?: unknown } | null)?.code;
      const code = typeof rawCode === "number" ? rawCode : error ? -1 : 0;
      settle({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
  });
}

/**
 * Preflight probe. It never resolves a hostname and never contacts a
 * non-host-local address; `self` binds 127.0.0.1 and connects to itself, and
 * `connect` dials the numeric 127.0.0.1 port the harness passed.
 */
const NETWORK_PROBE_SOURCE = `import dgram from "node:dgram";
import net from "node:net";

const mode = process.argv[2];

function denied(error) {
  console.log("DENIED:" + String(error?.code ?? "UNKNOWN"));
  process.exit(3);
}

process.once("uncaughtException", denied);

if (mode === "self") {
  const server = net.createServer((socket) => {
    socket.on("error", () => undefined);
    socket.end("ok");
  });
  server.once("error", denied);
  server.listen(0, "127.0.0.1", () => {
    const client = net.connect({ host: "127.0.0.1", port: server.address().port });
    client.setTimeout(5000, () => { console.log("TIMEOUT"); process.exit(4); });
    client.once("error", denied);
    client.once("data", (chunk) => {
      if (chunk.toString() !== "ok") process.exit(5);
      client.destroy();
      server.close(() => { console.log("CONNECTED"); process.exit(0); });
    });
  });
} else if (mode === "connect") {
  const client = net.connect({ host: "127.0.0.1", port: Number(process.argv[3]) });
  client.setTimeout(5000, () => { console.log("TIMEOUT"); process.exit(4); });
  client.once("connect", () => { client.destroy(); console.log("CONNECTED"); process.exit(0); });
  client.once("error", denied);
} else if (mode === "udp-offhost") {
  // connect() sets the peer in the kernel and transmits nothing. A successful
  // connect means UDP networking is allowed; it does not show whether a TCP
  // egress attempt would be refused.
  const socket = dgram.createSocket("udp4");
  socket.once("error", denied);
  const timer = setTimeout(() => { console.log("TIMEOUT"); process.exit(4); }, 5000);
  socket.connect(80, "192.0.2.1", () => {
    clearTimeout(timer);
    try { socket.close(); } catch {}
    console.log("CONNECTED-WITHOUT-SEND");
    process.exit(0);
  });
} else {
  console.log("UNKNOWN MODE");
  process.exit(2);
}
`;
