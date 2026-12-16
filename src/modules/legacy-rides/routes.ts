import { Router } from 'express'
import transactionRoutes from './controller/transaction/index'
import userRoutes from './controller/user'
import rideRoutes from './controller/ride'
import driverRoutes from './controller/driver'

/**
 * Legacy ride/driver/user/wompi endpoints, kept with their original contracts.
 * Mounted only when LEGACY_RIDES_ENABLED=true. Not used by billing.
 * Deprecated: GET /api/v1/wompi/transaction/ and POST /api/v1/wompi/transaction/tokens/cards.
 */
export const legacyRouter = (): Router => {
  const router = Router()
  router.use('/api/v1/wompi', transactionRoutes)
  router.use('/api/v1/users', userRoutes)
  router.use('/api/v1/ride', rideRoutes)
  router.use('/api/v1/driver', driverRoutes)
  return router
}
