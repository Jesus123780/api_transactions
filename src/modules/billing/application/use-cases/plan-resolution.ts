import { type BillingDeps } from '../context'
import { type Tx } from '../ports/repositories'

export interface ResolvedPlan { code: string | null, limits: Record<string, unknown>, features: string[] }

/** Plan that currently governs a store: the paid price's plan, else the configured trial plan, else no limits. */
export const resolvePlanFor = async (d: BillingDeps, storeId: string, tx?: Tx): Promise<ResolvedPlan> => {
  const sub = await d.repo.findSubscriptionByStore(storeId, tx)
  let planCode: string | null = null
  let ent: { limits?: Record<string, unknown>, features?: string[] } = {}
  if (sub?.currentPriceId != null) {
    const price = await d.repo.findPrice(sub.currentPriceId, tx)
    const plan = price !== null ? await d.repo.findPlan(price.planId, tx) : null
    if (plan !== null) { planCode = plan.code; ent = plan.entitlements }
  } else {
    const [settings, store] = await Promise.all([d.repo.getSettings(tx), d.repo.findStore(storeId, tx)])
    const product = store?.product ?? 'POS'
    // POS keeps the historical key; other products have their own trial plan.
    const trialCode = product === 'POS' ? settings.trialPlanCode : settings.trialPlanCodeByProduct[product] ?? null
    if (trialCode !== null) {
      const plan = await d.repo.findPlanByCode(trialCode, tx)
      if (plan !== null && plan.product === product) { planCode = plan.code; ent = plan.entitlements }
    }
  }
  return { code: planCode, limits: ent.limits ?? {}, features: ent.features ?? [] }
}
