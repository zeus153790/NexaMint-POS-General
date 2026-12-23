// No @types/node in this project; tests run in Node so these resolve.
// @ts-ignore -- node:fs types are not installed
import { readdirSync, readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { describe, expect, it } from "vitest";

/**
 * Executed SQL end-to-end tests (Batch A, 2026-12-23 audit money F1-F3).
 *
 * The khaata/returns bugs shipped because the SQL acceptance tests only
 * string-matched function bodies and never executed a return or a credit
 * sale through the public RPC wrapper chain. These tests replay every
 * migration on an embedded Postgres (pglite, devDependency only -- never
 * bundled) with the Supabase stubs from supabase/ci/bootstrap.sql, then
 * EXECUTE supabase/ci/money-chain-e2e.sql: cash sale, cash return, khaata
 * credit sale, split cash+credit, customer override price, return to
 * khaata, and idempotent replays of each, asserting stock/balance/ledger.
 * The same e2e file runs on plain Postgres via
 * scripts/ci-replay-migrations.sh.
 */

const migrationsDir = new URL("../../supabase/migrations/", import.meta.url);
const ciDir = new URL("../../supabase/ci/", import.meta.url);
const batchAMigration = "20261223000000_batch_a_returns_khaata_fixes.sql";
const batchBMigration = "20261223010000_batch_b_high_money_fixes.sql";
const batchCMigration = "20261223020000_batch_c_essential_product_security.sql";

async function replayDatabase(exclude: string[] = []): Promise<PGlite> {
  const db = new PGlite({ extensions: { pgcrypto } });
  await db.waitReady;
  await db.exec(readFileSync(new URL("bootstrap.sql", ciDir), "utf8"));
  await db.exec("set search_path = public, extensions;");
  const files = readdirSync(migrationsDir)
    .filter((file: string) => file.endsWith(".sql") && !exclude.includes(file))
    .sort();
  for (const file of files) {
    await db.exec(readFileSync(new URL(file, migrationsDir), "utf8"));
  }
  return db;
}

describe("money chain SQL (executed, pglite replay)", () => {
  it(
    "replays all migrations and executes sale/return/khaata end to end",
    async () => {
      const db = await replayDatabase();
      try {
        // Raises on the first failed assertion inside the SQL scenario.
        await db.exec(
          readFileSync(new URL("money-chain-e2e.sql", ciDir), "utf8")
        );
        // Batch C executed scenarios: manual-item gate, quick-add,
        // owner shift/sale, anon EXECUTE sweep.
        await db.exec(
          readFileSync(new URL("batch-c-e2e.sql", ciDir), "utf8")
        );
        // Security hardening executed scenarios: H1/H2/H3/M1/M3/L1.
        await db.exec(
          readFileSync(new URL("security-e2e.sql", ciDir), "utf8")
        );

        const constraints = await db.query<{ conname: string; convalidated: boolean }>(
          `select conname, convalidated from pg_constraint
           where conname like '%sign_aware%' order by conname`
        );
        expect(constraints.rows).toEqual([
          { conname: "payments_amount_sign_aware", convalidated: true },
          { conname: "transaction_items_money_sign_aware", convalidated: true },
          { conname: "transactions_money_sign_aware", convalidated: true }
        ]);

        const oldTrigger = await db.query(
          `select 1 from pg_trigger where tgname = 'apply_return_credit_to_khaata'`
        );
        expect(oldTrigger.rows).toHaveLength(0);

        // Re-running the Batch A migration is a no-op, not an error:
        // live application is by hand in the SQL editor, so a double
        // paste must be safe.
        await db.exec(readFileSync(new URL(batchAMigration, migrationsDir), "utf8"));
        // Batch B migration re-run is likewise a no-op (double paste in
        // the SQL editor must be safe).
        await db.exec(readFileSync(new URL(batchBMigration, migrationsDir), "utf8"));
        // Batch C migration re-run is likewise a no-op.
        await db.exec(readFileSync(new URL(batchCMigration, migrationsDir), "utf8"));
      } finally {
        await db.close();
      }
    },
    120_000
  );

  it(
    "applies Batch B without Batch A (order-safe migrations)",
    async () => {
      // Live DB may not have Batch A yet when Batch B is applied (or
      // vice versa): Batch B touches different functions/columns and
      // must apply cleanly on the pre-Batch-A schema.
      const db = await replayDatabase([batchAMigration]);
      try {
        const functions = await db.query<{ proname: string }>(
          `select proname from pg_proc
           where proname in ('claim_open_order', 'get_report_totals',
             'get_stock_reconciliation', 'reconcile_stock_derivation')
           order by proname`
        );
        expect(functions.rows.map((row) => row.proname)).toEqual([
          "claim_open_order",
          "get_report_totals",
          "get_stock_reconciliation",
          "reconcile_stock_derivation"
        ]);
        // And Batch A still applies afterwards.
        await db.exec(readFileSync(new URL(batchAMigration, migrationsDir), "utf8"));
      } finally {
        await db.close();
      }
    },
    120_000
  );

  it(
    "validates sign-aware constraints over a legacy negative return chain",
    async () => {
      // Production state before Batch A: S4 nonnegative constraints NOT
      // VALID because a legacy return chain holds negative money. The
      // sign-aware replacements must validate over that chain with no
      // data deletion.
      const db = await replayDatabase([batchAMigration]);
      try {
        await db.exec(`
          insert into auth.users (id, email)
            values ('11111111-1111-1111-1111-111111111111', 'owner@test.local');
          insert into public.stores (id, owner_user_id, name, tax_rate)
            values ('22222222-2222-2222-2222-222222222222',
                    '11111111-1111-1111-1111-111111111111', 'Legacy Shop', 0);
          update public.branches
            set id = '33333333-3333-3333-3333-333333333333'
            where store_id = '22222222-2222-2222-2222-222222222222';
          -- Recreate the live pre-Batch-A state: legacy negative rows that
          -- predate the S4 constraints, constraints NOT VALID.
          alter table public.transactions drop constraint transactions_money_nonnegative;
          alter table public.transaction_items drop constraint transaction_items_money_nonnegative;
          alter table public.payments drop constraint payments_amount_nonnegative;
          insert into public.transactions (
            id, store_id, branch_id, transaction_number, status,
            subtotal, discount, tax, total, metadata
          ) values (
            '44444444-4444-4444-4444-444444444444',
            '22222222-2222-2222-2222-222222222222',
            '33333333-3333-3333-3333-333333333333',
            'LEGACY-SALE-1', 'completed', 5000, 0, 0, 5000,
            jsonb_build_object('source', 'offline_queue')
          ), (
            '55555555-5555-5555-5555-555555555555',
            '22222222-2222-2222-2222-222222222222',
            '33333333-3333-3333-3333-333333333333',
            'RET-LEGACY-1', 'completed', -5000, 0, 0, -5000,
            jsonb_build_object('source', 'return',
              'originalTransactionId', '44444444-4444-4444-4444-444444444444')
          );
          insert into public.transaction_items (
            store_id, transaction_id, product_name, unit_price, quantity, line_total
          ) values (
            '22222222-2222-2222-2222-222222222222',
            '55555555-5555-5555-5555-555555555555',
            'Rice 1kg', 5000, -1, -5000
          );
          insert into public.payments (store_id, transaction_id, method, amount, metadata)
          values (
            '22222222-2222-2222-2222-222222222222',
            '55555555-5555-5555-5555-555555555555',
            'cash', -5000,
            jsonb_build_object('source', 'return',
              'originalTransactionId', '44444444-4444-4444-4444-444444444444')
          );
          alter table public.transactions add constraint transactions_money_nonnegative
            check (subtotal >= 0 and discount >= 0 and tax >= 0 and total >= 0) not valid;
          alter table public.transaction_items add constraint transaction_items_money_nonnegative
            check (unit_price >= 0 and quantity > 0 and line_total >= 0) not valid;
          alter table public.payments add constraint payments_amount_nonnegative
            check (amount >= 0) not valid;
        `);

        await db.exec(readFileSync(new URL(batchAMigration, migrationsDir), "utf8"));
        // Batch B migration re-run is likewise a no-op (double paste in
        // the SQL editor must be safe).
        await db.exec(readFileSync(new URL(batchBMigration, migrationsDir), "utf8"));

        const constraints = await db.query<{ conname: string; convalidated: boolean }>(
          `select conname, convalidated from pg_constraint
           where conname like '%sign_aware%' or conname like '%money_nonnegative%'
              or conname like '%amount_nonnegative%'
           order by conname`
        );
        expect(constraints.rows).toEqual([
          { conname: "payments_amount_sign_aware", convalidated: true },
          { conname: "transaction_items_money_sign_aware", convalidated: true },
          { conname: "transactions_money_sign_aware", convalidated: true }
        ]);

        // Legacy rows untouched.
        const legacy = await db.query<{ total: string }>(
          `select total from public.transactions
           where transaction_number = 'RET-LEGACY-1'`
        );
        expect(Number(legacy.rows[0].total)).toBe(-5000);
      } finally {
        await db.close();
      }
    },
    120_000
  );
});
