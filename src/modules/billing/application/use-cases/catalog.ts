import { DomainError } from '../../domain/errors'
import { type BillingInterval, assertInterval, intervalName, monthlyEquivalentCents } from '../../domain/interval'
import { assertMoney } from '../../domain/payment'
import { isProduct, type Product } from '../../domain/product'
import { type BillingDeps } from '../context'
import { type BillingSettings, type PlanRecord, type PriceRecord } from '../ports/repositories'

export interface CatalogEntry {
  priceId: string
  priceCode: string
  planCode: string
  planName: string
  product: Product
  label: string
  frequency: string
  interval: BillingInterval
  amountCents: number
  currency: string
  /** Informative only. */
  monthlyEquivalentCents: number
  /** Saving vs paying the plan's monthly price for the same span, when a monthly price exists. */
  savingsCents: number | null
  limits: Record<string, unknown>
  features: string[]
}

/** Plans, versioned prices and operational settings. All commercial values live in the database. */
export class CatalogService {
  constructor (private readonly d: BillingDeps) {}

  /** Published prices of one product (a store only sees and buys plans of its product). */
  async listCatalog (product: Product = 'POS'): Promise<CatalogEntry[]> {
    const rows = await this.d.repo.listPublishedPrices(product)
    const monthlyByPlan = new Map<string, number>()
    for (const { plan, price } of rows) {
      if (price.interval.unit === 'MONTH' && price.interval.count === 1 && price.currency === 'COP') monthlyByPlan.set(plan.id, price.amountCents)
    }
    return rows.map(({ plan, price }) => {
      const monthly = monthlyByPlan.get(plan.id)
      const savings = monthly !== undefined && price.interval.unit === 'MONTH' && price.interval.count > 1
        ? Math.max(0, monthly * price.interval.count - price.amountCents)
        : null
      return {
        priceId: price.id,
        priceCode: price.code,
        planCode: plan.code,
        planName: plan.name,
        product: plan.product,
        label: price.label,
        frequency: intervalName(price.interval),
        interval: price.interval,
        amountCents: price.amountCents,
        currency: price.currency,
        monthlyEquivalentCents: monthlyEquivalentCents(price.amountCents, price.interval),
        savingsCents: savings,
        limits: plan.entitlements.limits ?? {},
        features: plan.entitlements.features ?? []
      }
    })
  }

  async createPlan (actor: string, input: { code: string, name: string, product?: Product, description?: string, limits?: Record<string, unknown>, features?: string[] }): Promise<PlanRecord> {
    if (!/^[a-z0-9][a-z0-9-]{1,48}$/.test(input.code)) throw new DomainError('VALIDATION', 'invalid plan code')
    const product = input.product ?? 'POS'
    if (!isProduct(product)) throw new DomainError('VALIDATION', 'invalid product')
    return await this.d.uow.run(async tx => {
      if (await this.d.repo.findPlanByCode(input.code, tx) !== null) throw new DomainError('VALIDATION', 'plan code already exists')
      const plan = await this.d.repo.createPlan({ product, code: input.code, name: input.name, description: input.description ?? null, entitlements: { limits: input.limits ?? {}, features: input.features ?? [] }, status: 'ACTIVE' }, tx)
      await this.d.repo.audit({ actorType: 'ADMIN', actorId: actor, action: 'plan.created', subjectType: 'plan', subjectId: plan.id, data: { code: plan.code, product } }, tx)
      return plan
    })
  }

  /** Prices are immutable once created; a change means a new version. */
  async createPrice (actor: string, input: { planId: string, code: string, interval: BillingInterval, amountCents: number, currency: string, graceDays?: number | null, label: string }): Promise<PriceRecord> {
    assertInterval(input.interval)
    try { assertMoney({ amountCents: input.amountCents, currency: input.currency }) } catch (e) { throw new DomainError('INVALID_PRICE', (e as Error).message) }
    if (input.graceDays != null && (!Number.isInteger(input.graceDays) || input.graceDays < 0 || input.graceDays > 60)) throw new DomainError('INVALID_PRICE', 'graceDays out of range')
    if (!/^[a-z0-9][a-z0-9-]{1,60}$/.test(input.code)) throw new DomainError('VALIDATION', 'invalid price code')
    return await this.d.uow.run(async tx => {
      const plan = await this.d.repo.findPlan(input.planId, tx)
      if (plan === null) throw new DomainError('NOT_FOUND', 'plan not found')
      const version = await this.d.repo.nextPriceVersion(plan.id, input.interval, tx)
      const price = await this.d.repo.createPrice({ planId: plan.id, code: input.code, version, interval: input.interval, amountCents: input.amountCents, currency: input.currency, graceDays: input.graceDays ?? null, label: input.label, status: 'DRAFT' }, tx)
      await this.d.repo.audit({ actorType: 'ADMIN', actorId: actor, action: 'price.created', subjectType: 'price', subjectId: price.id, data: { code: price.code, amountCents: price.amountCents, interval: price.interval } }, tx)
      return price
    })
  }

