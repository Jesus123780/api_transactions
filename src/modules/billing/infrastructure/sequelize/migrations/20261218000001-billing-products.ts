import { type MigrationFn } from 'umzug'
import { type QueryInterface } from 'sequelize'

/**
 * Products: the same billing serves several applications (POS and parking). A store and a plan belong to
 * one product; a store can only buy plans of its product and gets the trial plan of its product.
 * Existing rows are POS. The local store id is unique per owner and product.
 * Plain SQL: CHECK constraints and unique constraint replacement. Idempotent.
 */
export const up: MigrationFn<QueryInterface> = async ({ context: qi }) => {
  const q = async (sql: string): Promise<void> => { await qi.sequelize.query(sql) }
  for (const table of ['stores', 'plans']) {
    await q(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS product text NOT NULL DEFAULT 'POS'`)
    await q(`ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS ${table}_product_check`)
    await q(`ALTER TABLE ${table} ADD CONSTRAINT ${table}_product_check CHECK (product IN ('POS','PARKING'))`)
  }
  await q('ALTER TABLE stores DROP CONSTRAINT IF EXISTS stores_owner_local_uq')
  await q('ALTER TABLE stores DROP CONSTRAINT IF EXISTS stores_owner_product_local_uq')
  await q('ALTER TABLE stores ADD CONSTRAINT stores_owner_product_local_uq UNIQUE (owner_id, product, local_store_id)')
  await q('CREATE INDEX IF NOT EXISTS plans_product_idx ON plans (product)')
  // Trial plan for products other than POS (POS keeps using trialPlanCode).
  await q('INSERT INTO billing_settings (key, value) VALUES (\'trialPlanCodeByProduct\', \'{}\') ON CONFLICT (key) DO NOTHING')
}

export const down: MigrationFn<QueryInterface> = async ({ context: qi }) => {
  if (process.env.ALLOW_DESTRUCTIVE_BILLING_ROLLBACK !== 'true') throw new Error('refusing destructive rollback (set ALLOW_DESTRUCTIVE_BILLING_ROLLBACK=true on a disposable database)')
  const q = async (sql: string): Promise<void> => { await qi.sequelize.query(sql) }
  await q('DELETE FROM billing_settings WHERE key = \'trialPlanCodeByProduct\'')
  await q('DROP INDEX IF EXISTS plans_product_idx')
  await q('ALTER TABLE stores DROP CONSTRAINT IF EXISTS stores_owner_product_local_uq')
  await q('ALTER TABLE stores ADD CONSTRAINT stores_owner_local_uq UNIQUE (owner_id, local_store_id)')
  for (const table of ['stores', 'plans']) {
    await q(`ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS ${table}_product_check`)
    await q(`ALTER TABLE ${table} DROP COLUMN IF EXISTS product`)
  }
}
