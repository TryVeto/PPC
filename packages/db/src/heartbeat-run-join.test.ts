import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import postgres from "postgres";
import { afterEach, describe, expect, it } from "vitest";
import { applyPendingMigrations } from "./client.js";
import {
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./test-embedded-postgres.js";

const cleanups: Array<() => Promise<void>> = [];
const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;
const migrationFile = "0535_curvy_reavers.sql";

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

type JoinFields = {
  run_number: number | null;
  issue_key: string | null;
  recipe_id: string | null;
  recipe_version: number | null;
};

describeEmbeddedPostgres("issue run join", () => {
  it(
    "allocates one ordinal per issue execution and pins the recipe by trigger",
    async () => {
      const database = await startEmbeddedPostgresTestDatabase("heartbeat-run-join-");
      cleanups.push(database.cleanup);
      const sql = postgres(database.connectionString, { max: 2, onnotice: () => {} });
      cleanups.push(async () => sql.end());

      const [company] = await sql`
        INSERT INTO companies(name, issue_prefix) VALUES ('Join fixture', 'JOIN') RETURNING id
      `;
      const [foreign] = await sql`
        INSERT INTO companies(name, issue_prefix) VALUES ('Foreign fixture', 'FRN') RETURNING id
      `;
      const [agent] = await sql`
        INSERT INTO agents(company_id, name) VALUES (${company!.id}, 'Join fixture') RETURNING id
      `;
      const [foreignAgent] = await sql`
        INSERT INTO agents(company_id, name) VALUES (${foreign!.id}, 'Foreign fixture') RETURNING id
      `;

      const [keyedIssue] = await sql`
        INSERT INTO issues(company_id, title, issue_number, identifier, recipe_id, recipe_version)
        VALUES (${company!.id}, 'Keyed task', 1, 'JOIN-1', 'recipe-a', 3) RETURNING id
      `;
      const [plainIssue] = await sql`
        INSERT INTO issues(company_id, title, issue_number, identifier)
        VALUES (${company!.id}, 'Recipe-less task', 2, 'JOIN-2') RETURNING id
      `;
      const [unkeyedIssue] = await sql`
        INSERT INTO issues(company_id, title) VALUES (${company!.id}, 'Chat thread') RETURNING id
      `;

      // A first numbered run takes ordinal 1 and copies the current pin.
      const [first] = await sql<JoinFields[]>`
        INSERT INTO heartbeat_runs(company_id, agent_id, issue_id, scope_kind)
        VALUES (${company!.id}, ${agent!.id}, ${keyedIssue!.id}, 'issue')
        RETURNING run_number, issue_key, recipe_id, recipe_version
      `;
      expect(first).toEqual({
        run_number: 1,
        issue_key: "JOIN-1",
        recipe_id: "recipe-a",
        recipe_version: 3,
      });

      // The same task's next run increments on the issue row itself.
      const [second] = await sql<JoinFields[]>`
        INSERT INTO heartbeat_runs(company_id, agent_id, issue_id, scope_kind)
        VALUES (${company!.id}, ${agent!.id}, ${keyedIssue!.id}, 'issue')
        RETURNING run_number, issue_key, recipe_id, recipe_version
      `;
      expect(second).toMatchObject({ run_number: 2, issue_key: "JOIN-1", recipe_id: "recipe-a", recipe_version: 3 });

      // Supplied join values are never trusted: the trigger overwrites them all.
      const [spoofed] = await sql<JoinFields[]>`
        INSERT INTO heartbeat_runs(
          company_id, agent_id, issue_id, scope_kind,
          run_number, issue_key, recipe_id, recipe_version
        )
        VALUES (${company!.id}, ${agent!.id}, ${keyedIssue!.id}, 'issue', 999, 'SPOOFED-999', 'spoof', 999)
        RETURNING run_number, issue_key, recipe_id, recipe_version
      `;
      expect(spoofed).toEqual({
        run_number: 3,
        issue_key: "JOIN-1",
        recipe_id: "recipe-a",
        recipe_version: 3,
      });

      // A continuation writes the same row and keeps its ordinal.
      const [continuation] = await sql`
        UPDATE heartbeat_runs SET status = 'running', continuation_attempt = 1
        WHERE company_id = ${company!.id} AND issue_id = ${keyedIssue!.id} AND run_number = 1
        RETURNING run_number, issue_key, recipe_id, recipe_version
      `;
      expect(continuation).toMatchObject({ run_number: 1, issue_key: "JOIN-1", recipe_id: "recipe-a", recipe_version: 3 });

      // Tasks without a predecessor pin take the task's current recipe.
      await sql`
        UPDATE issues SET recipe_id = 'recipe-b', recipe_version = 1 WHERE id = ${keyedIssue!.id}
      `;
      const [withoutPredecessor] = await sql<JoinFields[]>`
        INSERT INTO heartbeat_runs(company_id, agent_id, issue_id, scope_kind)
        VALUES (${company!.id}, ${agent!.id}, ${keyedIssue!.id}, 'issue')
        RETURNING run_number, issue_key, recipe_id, recipe_version
      `;
      expect(withoutPredecessor).toMatchObject({ run_number: 4, issue_key: "JOIN-1", recipe_id: "recipe-b", recipe_version: 1 });

      // A retry is a new execution: a fresh ordinal, but the original pin even
      // after the issue's current recipe changed.
      const [firstRunId] = await sql`
        SELECT id FROM heartbeat_runs
        WHERE company_id = ${company!.id} AND issue_id = ${keyedIssue!.id} AND run_number = 1
      `;
      await sql`
        UPDATE issues SET recipe_id = 'recipe-c', recipe_version = 2 WHERE id = ${keyedIssue!.id}
      `;
      const [retryFromOriginal] = await sql<JoinFields[]>`
        INSERT INTO heartbeat_runs(
          company_id, agent_id, issue_id, scope_kind, retry_of_run_id, status
        )
        VALUES (${company!.id}, ${agent!.id}, ${keyedIssue!.id}, 'issue', ${firstRunId!.id}, 'queued')
        RETURNING run_number, issue_key, recipe_id, recipe_version
      `;
      expect(retryFromOriginal).toEqual({
        run_number: 5,
        issue_key: "JOIN-1",
        recipe_id: "recipe-a",
        recipe_version: 3,
      });

      // A company run cannot reveal an issue key via a predecessor reference.
      const [retryWithoutIssue] = await sql<JoinFields[]>`
        INSERT INTO heartbeat_runs(
          company_id, agent_id, retry_of_run_id, status
        )
        VALUES (${company!.id}, ${agent!.id}, ${firstRunId!.id}, 'queued')
        RETURNING run_number, issue_key, recipe_id, recipe_version
      `;
      expect(retryWithoutIssue).toEqual({
        run_number: null,
        issue_key: null,
        recipe_id: null,
        recipe_version: null,
      });

      // A recipe-less task stays recipe-less and a retry preserves that absence
      // even after the task later gains a recipe.
      const [plainRun] = await sql<JoinFields[]>`
        INSERT INTO heartbeat_runs(company_id, agent_id, issue_id, scope_kind)
        VALUES (${company!.id}, ${agent!.id}, ${plainIssue!.id}, 'issue')
        RETURNING run_number, issue_key, recipe_id, recipe_version
      `;
      expect(plainRun).toEqual({ run_number: 1, issue_key: "JOIN-2", recipe_id: null, recipe_version: null });

      await sql`
        UPDATE issues SET recipe_id = 'late-recipe', recipe_version = 1 WHERE id = ${plainIssue!.id}
      `;
      const [plainRunId] = await sql`
        SELECT id FROM heartbeat_runs
        WHERE company_id = ${company!.id} AND issue_id = ${plainIssue!.id} AND run_number = 1
      `;
      const [plainRetry] = await sql<JoinFields[]>`
        INSERT INTO heartbeat_runs(
          company_id, agent_id, issue_id, scope_kind, retry_of_run_id, status
        )
        VALUES (${company!.id}, ${agent!.id}, ${plainIssue!.id}, 'issue', ${plainRunId!.id}, 'queued')
        RETURNING run_number, issue_key, recipe_id, recipe_version
      `;
      expect(plainRetry).toEqual({ run_number: 2, issue_key: "JOIN-2", recipe_id: null, recipe_version: null });

      // Deleting a task nulls the FK binding but keeps the run's join history.
      await sql`DELETE FROM issues WHERE id = ${plainIssue!.id}`;
      const preservedAfterDelete = await sql`
        SELECT issue_id, run_number, issue_key, recipe_id, recipe_version
        FROM heartbeat_runs
        WHERE company_id = ${company!.id} AND issue_key = 'JOIN-2'
        ORDER BY run_number
      `;
      expect(preservedAfterDelete.map((row) => row.issue_id)).toEqual([null, null]);
      expect(preservedAfterDelete.map((row) => row.run_number)).toEqual([1, 2]);
      expect(preservedAfterDelete.every((row) => row.recipe_id === null && row.recipe_version === null)).toBe(true);

      // Issue-less, unkeyed and cross-company bindings stay null.
      const [companyRun] = await sql<JoinFields[]>`
        INSERT INTO heartbeat_runs(company_id, agent_id)
        VALUES (${company!.id}, ${agent!.id})
        RETURNING run_number, issue_key, recipe_id, recipe_version
      `;
      expect(companyRun).toEqual({ run_number: null, issue_key: null, recipe_id: null, recipe_version: null });

      const [unkeyedRun] = await sql<JoinFields[]>`
        INSERT INTO heartbeat_runs(company_id, agent_id, issue_id, scope_kind)
        VALUES (${company!.id}, ${agent!.id}, ${unkeyedIssue!.id}, 'issue')
        RETURNING run_number, issue_key, recipe_id, recipe_version
      `;
      expect(unkeyedRun).toEqual({ run_number: null, issue_key: null, recipe_id: null, recipe_version: null });

      const [crossCompanyRun] = await sql<JoinFields[]>`
        INSERT INTO heartbeat_runs(company_id, agent_id, issue_id, scope_kind)
        VALUES (${foreign!.id}, ${foreignAgent!.id}, ${keyedIssue!.id}, 'issue')
        RETURNING run_number, issue_key, recipe_id, recipe_version
      `;
      expect(crossCompanyRun).toEqual({ run_number: null, issue_key: null, recipe_id: null, recipe_version: null });
      const [keyedCounter] = await sql`
        SELECT run_counter FROM issues WHERE id = ${keyedIssue!.id}
      `;
      expect(keyedCounter!.run_counter).toBe(5);

      // The ordinal is unique per company and issue when a writer bypasses the
      // trigger, and null ordinals are not constrained.
      await sql.unsafe("ALTER TABLE heartbeat_runs DISABLE TRIGGER paperclip_heartbeat_run_join");
      try {
        await expect(sql`
          INSERT INTO heartbeat_runs(company_id, agent_id, issue_id, scope_kind, run_number)
          VALUES (${company!.id}, ${agent!.id}, ${keyedIssue!.id}, 'issue', 2)
        `).rejects.toMatchObject({ code: "23505" });
      } finally {
        await sql.unsafe("ALTER TABLE heartbeat_runs ENABLE TRIGGER paperclip_heartbeat_run_join");
      }

      // Historical rows are backfilled deterministically in arrival order with
      // a run-id tie-break, keep a null recipe, and advance the issue counter.
      const [legacyIssueId] = await sql`
        INSERT INTO issues(company_id, title, issue_number, identifier, recipe_id, recipe_version)
        VALUES (${company!.id}, 'Legacy task', 3, 'JOIN-3', 'recipe-current', 9) RETURNING id
      `;
      await sql.unsafe("ALTER TABLE heartbeat_runs DISABLE TRIGGER paperclip_heartbeat_run_join");
      try {
        const legacyRuns = [
          { id: "00000000-0000-0000-0000-000000000003", createdAt: "2026-01-01T00:00:00Z" },
          { id: "00000000-0000-0000-0000-000000000001", createdAt: "2026-01-01T00:00:00Z" },
          { id: "00000000-0000-0000-0000-000000000002", createdAt: "2026-01-01T00:00:00Z" },
        ];
        for (const run of legacyRuns) {
          await sql`
            INSERT INTO heartbeat_runs(id, company_id, agent_id, issue_id, scope_kind, created_at)
            VALUES (${run.id}, ${company!.id}, ${agent!.id}, ${legacyIssueId!.id}, 'issue', ${run.createdAt})
          `;
        }
        // A late-bound row can lack a number even though this issue already
        // has live allocations. Replaying the backfill must append it.
        await sql`
          INSERT INTO heartbeat_runs(id, company_id, agent_id, issue_id, scope_kind)
          VALUES ('00000000-0000-0000-0000-000000000008', ${company!.id}, ${agent!.id}, ${keyedIssue!.id}, 'issue')
        `;
        // An unkeyed legacy row stays null.
        await sql`
          INSERT INTO heartbeat_runs(company_id, agent_id, issue_id, scope_kind)
          VALUES (${company!.id}, ${agent!.id}, ${unkeyedIssue!.id}, 'issue')
        `;
        // A foreign issue binding is dropped by the scope trigger and never
        // contributes an ordinal through the backfill.
        await sql`
          INSERT INTO heartbeat_runs(id, company_id, agent_id, issue_id, scope_kind)
          VALUES ('00000000-0000-0000-0000-000000000009', ${company!.id}, ${agent!.id}, ${foreign!.id}, 'issue')
        `;
      } finally {
        await sql.unsafe("ALTER TABLE heartbeat_runs ENABLE TRIGGER paperclip_heartbeat_run_join");
      }

      // Replay through the real migration runner with mixed old and new rows.
      const migration = await readFile(new URL(`./migrations/${migrationFile}`, import.meta.url), "utf8");
      const migrationHash = createHash("sha256").update(migration).digest("hex");
      await sql`DELETE FROM drizzle.__drizzle_migrations WHERE hash = ${migrationHash}`;
      await applyPendingMigrations(database.connectionString);
      const [lateBound] = await sql`
        SELECT run_number, issue_key, recipe_id, recipe_version
        FROM heartbeat_runs WHERE id = '00000000-0000-0000-0000-000000000008'
      `;
      expect(lateBound).toEqual({ run_number: 6, issue_key: "JOIN-1", recipe_id: null, recipe_version: null });

      const backfilled = await sql`
        SELECT id, run_number, issue_key, recipe_id, recipe_version
        FROM heartbeat_runs
        WHERE company_id = ${company!.id} AND issue_id = ${legacyIssueId!.id}
        ORDER BY run_number
      `;
      expect(backfilled.map((row) => row.id)).toEqual([
        "00000000-0000-0000-0000-000000000001",
        "00000000-0000-0000-0000-000000000002",
        "00000000-0000-0000-0000-000000000003",
      ]);
      expect(backfilled.map((row) => row.run_number)).toEqual([1, 2, 3]);
      expect(backfilled.every((row) => row.issue_key === "JOIN-3")).toBe(true);
      expect(backfilled.every((row) => row.recipe_id === null && row.recipe_version === null)).toBe(true);

      const [legacyCounter] = await sql`
        SELECT run_counter FROM issues WHERE id = ${legacyIssueId!.id}
      `;
      expect(legacyCounter!.run_counter).toBe(3);
      const [nullOrdinals] = await sql`
        SELECT count(*)::int AS count FROM heartbeat_runs
        WHERE company_id = ${company!.id} AND issue_id = ${unkeyedIssue!.id} AND run_number IS NULL
      `;
      expect(nullOrdinals!.count).toBe(2);
      const [foreignLegacy] = await sql`
        SELECT issue_id, run_number FROM heartbeat_runs
        WHERE id = '00000000-0000-0000-0000-000000000009'
      `;
      expect(foreignLegacy!.issue_id).toBeNull();
      expect(foreignLegacy!.run_number).toBeNull();

      // The next live run continues the backfilled series.
      const [afterBackfill] = await sql<JoinFields[]>`
        INSERT INTO heartbeat_runs(company_id, agent_id, issue_id, scope_kind)
        VALUES (${company!.id}, ${agent!.id}, ${legacyIssueId!.id}, 'issue')
        RETURNING run_number, issue_key, recipe_id, recipe_version
      `;
      expect(afterBackfill).toEqual({
        run_number: 4,
        issue_key: "JOIN-3",
        recipe_id: "recipe-current",
        recipe_version: 9,
      });

      // The pair and ordinal checks reject malformed writes.
      await expect(sql`
        UPDATE issues SET recipe_id = 'recipe-without-version', recipe_version = null
        WHERE id = ${keyedIssue!.id}
      `).rejects.toMatchObject({ code: "23514" });
      await expect(sql`
        UPDATE issues SET recipe_version = 0 WHERE id = ${keyedIssue!.id}
      `).rejects.toMatchObject({ code: "23514" });
      await expect(sql`
        UPDATE heartbeat_runs SET recipe_version = 0
        WHERE company_id = ${company!.id} AND issue_id = ${keyedIssue!.id} AND run_number = 1
      `).rejects.toMatchObject({ code: "23514" });
    },
    EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  );
});
