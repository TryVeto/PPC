import { execFile, spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertHostLocalFixtureUrl,
  assertOpenCodeProcessLossSandboxPlatform,
  buildOpenCodeProcessLossSandboxProfile,
  prepareOpenCodeProcessLossSandbox,
} from "./opencode-process-loss-sandbox.js";

const darwin = process.platform === "darwin";

const FAKE_RUNNER_SOURCE = `#!/usr/bin/env node
import net from "node:net";

const mode = process.env.OCPL_TEST_MODE ?? "none";
process.stdout.write(JSON.stringify({ pid: process.pid, argv: process.argv.slice(2) }) + "\\n");

function denied(error) {
  process.stdout.write("DENIED:" + String(error?.code ?? "UNKNOWN") + "\\n");
  process.exit(3);
}

if (mode === "connect") {
  const socket = net.connect({ host: "127.0.0.1", port: Number(process.env.OCPL_TEST_PORT) });
  socket.setTimeout(5000, () => { process.stdout.write("TIMEOUT\\n"); process.exit(4); });
  socket.once("connect", () => { socket.destroy(); process.stdout.write("CONNECTED\\n"); process.exit(0); });
  socket.once("error", denied);
} else if (mode === "unix") {
  const socket = net.connect(process.env.OCPL_TEST_SOCKET);
  socket.setTimeout(5000, () => { process.stdout.write("TIMEOUT\\n"); process.exit(4); });
  socket.once("connect", () => { socket.destroy(); process.stdout.write("CONNECTED\\n"); process.exit(0); });
  socket.once("error", denied);
}
`;

// Never calls send: `connect` only records the peer, so this probe emits no
// datagram and only shows whether UDP networking is allowed.
const UDP_PROBE_SOURCE = `import dgram from "node:dgram";
const socket = dgram.createSocket("udp4");
const done = (message, code) => { console.log(message); try { socket.close(); } catch {} process.exit(code); };
socket.once("error", (error) => done("DENIED:" + String(error?.code ?? "UNKNOWN"), 3));
setTimeout(() => done("TIMEOUT", 4), 5000); // test-budget:allow-sleep: watchdog only; connect or error ends the subprocess immediately
socket.connect(80, "192.0.2.1", () => done("CONNECTED-WITHOUT-SEND", 0));
`;

type ProgramRun = { code: number | null; pid: number | undefined; stdout: string; stderr: string };

