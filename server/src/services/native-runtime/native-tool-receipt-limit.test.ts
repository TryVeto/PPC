import { randomUUID } from "node:crypto";
import { agents, companies, createDb, heartbeatRunEvents, heartbeatRuns } from "@paperclipai/db";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  startEmbeddedPostgresTestDatabase,
} from "../../__tests__/helpers/embedded-postgres.js";
import type { PrpEvent } from "../../vendor/paperclip-runner/index.js";
import { nativeSha256 } from "./canonical.js";
import {
  NATIVE_TOOL_RECEIPT_LIMIT_CODE,
  readPersistedNativeToolReceiptLimitStop,
} from "./native-tool-receipt-limit.js";

let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let db: ReturnType<typeof createDb>;
const companyId = randomUUID();
const agentId = randomUUID();
const run = {
  id: randomUUID(),
  companyId,
  runtimeMode: "native",
  runnerInstanceId: "runner",
  nativeSessionId: "session",
};

beforeAll(async () => {
  temporary = await startEmbeddedPostgresTestDatabase("native-receipt-stop-proof-");
  db = createDb(temporary.connectionString);
  await db.insert(companies).values({ id: companyId, name: "Receipt stop test", issuePrefix: "RST" });
  await db.insert(agents).values({ id: agentId, companyId, name: "Test worker", role: "general" });
  await db.insert(heartbeatRuns).values({ id: run.id, companyId, agentId });
}, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

afterAll(async () => { await temporary?.cleanup(); });

it("recognizes only matching, intact receipt-limit interruption evidence", async () => {
  const event: PrpEvent = {
    schema: "paperclip.prp.event.v1",
    schemaVersion: 1,
    runId: run.id,
    normalizedSessionId: run.nativeSessionId,
    sourceKind: "runner",
    sourceInstanceId: run.runnerInstanceId,
    sourceEventId: "receipt-stop",
    sourceSeq: 1,
    turnId: "receipt-limit-turn",
    eventType: "harness.diagnostic",
    priority: 1,
    emittedAt: "2026-01-01T00:00:00.000Z",
    payload: {
      code: "provider_interrupt_requested",
      reason: NATIVE_TOOL_RECEIPT_LIMIT_CODE,
      providerTurnId: "receipt-limit-turn",
      pendingCallIds: [],
    },
  };
  const unrelatedEvent = {
    ...event,
    sourceEventId: "unrelated-stop",
    sourceSeq: 2,
    turnId: "operator-stop-turn",
    payload: { ...event.payload, reason: "operator_stop", providerTurnId: "operator-stop-turn" },
  };
  const alteredEvent = { ...event, sourceEventId: "altered-stop", sourceSeq: 3, turnId: "altered-turn" };
  await db.insert(heartbeatRunEvents).values([event, unrelatedEvent, alteredEvent].map((item) => ({
    companyId,
    agentId,
    runId: run.id,
    seq: item.sourceSeq,
    eventType: item.eventType,
    sourceEventId: item.sourceEventId,
    sourceInstanceId: item.sourceInstanceId,
    sourceSeq: item.sourceSeq,
    sourcePayloadSha256: nativeSha256(item === alteredEvent ? event : item),
    payload: { prpEvent: item },
  })));

  await expect(readPersistedNativeToolReceiptLimitStop(db, run, "operator-stop-turn")).resolves.toBe(false);
  await expect(readPersistedNativeToolReceiptLimitStop(db, run, "altered-turn")).resolves.toBe(false);
  await expect(readPersistedNativeToolReceiptLimitStop(db, run, "other-turn")).resolves.toBe(false);
  await expect(readPersistedNativeToolReceiptLimitStop(db, run, "receipt-limit-turn")).resolves.toBe(true);
});
