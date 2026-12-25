import { type QueryInterface, type Sequelize } from 'sequelize'
import { SequelizeStorage, Umzug } from 'umzug'
import * as billingCore from '../../modules/billing/infrastructure/sequelize/migrations/20261213000001-billing-core'
import * as billingReconciliation from '../../modules/billing/infrastructure/sequelize/migrations/20261214000001-billing-reconciliation'
import * as billingProducts from '../../modules/billing/infrastructure/sequelize/migrations/20261218000001-billing-products'
import * as billingTrialDays from '../../modules/billing/infrastructure/sequelize/migrations/20261219000001-billing-trial-days-by-product'
import * as billingObligationsPeriod from '../../modules/billing/infrastructure/sequelize/migrations/20261224000001-billing-obligations-period-index'

/** Versioned migrations, explicitly listed (works identically from TypeScript sources and compiled output). */
export const createMigrator = (sequelize: Sequelize): Umzug<QueryInterface> => new Umzug<QueryInterface>({
  migrations: [
    { name: '20261213000001-billing-core', up: billingCore.up, down: billingCore.down },
    { name: '20261214000001-billing-reconciliation', up: billingReconciliation.up, down: billingReconciliation.down },
    { name: '20261218000001-billing-products', up: billingProducts.up, down: billingProducts.down },
    { name: '20261219000001-billing-trial-days-by-product', up: billingTrialDays.up, down: billingTrialDays.down },
    { name: '20261224000001-billing-obligations-period-index', up: billingObligationsPeriod.up, down: billingObligationsPeriod.down }
  ],
  context: sequelize.getQueryInterface(),
  storage: new SequelizeStorage({ sequelize, tableName: 'schema_migrations' }),
  logger: undefined
})
