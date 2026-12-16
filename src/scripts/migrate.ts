import { z } from 'zod'
import { createSequelize } from '../shared/db/sequelize'
import { createMigrator } from '../shared/db/migrator'

/**
 * Usage: node dist/src/scripts/migrate.js up|down|pending
 * Only DATABASE_* variables are needed. Never point it at a shared database without authorization.
 */
const run = async (): Promise<void> => {
  if (process.env.NODE_ENV !== 'production') (await import('dotenv')).config()
  const env = z.object({
    DATABASE_URL: z.string().url(),
    DATABASE_SSL: z.enum(['disable', 'verify-full']).default('verify-full'),
    DATABASE_CA_CERT_PATH: z.string().optional()
  }).parse(process.env)
  const sequelize = createSequelize({ url: env.DATABASE_URL, ssl: env.DATABASE_SSL, caPath: env.DATABASE_CA_CERT_PATH, poolMax: 2 })
  const migrator = createMigrator(sequelize)
  const cmd = process.argv[2] ?? 'up'
  const list = (items: Array<{ name: string }>): string => (items.length === 0 ? 'none' : items.map(m => m.name).join(', '))
  if (cmd === 'up') {
    const done = await migrator.up()
    process.stdout.write(`applied: ${list(done)}\n`)
  } else if (cmd === 'down') {
    const done = await migrator.down()
    process.stdout.write(`reverted: ${list(done)}\n`)
  } else {
    process.stdout.write(`pending: ${list(await migrator.pending())}\n`)
  }
  await sequelize.close()
}

run().catch(e => { process.stderr.write(`migration failed: ${(e as Error).message}\n`); process.exit(1) })
