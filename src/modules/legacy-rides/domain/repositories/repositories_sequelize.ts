import { Sequelize } from 'sequelize'
import { buildSslOptions } from '../../../../shared/db/ssl'

/**
 * Legacy connection (rides). Uses LEGACY_DATABASE_URL, never the billing database.
 * TLS certificates are verified; SQL logging is disabled to avoid leaking data.
 */
const url = process.env.LEGACY_DATABASE_URL ?? 'postgres://invalid:invalid@127.0.0.1:1/legacy_disabled'

const sequelizeConnection = new Sequelize(url, {
  dialect: 'postgres',
  logging: false,
  dialectOptions: { ssl: buildSslOptions(process.env.LEGACY_DATABASE_SSL, process.env.LEGACY_DATABASE_CA_CERT_PATH) }
})

export default sequelizeConnection
