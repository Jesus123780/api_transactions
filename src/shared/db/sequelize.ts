import { Sequelize } from 'sequelize'
import { buildSslOptions } from './ssl'

export const createSequelize = (o: { url: string, ssl: 'disable' | 'verify-full', caPath?: string, poolMax: number }): Sequelize =>
  new Sequelize(o.url, {
    dialect: 'postgres',
    // SQL logging disabled: statements can contain personal or payment data.
    logging: false,
    pool: { max: o.poolMax, min: 0, idle: 10_000, acquire: 15_000 },
    dialectOptions: { ssl: buildSslOptions(o.ssl, o.caPath), application_name: 'api_transactions', statement_timeout: 15_000 }
  })
