import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { heartbeatRuns, personVerdicts } from "@paperclipai/db";
import type { PersonVerdictReceipt } from "@paperclipai/shared";
import { eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { createIsolatedTestHome } from "../__tests__/helpers/isolated-test-home.js";
import { createM2LangfuseVerdicts } from "./m2-langfuse-verdict.js";
import { deliverM2PersonVerdicts } from "./m2-person-verdict-outbox.js";

const direct = "http://127.0.0.1:3300";
const viaOldMac = "http://127.0.0.1:13300";
const optIn = process.env.PAPERCLIP_LIVE_M2_FORWARD_OUTAGE === "1";
const oldMacHostKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIP1mo0hk1Nk0bkk0mWrRa9J8uG69dKfuHiGfiHIGT0TU";

function projectKeys(): [string, string] {
  try {
    const keys = JSON.parse(execFileSync("docker", [
      "exec", "langfuse-langfuse-web-1", "node", "-e",
      "process.stdout.write(JSON.stringify(['PUBLIC','SECRET'].map(k=>process.env['LANGFUSE_INIT_PROJECT_'+k+'_KEY'])))",
    ], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 15_000 })) as [string, string];
    if (keys.every(key => typeof key === "string" && key.length > 0)) return keys;
  } catch {
    // Docker output can contain credentials and is intentionally withheld.
  }
  throw new Error("Local synthetic Langfuse project keys unavailable");
}

// The SSH session is both the lab's route to Old-Macbook loopback and the
// recovery guard. An EOF, timeout, or signal on that session restores the
// service; Langfuse and the production Paperclip database are never stopped.
const manageOutage = `
set -euo pipefail
test "$(/bin/hostname -s)" = Old-Macbook
test "$(id -un)" = seb
label=com.tryveto.ppc-langfuse-forward
domain="gui/$(id -u)"
plist="$HOME/Library/LaunchAgents/$label.plist"
test -f "$plist"
launchctl print "$domain/$label" | grep -q 'job state = running'
curl -fsS --max-time 3 http://127.0.0.1:3300/api/public/health >/dev/null
restore() {
  if ! launchctl print "$domain/$label" >/dev/null 2>&1; then
    launchctl bootstrap "$domain" "$plist"
  fi
  # An SSH login can bootstrap a GUI job without launchd scheduling it yet.
  # Kick it without -k so the exit trap cannot interrupt a recovered listener.
  launchctl kickstart "$domain/$label"
}
trap restore EXIT
trap 'exit 1' HUP INT TERM
launchctl bootout "$domain/$label"
if /usr/sbin/lsof -nP -iTCP:3300 -sTCP:LISTEN; then exit 1; fi
echo FORWARD_DOWN
IFS= read -r -t 70 instruction
test "$instruction" = restore
restore
for ((attempt=0;attempt<18;attempt++)); do
  if curl -fsS --max-time 2 http://127.0.0.1:3300/api/public/health >/dev/null 2>&1; then
    echo FORWARD_UP
    IFS= read -r -t 110 _ || true
    exit 0
  fi
  sleep 1
done
echo "Restored LaunchAgent did not become healthy" >&2
launchctl print "$domain/$label" | grep -E 'state =|runs =|last exit code =' >&2 || true
exit 1`;

