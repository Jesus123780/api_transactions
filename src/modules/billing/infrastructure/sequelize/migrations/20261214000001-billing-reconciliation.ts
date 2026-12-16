import { type MigrationFn } from 'umzug'
import { type QueryInterface } from 'sequelize'

/**
 * Conciliable payment incidents (audit stage 2).
 * - New incident kind UNRESOLVED_ATTEMPT: the provider never gave a final status within the window.
 * - Explicit resolution (REFUND | CREDIT_NEXT_PERIOD | NO_ACTION) with actor, note and the amount at stake:
 *   excess money is never refunded or credited automatically.
 * Plain SQL: CHECK constraint replacement and partial indexes. Idempotent.
 */
export const up: MigrationFn<QueryInterface> = async ({ context: qi }) => {
  const q = async (sql: string): Promise<void> => { await qi.sequelize.query(sql) }
  await q('ALTER TABLE payment_incidents DROP CONSTRAINT IF EXISTS payment_incidents_kind_check')
  await q(`ALTER TABLE payment_incidents ADD CONSTRAINT payment_incidents_kind_check CHECK (kind IN
    ('DUPLICATE_APPROVAL','AMOUNT_MISMATCH','UNAPPLIED_PAYMENT','ORPHAN_TRANSACTION','PAYMENT_REVERSED','UNRESOLVED_ATTEMPT'))`)
  await q('ALTER TABLE payment_incidents ADD COLUMN IF NOT EXISTS store_id uuid REFERENCES stores(id)')
  await q('ALTER TABLE payment_incidents ADD COLUMN IF NOT EXISTS amount_cents bigint')
  await q('ALTER TABLE payment_incidents ADD COLUMN IF NOT EXISTS currency char(3)')
  await q('ALTER TABLE payment_incidents ADD COLUMN IF NOT EXISTS resolution text')
  await q('ALTER TABLE payment_incidents DROP CONSTRAINT IF EXISTS payment_incidents_resolution_check')
  await q(`ALTER TABLE payment_incidents ADD CONSTRAINT payment_incidents_resolution_check CHECK (
    (status = 'OPEN' AND resolution IS NULL) OR (status = 'RESOLVED' AND resolution IN ('REFUND','CREDIT_NEXT_PERIOD','NO_ACTION')))`)
  await q('ALTER TABLE payment_incidents ADD COLUMN IF NOT EXISTS resolved_by text')
  await q('ALTER TABLE payment_incidents ADD COLUMN IF NOT EXISTS resolution_note text')
  await q('ALTER TABLE payment_incidents ADD COLUMN IF NOT EXISTS credited_application_id uuid UNIQUE REFERENCES payment_applications(id)')
  await q('CREATE INDEX IF NOT EXISTS payment_incidents_open_idx ON payment_incidents (created_at) WHERE status = \'OPEN\'')
  await q('CREATE INDEX IF NOT EXISTS payment_applications_sub_idx ON payment_applications (subscription_id, period_start_at)')
  await q('CREATE INDEX IF NOT EXISTS payment_attempts_store_idx ON payment_attempts (store_id, created_at DESC)')
  // Claim order is (run_at, id): a matching partial index removes the sort measured with EXPLAIN ANALYZE (100k: Incremental Sort).
  await q('CREATE INDEX IF NOT EXISTS due_tasks_pending_run_idx ON due_tasks (run_at, id) WHERE done_at IS NULL AND failed_at IS NULL')
  await q('DROP INDEX IF EXISTS due_tasks_pending_idx')
}

export const down: MigrationFn<QueryInterface> = async ({ context: qi }) => {
  if (process.env.ALLOW_DESTRUCTIVE_BILLING_ROLLBACK !== 'true') throw new Error('refusing destructive rollback (set ALLOW_DESTRUCTIVE_BILLING_ROLLBACK=true on a disposable database)')
  const q = async (sql: string): Promise<void> => { await qi.sequelize.query(sql) }
  await q('CREATE INDEX IF NOT EXISTS due_tasks_pending_idx ON due_tasks (run_at) WHERE done_at IS NULL AND failed_at IS NULL')
  await q('DROP INDEX IF EXISTS due_tasks_pending_run_idx')
  await q('DROP INDEX IF EXISTS payment_attempts_store_idx')
  await q('DROP INDEX IF EXISTS payment_applications_sub_idx')
  await q('DROP INDEX IF EXISTS payment_incidents_open_idx')
  await q('ALTER TABLE payment_incidents DROP CONSTRAINT IF EXISTS payment_incidents_resolution_check')
  for (const c of ['credited_application_id', 'resolution_note', 'resolved_by', 'resolution', 'currency', 'amount_cents', 'store_id']) await q(`ALTER TABLE payment_incidents DROP COLUMN IF EXISTS ${c}`)
}