function runProgram(program: string, args: readonly string[], environment: NodeJS.ProcessEnv): Promise<ProgramRun> {
  return new Promise((settle, reject) => {
    const child = spawn(program, [...args], { env: environment, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    child.once("error", reject);
    child.once("close", (code) => settle({ code, pid: child.pid, stdout, stderr }));
  });
}

function runSandboxed(profile: string, script: string): Promise<ProgramRun> {
  return new Promise((settle) => {
    execFile(
      "/usr/bin/sandbox-exec",
      ["-f", profile, process.execPath, script],
      { timeout: 20_000, encoding: "utf8" },
      (error, stdout, stderr) => {
        const rawCode = (error as { code?: unknown } | null)?.code;
        const code = typeof rawCode === "number" ? rawCode : error ? -1 : 0;
        settle({ code, pid: undefined, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      },
    );
  });
}

function shellWord(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function listen(server: Server, options: { port: number; host: string } | { path: string }): Promise<void> {
  return new Promise((resolveListen, reject) => {
    server.once("error", reject);
    const done = () => { server.off("error", reject); resolveListen(); };
    if ("path" in options) server.listen(options.path, done);
    else server.listen(options.port, options.host, done);
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolveClose) => { server.close(() => resolveClose()); });
}

describe("prepareOpenCodeProcessLossSandbox", () => {
  it("refuses every platform without macOS Seatbelt", () => {
    expect(() => assertOpenCodeProcessLossSandboxPlatform("linux")).toThrow(/macOS/);
    expect(() => assertOpenCodeProcessLossSandboxPlatform("win32")).toThrow(/macOS/);
    expect(() => assertOpenCodeProcessLossSandboxPlatform("darwin")).not.toThrow();
  });

  it("asserts the exact complete networking rule set", () => {
    expect(buildOpenCodeProcessLossSandboxProfile()).toBe([
      "(version 1)",
      "(allow default)",
      "(deny network*)",
      '(allow network-bind (local tcp "localhost:*"))',
      '(allow network-inbound (local tcp "localhost:*"))',
      '(allow network-outbound (remote tcp "localhost:*"))',
      "",
    ].join("\n"));
  });

  it.skipIf(!darwin)(
    "refuses an off-host UDP peer with no datagram, and the UDP allowance is load-bearing",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "paperclip-ocpl-offhost-"));
      try {
        const probePath = join(root, "udp-probe.mjs");
        await writeFile(probePath, UDP_PROBE_SOURCE);
        const realProfile = join(root, "real.sb");
        const widenedProfile = join(root, "widened.sb");
        await writeFile(realProfile, buildOpenCodeProcessLossSandboxProfile());
        // Positive control: re-enable only UDP bind. The probe still never sends
        // a datagram; it shows the EPERM above comes from UDP being switched off.
        await writeFile(widenedProfile, `${buildOpenCodeProcessLossSandboxProfile()}`
          + '(allow network-bind (local udp "localhost:*"))\n');

        const denied = await runSandboxed(realProfile, probePath);
        expect(denied.code).toBe(3);
        expect(denied.stdout).toContain("DENIED:EPERM");
        expect(denied.stdout).not.toContain("CONNECTED-WITHOUT-SEND");

        const allowed = await runSandboxed(widenedProfile, probePath);
        expect(allowed.code).toBe(0);
        expect(allowed.stdout).toContain("CONNECTED-WITHOUT-SEND");
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it("requires the fixture's URLs to name 127.0.0.1 literally", () => {
    expect(assertHostLocalFixtureUrl("http://127.0.0.1:4321/v1")).toBe("http://127.0.0.1:4321/v1");
    expect(() => assertHostLocalFixtureUrl("http://localhost:4321/v1")).toThrow(/127\.0\.0\.1/);
    expect(() => assertHostLocalFixtureUrl("http://192.168.1.10:4321/v1")).toThrow(/127\.0\.0\.1/);
    expect(() => assertHostLocalFixtureUrl("https://example.com/v1")).toThrow(/127\.0\.0\.1/);
    expect(() => assertHostLocalFixtureUrl("not a url")).toThrow(/not a valid URL/);
  });

  it.skipIf(!darwin)(
    "runs the pinned runner under the profile as the same PID with host-local networking only",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "paperclip ocpl sandbox "));
      try {
        const runnerPath = join(root, "pinned-paperclip-runnerd");
        await writeFile(runnerPath, FAKE_RUNNER_SOURCE, { mode: 0o755 });
        const shim = await prepareOpenCodeProcessLossSandbox({ root, runnerBinary: runnerPath });

        expect(shim.startsWith(`${root}${sep}`)).toBe(true);
        expect(shim.endsWith(`${sep}bin${sep}paperclip-runnerd`)).toBe(true);
        await access(shim, fsConstants.X_OK);
        const shimMode = await stat(shim);
        expect(shimMode.isFile()).toBe(true);
        expect(shimMode.mode & 0o111).not.toBe(0);
        const profile = await readFile(join(root, "opencode-process-loss.sb"), "utf8");
        expect(profile).toContain("(deny network*)");

        const listener = createServer((socket) => {
          socket.on("error", () => undefined);
          socket.end("ok");
        });
        await listen(listener, { port: 0, host: "127.0.0.1" });
        const address = listener.address();
        if (!address || typeof address === "string") throw new Error("The fixture listener did not bind");
        try {
          const args = ["--run-id", "run_fixture", "--state-dir", join(root, "state"), "--", "-p", "--hostname"];
          const run = await runProgram(shim, args, {
            ...process.env,
            OCPL_TEST_MODE: "connect",
            OCPL_TEST_PORT: String(address.port),
          });
          expect(run.code).toBe(0);
          expect(run.stdout).toContain("CONNECTED");
          const first = JSON.parse(run.stdout.split("\n")[0]!) as { pid: number; argv: string[] };
          // exec chain keeps one PID: bash shim -> sandbox-exec -> pinned runner.
          expect(first.pid).toBe(run.pid);
          // Option-looking arguments pass through to the runner untouched.
          expect(first.argv).toEqual(args);
        } finally {
          await close(listener);
        }

        // A Unix socket is a network operation the profile does not allow, so it
        // proves the shim really applies the profile instead of running bare.
        const unixPath = join(root, "runner-ipc.sock");
        const unixListener = createServer((socket) => {
          socket.on("error", () => undefined);
          socket.end();
        });
        await listen(unixListener, { path: unixPath });
        try {
          const denied = await runProgram(shim, [], {
            ...process.env,
            OCPL_TEST_MODE: "unix",
            OCPL_TEST_SOCKET: unixPath,
          });
          expect(denied.code).toBe(3);
          expect(denied.stdout).toContain("DENIED:EPERM");
        } finally {
          await close(unixListener);
        }

        // BASH_ENV control: unprivileged bash runs the inherited file, the
        // privileged shim does not.
        const sentinel = join(root, "bash-env-fired");
        const bashEnv = join(root, "bash-env.sh");
        await writeFile(bashEnv, `/usr/bin/touch ${shellWord(sentinel)}\n`);
        const plainBash = join(root, "plain-bash.sh");
        await writeFile(plainBash, "#!/bin/bash\nset -euo pipefail\nexit 0\n", { mode: 0o755 });
        const unprivileged = await runProgram(plainBash, [], { ...process.env, BASH_ENV: bashEnv });
        expect(unprivileged.code).toBe(0);
        await access(sentinel);
        await rm(sentinel, { force: true });

        const privileged = await runProgram(shim, [], { ...process.env, BASH_ENV: bashEnv });
        expect(privileged.code).toBe(0);
        await expect(access(sentinel)).rejects.toThrow();

        // PATH poisoning is ignored: the shim names /usr/bin/sandbox-exec itself.
        const poisonDirectory = join(root, "poison");
        const poisonSentinel = join(root, "poison-fired");
        await mkdir(poisonDirectory);
        await writeFile(
          join(poisonDirectory, "sandbox-exec"),
          `#!/bin/bash\n/usr/bin/touch ${shellWord(poisonSentinel)}\nexit 0\n`,
          { mode: 0o755 },
        );
        const poisoned = await runProgram(shim, [], {
          ...process.env,
          PATH: `${poisonDirectory}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        });
        expect(poisoned.code).toBe(0);
        await expect(access(poisonSentinel)).rejects.toThrow();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it.skipIf(!darwin)("rejects a runner that is not executable before writing a shim", async () => {
    const root = await mkdtemp(join(tmpdir(), "paperclip-ocpl-sandbox-"));
    try {
      const runnerPath = join(root, "pinned-paperclip-runnerd");
      await writeFile(runnerPath, "#!/bin/bash\nexit 0\n", { mode: 0o644 });
      await expect(prepareOpenCodeProcessLossSandbox({ root, runnerBinary: runnerPath }))
        .rejects.toThrow(/not executable/);
      await expect(access(join(root, "bin", "paperclip-runnerd"))).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
