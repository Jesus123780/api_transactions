import cors from 'cors'
import express, { type Express } from 'express'
import helmet from 'helmet'
import swaggerUi from 'swagger-ui-express'
import { type Logger } from '../shared/logger'
import { buildOpenApi } from '../docs/openapi'
import { type BillingServices } from '../modules/billing/main/container'
import { billingRouter } from '../modules/billing/interfaces/http/routes'
import { errorHandler } from '../modules/billing/interfaces/http/middleware'
import { paymentReturnPage } from './payment-return'

export interface AppOptions {
  billing: BillingServices
  adminTokenSha256: string
  logger: Logger
  corsOrigins: string[]
  trustProxy: boolean
  legacyRouter?: express.Router
  docsEnabled: boolean
  /** Called after each billing request: it may have left work for the worker. */
  onBillingRequest?: () => void
}

export const createApp = (o: AppOptions): Express => {
  const app = express()
  app.disable('x-powered-by')
  if (o.trustProxy) app.set('trust proxy', 1)
  app.use(helmet())
  app.use(cors({ origin: o.corsOrigins.length > 0 ? o.corsOrigins : false, methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'] }))

  // Access log without query strings, bodies or headers (no tokens or personal data).
  app.use((req, res, next) => {
    const start = process.hrtime.bigint()
    res.on('finish', () => {
      o.logger.info('http', { method: req.method, path: req.originalUrl.split('?')[0], status: res.statusCode, ms: Number((process.hrtime.bigint() - start) / 1_000_000n) })
    })
    next()
  })

  app.get('/health', (_req, res) => { res.json({ status: 'ok' }) })
  app.get('/pago', paymentReturnPage)
  if (o.docsEnabled) {
    const spec = buildOpenApi()
    app.get('/docs/openapi.json', (_req, res) => { res.json(spec) })
    app.use('/docs', swaggerUi.serve, swaggerUi.setup(spec))
  }
  if (o.onBillingRequest !== undefined) {
    const notify = o.onBillingRequest
    app.use('/api/v1/billing', (_req, res, next) => { res.on('finish', notify); next() })
  }
  app.use('/api/v1/billing', billingRouter(o.billing, o.adminTokenSha256))
  // main accepted JSON and urlencoded bodies on these routes; both kept (limit lowered from 50 MB).
  if (o.legacyRouter !== undefined) app.use(express.json({ limit: '1mb' }), express.urlencoded({ extended: false, limit: '1mb' }), o.legacyRouter)
  app.use((_req, res) => { res.status(404).json({ error: { code: 'NOT_FOUND', message: 'route not found' } }) })
  app.use(errorHandler(o.logger))
  return app
}
