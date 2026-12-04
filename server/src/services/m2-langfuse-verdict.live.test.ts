import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { createM2LangfuseVerdicts } from "./m2-langfuse-verdict.js";

const origin = "http://127.0.0.1:3300";

it.skipIf(process.env.PAPERCLIP_LIVE_M2_VERDICT !== "1")(
  "records distinct human verdicts on synthetic M1 traces and leaves the critic score separate",
  async () => {
    let publicKey: string | undefined;
    let secretKey: string | undefined;
    try {
      [publicKey, secretKey] = JSON.parse(execFileSync("docker", [
        "exec", "langfuse-langfuse-web-1", "node", "-e",
        "process.stdout.write(JSON.stringify(['PUBLIC','SECRET'].map(k=>process.env['LANGFUSE_INIT_PROJECT_'+k+'_KEY'])))",
      ], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 15_000 })) as string[];
    } catch {
      throw new Error("Could not read the local Langfuse qualification credentials");
    }
    if (!publicKey || !secretKey) throw new Error("Missing local Langfuse project keys");
    const authorization = `Basic ${Buffer.from(`${publicKey}:${secretKey}`).toString("base64")}`;
    async function api(path: string, payload?: object) {
      const response = await fetch(`${origin}/api/public/${path}`, {
        method: payload ? "POST" : "GET",
        headers: { authorization, "content-type": "application/json", "x-langfuse-ingestion-version": "4" },
        body: payload && JSON.stringify(payload),
        signal: AbortSignal.timeout(5_000),
        redirect: "error",
      });
      expect(response.status, `Langfuse status for ${path.split("?")[0]}`).toBeGreaterThanOrEqual(200);
      expect(response.status, `Langfuse status for ${path.split("?")[0]}`).toBeLessThan(300);
      return response.json();
    }
    const projects = await api("projects");
    // Refuse to seed if the key routes to any other project.
    expect(projects.data.map((project: { id: string }) => project.id)).toEqual(["paperclip"]);

    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueKey = `SYNTHETIC-${randomBytes(10).toString("hex")}`;
    const fixtures = [1, 2].map((runNumber) => ({
      id: randomUUID(), companyId, agentId, issueKey, runNumber,
      traceId: randomBytes(16).toString("hex"),
    }));
    const actorId = "synthetic-person";
    const attribute = (key: string, value: string | number) => ({
      key,
      value: typeof value === "string" ? { stringValue: value } : { intValue: String(value) },
    });
    const start = BigInt(Date.now() - 1000) * 1_000_000n;
    await api("otel/v1/traces", {
      resourceSpans: [{
        resource: { attributes: [attribute("service.name", "synthetic-m2-verdict")] },
        scopeSpans: [{
          scope: { name: "synthetic-m2-verdict" },
          spans: fixtures.map((run) => ({
            traceId: run.traceId,
            spanId: randomBytes(8).toString("hex"),
            name: "synthetic-m2-verdict",
            startTimeUnixNano: String(start),
            endTimeUnixNano: String(start + 10_000_000n),
            attributes: [
              attribute("langfuse.environment", "synthetic"),
              attribute("langfuse.session.id", issueKey),
              attribute("langfuse.trace.metadata.runNumber", run.runNumber),
              attribute("langfuse.trace.metadata.agentId", agentId),
              attribute("paperclip.run.id", run.id),
              attribute("paperclip.company.id", companyId),
            ],
          })),
        }],
      }],
    });
    const readObservations = new URLSearchParams({ sessionId: issueKey, fields: "basic,metadata,trace_context" });
    await vi.waitFor(async () => {
      const observations = await api(`v2/observations?${readObservations}`);
      for (const run of fixtures) {
        expect(observations.data).toEqual(expect.arrayContaining([expect.objectContaining({
          traceId: run.traceId, sessionId: issueKey, isRootObservation: true, environment: "synthetic",
          metadata: expect.objectContaining({
            runNumber: run.runNumber, agentId,
            "attributes.paperclip.run.id": run.id,
            "attributes.paperclip.company.id": companyId,
          }),
        })]));
      }
    }, { timeout: 30_000, interval: 1_000 });

    const writer = createM2LangfuseVerdicts({
      PAPERCLIP_M2_LANGFUSE_COMPANY_ID: companyId,
      PAPERCLIP_M2_LANGFUSE_URL: origin,
      PAPERCLIP_M2_LANGFUSE_PUBLIC_KEY: publicKey,
      PAPERCLIP_M2_LANGFUSE_SECRET_KEY: secretKey,
    }, (resource, init) => {
      const request = new Request(resource, init);
      const url = new URL(request.url);
      if (url.origin !== origin || request.redirect !== "error") throw new Error("Live fixture restricted to loopback");
      if (request.method === "POST") {
        return request.clone().json().then((scores: Array<{ traceId?: string; environment?: string }>) => {
          if (url.pathname !== "/api/public/scores" || !Array.isArray(scores) || scores.length !== 1 ||
              scores[0]?.environment !== "synthetic" || !fixtures.some((row) => row.traceId === scores[0]?.traceId)) {
            throw new Error("Live fixture refused a write outside its synthetic trace scope");
          }
          return fetch(request);
        });
      }
      if (request.method !== "GET") throw new Error("Unexpected live fixture request");
      return fetch(request);
    });
    const criticId = randomUUID();
    await api("scores", [{
      id: criticId, traceId: fixtures[1]!.traceId, environment: "synthetic",
      name: "synthetic.critic", value: 0.75, dataType: "NUMERIC",
    }]);
    const accepted = { value: "accepted", note: "synthetic accepted note", decidedAt: new Date().toISOString() } as const;
    const sentBack = { value: "sent_back", note: "synthetic revision note", decidedAt: new Date().toISOString() } as const;
    const one = await writer.write(fixtures[0]!, accepted, actorId);
    const two = await writer.write(fixtures[1]!, sentBack, actorId);
    expect(await writer.write(fixtures[1]!, sentBack, actorId)).toEqual(two);
    expect(one.traceId).toBe(fixtures[0]!.traceId);
    expect(two.traceId).toBe(fixtures[1]!.traceId);
    const readScores = new URLSearchParams({ id: `${one.scoreId},${two.scoreId},${criticId}`, fields: "details,subject" });
    await vi.waitFor(async () => {
      const { data } = await api(`v3/scores?${readScores}`);
      expect(data).toHaveLength(3);
      for (const [receipt, decision] of [[one, accepted], [two, sentBack]] as const) {
        expect(data.find((row: { id: string }) => row.id === receipt.scoreId)).toMatchObject({
          name: "paperclip.person_verdict", dataType: "CATEGORICAL", value: decision.value,
          comment: decision.note, subject: { kind: "trace", id: receipt.traceId }, environment: "synthetic",
          metadata: { source: "person" },
        });
      }
      expect(data.find((row: { id: string }) => row.id === criticId)).toMatchObject({
        name: "synthetic.critic", dataType: "NUMERIC", value: 0.75,
        subject: { kind: "trace", id: two.traceId },
      });
    }, { timeout: 90_000, interval: 2_000 });
    console.log(JSON.stringify({
      environment: "synthetic", issueKey,
      accepted: `${origin}/project/paperclip/traces/${one.traceId}`,
      sentBack: `${origin}/project/paperclip/traces/${two.traceId}`,
    }));
  },
  150_000,
);
