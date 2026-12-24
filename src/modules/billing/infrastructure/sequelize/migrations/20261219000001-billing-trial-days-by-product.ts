import { type MigrationFn } from 'umzug'
import { type QueryInterface } from 'sequelize'

/**
 * Trial length per product. POS: 5 calendar days; other products keep trialDays.
 * Only stores that activate the trial after this migration are affected (existing trials keep their end).
 * Plain SQL: billing_settings is a key/value table seeded the same way in earlier migrations. Idempotent.
 */
export const up: MigrationFn<QueryInterface> = async ({ context: qi }) => {
  await qi.sequelize.query('INSERT INTO billing_settings (key, value) VALUES (\'trialDaysByProduct\', \'{"POS":5}\') ON CONFLICT (key) DO NOTHING')
}

export const down: MigrationFn<QueryInterface> = async ({ context: qi }) => {
  await qi.sequelize.query('DELETE FROM billing_settings WHERE key = \'trialDaysByProduct\'')
}
