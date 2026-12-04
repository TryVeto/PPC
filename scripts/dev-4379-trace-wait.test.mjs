import { test } from "node:test";
import assert from "node:assert/strict";
import {
  HARD_TIMEOUT_MS,
  INITIAL_BACKOFF_MS,
  MAX_BACKOFF_MS,
  TRACE_WAIT_INTERFACE,
  TraceWaitAbortedError,
  TraceWaitExhaustedError,
  TraceWaitRejectedError,
  waitForExactTrace,
} from "./dev-4379-trace-wait.mjs";

const ROOT = "root-exact";
const TRACE = "trace-exact";
const exactPredicate = (value) => value?.root === ROOT && value?.traceId === TRACE;
const exact = Object.freeze({ root: ROOT, traceId: TRACE, payload: "observed" });
const foreign = Object.freeze({ root: "root-other", traceId: TRACE, payload: "foreign" });

function virtualClock(start = 0) {
  let time = start;
  const sleeps = [];
  return {
    now: () => time,
    sleep: async (ms) => {
      sleeps.push(ms);
      time += ms;
    },
    sleeps,
    get time() {
      return time;
    },
  };
}

test("states the exact interface and its hard limits", () => {
  assert.equal(HARD_TIMEOUT_MS, 120_000);
  assert.equal(INITIAL_BACKOFF_MS, 1_000);
  assert.equal(MAX_BACKOFF_MS, 8_000);
  assert.equal(TRACE_WAIT_INTERFACE.name, "waitForExactTrace");
  assert.match(TRACE_WAIT_INTERFACE.signature, /waitForExactTrace\(\{ lookup, matches/);
  assert.ok(TRACE_WAIT_INTERFACE.retried.includes("missing"));
  assert.ok(TRACE_WAIT_INTERFACE.retried.includes("no-index"));
  assert.ok(TRACE_WAIT_INTERFACE.fatal.includes("auth"));
  assert.ok(TRACE_WAIT_INTERFACE.fatal.includes("malformed"));
  assert.match(TRACE_WAIT_INTERFACE.timeout, /120000ms/);
});

test("first check runs immediately, before any sleep", async () => {
  const clock = virtualClock();
  const result = await waitForExactTrace({
    lookup: async () => exact,
    matches: exactPredicate,
    now: clock.now,
    sleep: clock.sleep,
  });
  assert.equal(result, exact);
  assert.deepEqual(clock.sleeps, []);
});

test("matches late beyond the former 25s boundary with 1-2-4-8s backoff", async () => {
  const clock = virtualClock();
  let calls = 0;
  const result = await waitForExactTrace({
    lookup: async () => {
      calls += 1;
      return calls < 7 ? foreign : exact;
    },
    matches: exactPredicate,
    now: clock.now,
    sleep: clock.sleep,
  });

  assert.equal(result, exact);
  assert.equal(calls, 7);
  assert.deepEqual(clock.sleeps, [1000, 2000, 4000, 8000, 8000, 8000]);
  assert.equal(clock.time, 31_000);
  assert.ok(clock.time > 25_000, "the old 25s HTTP wait is not the limit");
});

test("retries missing and healthy no-index until the exact trace appears", async () => {
  const clock = virtualClock();
  const indexedPredicate = (value) => exactPredicate(value) && value.indexed !== false;
  let calls = 0;
  const result = await waitForExactTrace({
    lookup: async () => {
      calls += 1;
      if (calls === 1) return null;
      if (calls === 2) return { root: ROOT, traceId: TRACE, indexed: false };
      return exact;
    },
    matches: indexedPredicate,
    now: clock.now,
    sleep: clock.sleep,
  });

  assert.equal(result, exact);
  assert.equal(calls, 3);
  assert.deepEqual(clock.sleeps, [1000, 2000]);
});

test("retries a supplied transient HTTP failure, then matches", async () => {
  const clock = virtualClock();
  let calls = 0;
  const result = await waitForExactTrace({
    lookup: async () => {
      calls += 1;
      if (calls === 1) return { root: "other", traceId: "other" };
      if (calls === 2) {
        throw Object.assign(new Error("upstream busy"), { status: 503 });
      }
      return exact;
    },
    matches: exactPredicate,
    now: clock.now,
    sleep: clock.sleep,
  });

  assert.equal(result, exact);
  assert.equal(calls, 3);
});

test("treats auth and malformed failures as real errors without retrying", async () => {
  for (const [worker, reason] of [
    [async () => { throw Object.assign(new Error("unauthorized"), { status: 401 }); }, "auth"],
    [async () => { throw Object.assign(new Error("forbidden"), { status: 403 }); }, "auth"],
    [async () => { throw new TypeError("Unexpected token < in JSON"); }, "malformed"],
  ]) {
    let calls = 0;
    const clock = virtualClock();
    await assert.rejects(
      waitForExactTrace({
        lookup: async (...args) => {
          calls += 1;
          return worker(...args);
        },
        matches: exactPredicate,
        now: clock.now,
        sleep: clock.sleep,
      }),
      (error) => {
        assert.ok(error instanceof TraceWaitRejectedError);
        assert.equal(error.reason, reason);
        assert.equal(error.attempts, 1);
        assert.equal(error.interface, TRACE_WAIT_INTERFACE);
        return true;
      },
    );
    assert.equal(calls, 1);
    assert.deepEqual(clock.sleeps, []);
  }

  const clock = virtualClock();
  await assert.rejects(
    waitForExactTrace({
      lookup: async () => exact,
      matches: () => {
        throw new Error("predicate exploded");
      },
      now: clock.now,
      sleep: clock.sleep,
    }),
    (error) => error instanceof TraceWaitRejectedError && error.reason === "malformed",
  );
});

test("retries a wrapped Node fetch transport error", async () => {
  const clock = virtualClock();
  let calls = 0;
  assert.equal(await waitForExactTrace({
    lookup: async () => {
      if (++calls === 1) {
        throw new TypeError("fetch failed", { cause: Object.assign(new Error("connection reset"), { code: "ECONNRESET" }) });
      }
      return exact;
    },
    matches: exactPredicate,
    now: clock.now,
    sleep: clock.sleep,
  }), exact);
  assert.deepEqual(clock.sleeps, [1000]);
});

test("does not accept a reply after the hard deadline", async () => {
  const clock = virtualClock();
  await assert.rejects(waitForExactTrace({
    lookup: async () => {
      await clock.sleep(101);
      return exact;
    },
    matches: exactPredicate,
    timeoutMs: 100,
    now: clock.now,
    sleep: clock.sleep,
  }), TraceWaitExhaustedError);
});

test("ignores unrelated roots until the injected exact predicate is true", async () => {
  const clock = virtualClock();
  const observed = [];
  let calls = 0;
  const result = await waitForExactTrace({
    lookup: async () => {
      calls += 1;
      return calls < 3 ? foreign : exact;
    },
    matches: (value) => {
      observed.push(value?.root ?? null);
      return exactPredicate(value);
    },
    now: clock.now,
    sleep: clock.sleep,
  });

  assert.equal(result, exact);
  assert.deepEqual(observed, ["root-other", "root-other", ROOT]);
  assert.equal(calls, 3);
});

test("bounds a hung request, aborts its signal, and settles inside the cap", async () => {
  let signalSeen = null;
  const started = Date.now();
  await assert.rejects(
    waitForExactTrace({
      lookup: (signal) => {
        signalSeen = signal;
        return new Promise(() => {});
      },
      matches: exactPredicate,
      timeoutMs: 150,
      requestTimeoutMs: 25,
      initialBackoffMs: 10,
      maxBackoffMs: 20,
    }),
    (error) => {
      assert.ok(error instanceof TraceWaitExhaustedError);
      assert.equal(error.code, "TRACE_WAIT_EXHAUSTED");
      assert.ok(error.attempts >= 1);
      return true;
    },
  );
  const realElapsed = Date.now() - started;
  assert.ok(realElapsed < 1500, `hung lookup was not bounded: ${realElapsed}ms`);
  assert.equal(signalSeen?.aborted, true);
});

test("external abort settles even an uncooperative lookup", async () => {
  const controller = new AbortController();
  const run = waitForExactTrace({
    lookup: () => new Promise(() => {}),
    matches: exactPredicate,
    signal: controller.signal,
    requestTimeoutMs: 3000,
  });
  controller.abort();
  const settled = await Promise.race([
    run.catch(error => error.code),
    new Promise(resolve => {
      const timer = setTimeout(resolve, 500, "hung");
      timer.unref();
    }),
  ]);
  assert.equal(settled, "TRACE_WAIT_ABORTED");
});

test("a hung backoff cannot outlive the hard cap", async () => {
  const settled = await Promise.race([
    waitForExactTrace({
      lookup: async () => null,
      matches: exactPredicate,
      timeoutMs: 25,
      sleep: () => new Promise(() => {}),
    }).catch(error => error.code),
    new Promise(resolve => {
      const timer = setTimeout(resolve, 500, "hung");
      timer.unref();
    }),
  ]);
  assert.equal(settled, "TRACE_WAIT_EXHAUSTED");
});

test("caps timeoutMs at 120s including requests and sleeps", async () => {
  const clock = virtualClock();
  let calls = 0;
  await assert.rejects(
    waitForExactTrace({
      lookup: async () => {
        calls += 1;
        return foreign;
      },
      matches: exactPredicate,
      timeoutMs: 9e9,
      now: clock.now,
      sleep: clock.sleep,
    }),
    (error) => {
      assert.ok(error instanceof TraceWaitExhaustedError);
      assert.equal(error.timeoutMs, HARD_TIMEOUT_MS);
      assert.equal(error.elapsedMs, HARD_TIMEOUT_MS);
      assert.equal(error.attempts, calls);
      assert.equal(error.lastOutcome.status, "missing");
      return true;
    },
  );
  assert.equal(clock.time, 120_000);
  assert.ok(calls > 5);
});

test("aborts before the first check without calling lookup", async () => {
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  await assert.rejects(
    waitForExactTrace({
      lookup: async () => {
        calls += 1;
        return exact;
      },
      matches: exactPredicate,
      signal: controller.signal,
    }),
    (error) => error instanceof TraceWaitAbortedError,
  );
  assert.equal(calls, 0);
});

test("returns once, with no duplicate wake and no external network", async () => {
  const realFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = () => {
    fetchCalls += 1;
    throw new Error("the trace helper must not use the network");
  };
  try {
    let calls = 0;
    const attempts = [];
    const clock = virtualClock();
    const result = await waitForExactTrace({
      lookup: async () => {
        calls += 1;
        return calls < 2 ? foreign : exact;
      },
      matches: exactPredicate,
      now: clock.now,
      sleep: clock.sleep,
      onAttempt: (record) => attempts.push(record),
    });

    assert.equal(result, exact);
    assert.equal(calls, 2);
    assert.equal(fetchCalls, 0);
    assert.equal(attempts.length, 2);
    assert.equal(attempts.filter((record) => record.matched).length, 1);
    assert.equal(attempts.at(-1).status, "matched");
    assert.equal(calls, 2, "no lookup after the match");
  } finally {
    globalThis.fetch = realFetch;
  }
});
