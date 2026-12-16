import { type QueryInterface, type Sequelize } from 'sequelize'
import { SequelizeStorage, Umzug } from 'umzug'
import * as billingCore from '../../modules/billing/infrastructure/sequelize/migrations/20261213000001-billing-core'
import * as billingReconciliation from '../../modules/billing/infrastructure/sequelize/migrations/20261214000001-billing-reconciliation'

/** Versioned migrations, explicitly listed (works identically from TypeScript sources and compiled output). */
export const createMigrator = (sequelize: Sequelize): Umzug<QueryInterface> => new Umzug<QueryInterface>({
  migrations: [
    { name: '20261213000001-billing-core', up: billingCore.up, down: billingCore.down },
    { name: '20261214000001-billing-reconciliation', up: billingReconciliation.up, down: billingReconciliation.down }
  ],
  context: sequelize.getQueryInterface(),
  storage: new SequelizeStorage({ sequelize, tableName: 'schema_migrations' }),
  logger: undefined
})