it.skipIf(!optIn)("keeps a sent-back note while the actual Old-Macbook forward is down and delivers one score after recovery", async () => {
  expect(execFileSync("/bin/hostname", ["-s"], { encoding: "utf8" }).trim()).toBe("Little-Macbook");
  for (const name of ["DATABASE_URL", "PAPERCLIP_TEST_DATABASE_URL", "PAPERCLIP_TEST_POSTGRES_ADMIN_URL"]) {
    if (process.env[name]) throw new Error("Refusing to run with an external database override");
  }
  const [publicKey, secretKey] = projectKeys();
  const authorization = `Basic ${Buffer.from(`${publicKey}:${secretKey}`).toString("base64")}`;
  async function api(origin: string, path: string, payload?: unknown) {
    const response = await fetch(`${origin}/api/public/${path}`, {
      method: payload ? "POST" : "GET",
      headers: { authorization, "content-type": "application/json", "x-langfuse-ingestion-version": "4" },
      ...(payload ? { body: JSON.stringify(payload) } : {}),
      redirect: "error", signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) throw new Error(`Synthetic Langfuse API returned ${response.status}`);
    return response.json();
  }
  expect((await api(direct, "projects")).data.map((project: { id: string }) => project.id)).toEqual(["paperclip"]);

  const home = createIsolatedTestHome();
  const scratch = await mkdtemp(join(tmpdir(), "paperclip-synthetic-forward-"));
  vi.stubEnv("PAPERCLIP_HOME", join(home.home, "instance"));
  vi.stubEnv("PAPERCLIP_TELEMETRY_DISABLED", "1");
  vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY", randomBytes(32).toString("base64"));
  let closeLab: (() => Promise<void>) | undefined;
  try {
    const { startRunnerApiTestServer } = await import("../__tests__/helpers/runner-api-server.js");
    const lab = await startRunnerApiTestServer({ deploymentMode: "local_trusted" });
    closeLab = lab.close;
    const { runId, agentId, companyId } = await lab.fixture({ disableWakeOnDemand: true });
    const [run] = await lab.db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() })
      .where(eq(heartbeatRuns.id, runId)).returning();
    if (!run?.issueKey || !run.runNumber) throw new Error("Disposable run is missing its M1 join");
    const traceId = randomBytes(16).toString("hex");
    const at = BigInt(Date.now()) * 1_000_000n;
    const attrs = Object.entries({
      "langfuse.environment": "synthetic",
      "langfuse.session.id": run.issueKey,
      "langfuse.trace.metadata.runNumber": run.runNumber,
      "langfuse.trace.metadata.agentId": agentId,
      "paperclip.run.id": runId,
      "paperclip.company.id": companyId,
    }).map(([key, value]) => ({ key, value: typeof value === "number" ? { doubleValue: value } : { stringValue: value } }));
    await api(direct, "otel/v1/traces", { resourceSpans: [{ scopeSpans: [{
      scope: { name: "synthetic-m2-forward-outage" },
      spans: [{
        name: "synthetic-m2-forward-outage", traceId, spanId: randomBytes(8).toString("hex"),
        startTimeUnixNano: String(at), endTimeUnixNano: String(at + 10_000_000n), attributes: attrs,
      }],
    }] }] });
    await vi.waitFor(async () => {
      const observations = await api(direct, `v2/observations?traceId=${traceId}&fields=basic`);
      expect(observations.data).toEqual(expect.arrayContaining([expect.objectContaining({
        traceId, environment: "synthetic", sessionId: run.issueKey,
      })]));
    }, { timeout: 20_000, interval: 500 });

    const pin = join(scratch, "known_hosts");
    await writeFile(pin, `ppc-langfuse-old ${oldMacHostKey}\n`, { mode: 0o600 });
    const child = spawn("/usr/bin/ssh", [
      "-4", "-F", "/dev/null", "-T", "-i", join(homedir(), ".ssh", "paperclip_mbp"),
      "-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8",
      "-o", "StrictHostKeyChecking=yes", "-o", "UpdateHostKeys=no", "-o", "GlobalKnownHostsFile=/dev/null",
      "-o", "HostKeyAlias=ppc-langfuse-old", "-o", `UserKnownHostsFile=${pin}`,
      "-o", "ExitOnForwardFailure=yes", "-o", "ServerAliveInterval=10",
      "-L", "127.0.0.1:13300:127.0.0.1:3300", "seb@old-macbook.local",
      `/bin/bash -c '${manageOutage.replaceAll("'", "'\\''")}'`,
    ], { stdio: ["pipe", "pipe", "inherit"] });
    // An early remote exit is a failed proof, not a reason to crash before cleanup.
    child.stdin.on("error", () => undefined);
    const closed = once(child, "close");
    void closed.catch(() => undefined);
    const stdout = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    async function phase(expected: string) {
      const timeout = AbortSignal.timeout(25_000);
      const result = await Promise.race([
        stdout.next(),
        once(timeout, "abort").then(() => { throw new Error(`Timed out waiting for ${expected}`); }),
      ]);
      expect(result.value).toBe(expected);
    }
    let restored = false;
    try {
      await phase("FORWARD_DOWN");
      await expect(fetch(`${viaOldMac}/api/public/health`, { signal: AbortSignal.timeout(3_000) })).rejects.toThrow();
      const decision = { value: "sent_back", note: "synthetic: retain this note across SSH outage", decidedAt: new Date().toISOString() };
      async function submit() {
        const response = await fetch(`${lab.apiUrl}/api/heartbeat-runs/${runId}/person-verdict`, {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(decision),
          signal: AbortSignal.timeout(5_000),
        });
        expect(response.status).toBe(202);
        return response.json() as Promise<PersonVerdictReceipt>;
      }
      const receipt = await submit();
      expect(receipt).toMatchObject({ deliveryStatus: "pending", traceId: null, scoreId: null });
      expect(await submit()).toEqual(receipt);
      const verdict = () => lab.db.select().from(personVerdicts).where(eq(personVerdicts.runId, runId));
      expect(await verdict()).toMatchObject([{ id: receipt.verdictId, note: decision.note, deliveredAt: null }]);
      const transport = createM2LangfuseVerdicts({
        PAPERCLIP_M2_LANGFUSE_COMPANY_ID: companyId,
        PAPERCLIP_M2_LANGFUSE_URL: viaOldMac,
        PAPERCLIP_M2_LANGFUSE_PUBLIC_KEY: publicKey,
        PAPERCLIP_M2_LANGFUSE_SECRET_KEY: secretKey,
      }, async (resource, init) => {
        const request = new Request(resource, init);
        const url = new URL(request.url);
        if (url.origin !== viaOldMac || request.redirect !== "error") throw new Error("Synthetic relay only");
        if (request.method === "POST") {
          const [payload, ...extra] = await request.clone().json();
          if (extra.length || url.pathname !== "/api/public/scores" || payload?.traceId !== traceId || payload.environment !== "synthetic") {
            throw new Error("Refused to write outside the synthetic trace");
          }
        }
        return fetch(request);
      });
      await deliverM2PersonVerdicts(lab.db, { companyId, transport });
      const [failed] = await verdict();
      expect(failed).toMatchObject({ attempts: 1, deliveredAt: null, note: decision.note });
      if (!failed) throw new Error("Pending verdict disappeared");
      expect(failed.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());

      child.stdin.write("restore\n");
      await phase("FORWARD_UP");
      restored = true;
      expect((await api(viaOldMac, "health")).status).toBe("OK");
      // Advance only the worker's clock to its persisted deadline.
      const advance = () => new Date(Math.max(Date.now(), failed.nextAttemptAt.getTime() + 1));
      await deliverM2PersonVerdicts(lab.db, { companyId, transport, now: advance });
      await deliverM2PersonVerdicts(lab.db, { companyId, transport, now: advance });
      const [delivered] = await verdict();
      expect(delivered).toMatchObject({ traceId, note: decision.note, deliveredAt: expect.any(Date) });
      expect(await submit()).toEqual({
        ...receipt,
        deliveryStatus: "delivered",
        traceId,
        scoreId: delivered!.scoreId,
      });
      const query = new URLSearchParams({ traceId, name: "paperclip.person_verdict", fields: "details,subject" });
      await vi.waitFor(async () => {
        const { data } = await api(viaOldMac, `v3/scores?${query}`);
        expect(data).toHaveLength(1);
        expect(data[0]).toMatchObject({
          id: delivered?.scoreId, value: "sent_back", comment: decision.note,
          environment: "synthetic", metadata: { source: "person" }, subject: { kind: "trace", id: traceId },
        });
      }, { timeout: 60_000, interval: 500 });
      console.log(JSON.stringify({ outage: "Old-Macbook SSH forward", scores: 1, notePreserved: true, trace: `${direct}/project/paperclip/traces/${traceId}` }));
    } finally {
      child.stdin.end(restored ? "finish\n" : "restore\n");
      // Fetch keeps the forwarded TCP session alive. Once Old-Macbook has
      // confirmed recovery, close the relay rather than waiting for idle EOF.
      if (restored) child.kill("SIGTERM");
      await closed;
    }
  } finally {
    try {
      await closeLab?.();
    } finally {
      vi.unstubAllEnvs();
      home.cleanup();
      await rm(scratch, { recursive: true, force: true });
    }
  }
}, 180_000);
