import { type MigrationFn } from 'umzug'
import { type QueryInterface } from 'sequelize'

/**
 * Every checkout reads all the obligations of a period, voided ones included. The existing unique indexes are
 * partial by status and cannot serve that query. Plain SQL as in the earlier index migrations. Idempotent.
 */
export const up: MigrationFn<QueryInterface> = async ({ context: qi }) => {
  await qi.sequelize.query('CREATE INDEX IF NOT EXISTS obligations_subscription_seq_idx ON obligations (subscription_id, seq)')
}

export const down: MigrationFn<QueryInterface> = async ({ context: qi }) => {
  await qi.sequelize.query('DROP INDEX IF EXISTS obligations_subscription_seq_idx')
}