  async setPriceStatus (actor: string, priceId: string, status: 'PUBLISHED' | 'RETIRED'): Promise<void> {
    await this.d.uow.run(async tx => {
      const price = await this.d.repo.findPrice(priceId, tx)
      if (price === null) throw new DomainError('NOT_FOUND', 'price not found')
      if (status === 'PUBLISHED' && price.status !== 'DRAFT') throw new DomainError('VALIDATION', 'only draft prices can be published')
      if (status === 'RETIRED' && price.status === 'RETIRED') return
      await this.d.repo.setPriceStatus(priceId, status, this.d.clock.now(), tx)
      await this.d.repo.audit({ actorType: 'ADMIN', actorId: actor, action: `price.${status.toLowerCase()}`, subjectType: 'price', subjectId: priceId }, tx)
    })
  }

  async getSettings (): Promise<BillingSettings> { return await this.d.repo.getSettings() }

  async updateSettings (actor: string, patch: Partial<BillingSettings>): Promise<BillingSettings> {
    const n = (v: unknown, min: number, max: number): boolean => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max
    if (patch.trialDays !== undefined && !n(patch.trialDays, 0, 90)) throw new DomainError('VALIDATION', 'trialDays out of range')
    if (patch.defaultGraceDays !== undefined && !n(patch.defaultGraceDays, 0, 60)) throw new DomainError('VALIDATION', 'defaultGraceDays out of range')
    if (patch.offlineMaxSeconds !== undefined && !n(patch.offlineMaxSeconds, 3600, 30 * 86400)) throw new DomainError('VALIDATION', 'offlineMaxSeconds out of range')
    if (patch.refreshSeconds !== undefined && !n(patch.refreshSeconds, 60, 86400)) throw new DomainError('VALIDATION', 'refreshSeconds out of range')
    if (patch.openOrdersGraceSeconds !== undefined && !n(patch.openOrdersGraceSeconds, 0, 86400)) throw new DomainError('VALIDATION', 'openOrdersGraceSeconds out of range')
    if (patch.checkoutExpirationMinutes !== undefined && !n(patch.checkoutExpirationMinutes, 5, 1440)) throw new DomainError('VALIDATION', 'checkoutExpirationMinutes out of range')
    if (patch.trialPlanCodeByProduct !== undefined) {
      const entries = Object.entries(patch.trialPlanCodeByProduct)
      if (entries.some(([key]) => !isProduct(key) || key === 'POS')) throw new DomainError('VALIDATION', 'trialPlanCodeByProduct keys must be non-POS products (POS uses trialPlanCode)')
      for (const [key, code] of entries) {
        if (code === null) continue
        const plan = await this.d.repo.findPlanByCode(code)
        if (plan === null || plan.product !== key) throw new DomainError('VALIDATION', `trial plan ${String(code)} is not a ${key} plan`)
      }
    }
    if (patch.trialDaysByProduct !== undefined) {
      const entries = Object.entries(patch.trialDaysByProduct)
      if (entries.some(([key, days]) => !isProduct(key) || !n(days, 0, 90))) throw new DomainError('VALIDATION', 'trialDaysByProduct needs known products and 0..90 days')
    }
    if (patch.timezone !== undefined && !Intl.supportedValuesOf('timeZone').includes(patch.timezone)) throw new DomainError('VALIDATION', 'unknown timezone')
    await this.d.uow.run(async tx => {
      await this.d.repo.updateSettings(patch, actor, tx)
      await this.d.repo.audit({ actorType: 'ADMIN', actorId: actor, action: 'settings.updated', subjectType: 'settings', subjectId: 'billing', data: { keys: Object.keys(patch) } }, tx)
    })
    return await this.d.repo.getSettings()
  }
}
